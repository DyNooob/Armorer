import json
import re
import time
from pathlib import Path

import pytest

from armorer.config import ConfigManager
from armorer.core import ArmorerCoreHandler
from armorer.core.eval_models import VerificationResult, WorkflowPlan
from armorer.core.memory_schema import DurableMemoryRecord, MemoryKind
from armorer.core.memory_store import list_memory_records, upsert_memory_record
from armorer.registry import AppRegistry


FIXTURE_PATH = Path(__file__).with_name("fixtures") / "core_eval_corpus.json"


def _setup(tmp_path: Path, monkeypatch):
    config_dir = tmp_path / "armorer"
    config_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(AppRegistry, "REGISTRY_FILE", config_dir / "registry.json")
    monkeypatch.setattr(ConfigManager, "VAULT_FILE", config_dir / "vault.json")
    monkeypatch.setattr(ConfigManager, "CONFIG_DIR", config_dir)
    (config_dir / "vault.json").write_text(json.dumps({"keys": {}, "secrets": {}}, indent=2))
    return config_dir


def _runtime_snapshot() -> dict:
    return {
        "status": {
            "ok": True,
            "core_running": True,
            "telegram_gateway_running": True,
            "llm": {"provider": "openai", "model": "gpt-4o-mini"},
        },
        "urls": {
            "ok": True,
            "items": [
                {
                    "label": "Armorer",
                    "url": "https://example.ts.net",
                    "note": "Private via Tailscale",
                    "access": "remote_tailscale",
                    "ready": True,
                },
                {
                    "label": "openclaw dashboard",
                    "url": "https://example.ts.net/native/openclaw/openclaw/#token=abc",
                    "note": "Ready",
                    "access": "remote_tailscale",
                    "ready": True,
                },
            ],
            "notes": [],
        },
        "installed_agents": {
            "ok": True,
            "agents": [
                {
                    "alias": "openclaw",
                    "agent_id": "openclaw",
                    "dashboard_url": "https://example.ts.net/native/openclaw/openclaw/#token=abc",
                    "status": {"state": "running", "summary": "Healthy", "health": "healthy"},
                    "setup": {"ok": True},
                }
            ],
        },
        "recent_jobs": [
            {
                "job_id": "job-123",
                "alias": "openclaw",
                "status": "completed",
                "phase": "done",
                "message": "OpenClaw install completed.",
            }
        ],
    }


def _remote_blocked_snapshot() -> dict:
    return {
        "status": {
            "ok": True,
            "core_running": True,
            "telegram_gateway_running": True,
            "llm": {"provider": "openai", "model": "gpt-4o-mini"},
        },
        "urls": {
            "ok": True,
            "items": [
                {
                    "label": "Armorer",
                    "url": "https://example.ts.net",
                    "note": "Private via Tailscale",
                    "access": "private_tailscale",
                    "ready": True,
                },
                {
                    "label": "openclaw dashboard",
                    "url": "https://remote.tailnet.ts.net/native/openclaw/openclaw/#token=abc",
                    "note": "tailscale_not_configured",
                    "access": "remote_tailscale",
                    "ready": False,
                },
                {
                    "label": "openclaw setup",
                    "url": "https://example.ts.net/agents/installed/openclaw?setup=1",
                    "note": "Setup required",
                    "access": "remote_tailscale",
                    "ready": True,
                },
            ],
            "notes": [
                "openclaw: enable Tailscale Serve at https://login.tailscale.com/f/serve?node=openclaw-node"
            ],
        },
        "installed_agents": {
            "ok": True,
            "agents": [
                {
                    "alias": "openclaw",
                    "agent_id": "openclaw",
                    "dashboard_url": "https://remote.tailnet.ts.net/native/openclaw/openclaw/#token=abc",
                    "dashboard_ready": False,
                    "dashboard_block_reason": "tailscale_not_configured",
                    "access_mode": "remote_tailscale",
                    "remote_host": "pi",
                    "remote_magicdns_name": "remote.tailnet.ts.net",
                    "tailscale": {
                        "configured": False,
                        "local_available": True,
                        "local_logged_in": True,
                        "remote_available": True,
                        "remote_logged_in": True,
                        "remote_magicdns_name": "remote.tailnet.ts.net",
                        "tailnet_name": "tailnet.ts.net",
                        "reachable": False,
                        "serve_enabled": False,
                        "serve_configured": False,
                        "serve_enable_url": "https://login.tailscale.com/f/serve?node=openclaw-node",
                        "last_check_error": "",
                    },
                    "setup": {
                        "requires_setup": True,
                        "access_mode": "remote_tailscale",
                        "remote_host": "pi",
                        "remote_magicdns_name": "remote.tailnet.ts.net",
                        "dashboard_ready": False,
                    },
                    "status": {"state": "running", "summary": "Needs setup", "health": "degraded"},
                }
            ],
        },
        "recent_jobs": [
            {
                "job_id": "job-remote-setup",
                "alias": "openclaw",
                "status": "blocked",
                "phase": "tailscale",
                "message": "Tailscale Serve must be enabled.",
            }
        ],
    }


def _setup_incomplete_snapshot() -> dict:
    return {
        "status": {
            "ok": True,
            "core_running": True,
            "telegram_gateway_running": True,
            "llm": {"provider": "openai", "model": "gpt-4o-mini"},
        },
        "urls": {
            "ok": True,
            "items": [
                {
                    "label": "Armorer",
                    "url": "https://example.ts.net",
                    "note": "Private via Tailscale",
                    "access": "private_tailscale",
                    "ready": True,
                },
                {
                    "label": "openclaw setup",
                    "url": "https://example.ts.net/agents/installed/openclaw?setup=1",
                    "note": "Setup required",
                    "access": "local",
                    "ready": True,
                },
            ],
            "notes": [],
        },
        "installed_agents": {
            "ok": True,
            "agents": [
                {
                    "alias": "openclaw",
                    "agent_id": "openclaw",
                    "dashboard_url": "http://127.0.0.1:18789",
                    "dashboard_ready": True,
                    "dashboard_block_reason": "",
                    "access_mode": "local",
                    "remote_host": "",
                    "remote_magicdns_name": "",
                    "tailscale": {
                        "configured": False,
                        "local_available": True,
                        "local_logged_in": True,
                        "remote_available": False,
                        "remote_logged_in": False,
                        "remote_magicdns_name": "",
                        "tailnet_name": "tailnet.ts.net",
                        "reachable": False,
                        "serve_enabled": True,
                        "serve_configured": True,
                        "serve_enable_url": "",
                        "last_check_error": "",
                    },
                    "setup": {
                        "requires_setup": True,
                        "provider": "openai",
                        "model": "gpt-4o",
                        "provider_credential_present": False,
                        "enabled_channels": ["telegram"],
                        "enabled_skills": [],
                        "telegram_ready": False,
                        "access_mode": "local",
                        "remote_host": "",
                        "remote_magicdns_name": "",
                        "dashboard_ready": True,
                    },
                    "status": {"state": "running", "summary": "Setup required", "health": "degraded"},
                }
            ],
        },
        "recent_jobs": [],
    }


def _updated_url_snapshot() -> dict:
    snapshot = _runtime_snapshot()
    snapshot["urls"]["items"][1]["url"] = "https://fresh.example.ts.net/native/openclaw/openclaw/#token=new"
    snapshot["installed_agents"]["agents"][0]["dashboard_url"] = "https://fresh.example.ts.net/native/openclaw/openclaw/#token=new"
    return snapshot


def _snapshot_for_case(case: dict) -> dict:
    variant = str(case.get("snapshot_variant") or "default").strip().lower()
    if variant == "remote_blocked":
        return _remote_blocked_snapshot()
    if variant == "setup_incomplete":
        return _setup_incomplete_snapshot()
    if variant == "updated_url":
        return _updated_url_snapshot()
    return _runtime_snapshot()


def _first_url(text: str) -> str:
    match = re.search(r"https://[^\s\"']+", text or "")
    return match.group(0) if match else "https://example.ts.net/native/openclaw/openclaw/#token=abc"


def _load_cases() -> list[dict]:
    return json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))


def _install_fake_agent_backend(monkeypatch, captured: list[dict]):
    def fake_init(self, *args, **kwargs):
        system_prompt = str(kwargs.get("system_prompt") or "")
        agent_name = str(kwargs.get("agent_name") or "")
        tools = kwargs.get("tools") or []
        tool_names = [getattr(tool, "__name__", getattr(tool, "name", "")) for tool in tools]
        self._test_agent_name = agent_name
        self._test_system_prompt = system_prompt
        self._test_tool_names = tool_names
        captured.append(
            {
                "agent_name": agent_name,
                "system_prompt": system_prompt,
                "tool_names": tool_names,
            }
        )
        return None

    def fake_run(self, *args, **kwargs):
        structured_model = kwargs.get("structured_output_model")
        user_input = kwargs.get("user_input", "")
        text = user_input if isinstance(user_input, str) else json.dumps(user_input)
        lowered = text.lower()
        agent_name = getattr(self, "_test_agent_name", "")
        system_prompt = getattr(self, "_test_system_prompt", "")

        if structured_model is WorkflowPlan:
            if "install openclaw" in lowered:
                return WorkflowPlan(
                    route="execute",
                    task_brief="Install openclaw",
                    execution_mode="async",
                    acceptance_criteria=["A background install job is started and trackable."],
                )
            if "remote tailscale" in lowered or "set up openclaw" in lowered:
                return WorkflowPlan(
                    route="execute",
                    task_brief="Set up OpenClaw for remote Tailscale access",
                    execution_mode="sync",
                    acceptance_criteria=["Return the concrete next step required for remote Tailscale dashboard access."],
                )
            return WorkflowPlan(route="direct_answer", user_message="No workflow action was required.")

        if structured_model is VerificationResult:
            if "https://login.tailscale.com/f/serve?node=openclaw-node" in lowered:
                return VerificationResult(
                    passed=True,
                    user_message=(
                        "Remote OpenClaw requires Tailscale before the dashboard can open. "
                        "Enable Tailscale Serve at https://login.tailscale.com/f/serve?node=openclaw-node."
                    ),
                    evidence=["Tailscale Serve enablement is the concrete next step."],
                    retryable=False,
                )
            if "track_job" in lowered and "installing openclaw" in lowered:
                return VerificationResult(
                    passed=True,
                    user_message="Installing openclaw... Started in the background.",
                    evidence=["Job job-123 exists and is trackable."],
                    retryable=False,
                )
            return VerificationResult(
                passed=True,
                user_message="Verified.",
                evidence=["The workflow produced a concrete result."],
                retryable=False,
            )

        if agent_name.endswith("workflow-executor"):
            if "install openclaw" in lowered:
                return {
                    "message": "Installing openclaw...",
                    "ui_action": {
                        "type": "track_job",
                        "job_id": "job-123",
                        "message": "Installing openclaw...",
                    },
                }
            if "remote tailscale" in lowered or "set up openclaw" in lowered:
                return {
                    "message": (
                        "Remote OpenClaw requires Tailscale before the dashboard can open. "
                        "Enable Tailscale Serve at https://login.tailscale.com/f/serve?node=openclaw-node."
                    )
                }
            return {"message": "Workflow completed."}

        if agent_name == "armorer:core:task":
            if "remote" in lowered and "blocked" in lowered and "tailscale" in lowered:
                if "https://login.tailscale.com/f/serve?node=openclaw-node" in system_prompt:
                    return {
                        "message": (
                            "The remote OpenClaw dashboard is blocked because Tailscale Serve is disabled. "
                            "Enable it at https://login.tailscale.com/f/serve?node=openclaw-node"
                        )
                    }
            if "remote" in lowered and "dashboard" in lowered and "what do i need" in lowered:
                if "https://login.tailscale.com/f/serve?node=openclaw-node" in system_prompt:
                    return {
                        "message": (
                            "Tailscale Serve is not enabled for the remote OpenClaw dashboard yet. "
                            "Enable it here: https://login.tailscale.com/f/serve?node=openclaw-node"
                        )
                    }
            if "missing" in lowered and "setup" in lowered:
                return {
                    "message": (
                        "OpenClaw setup is still missing OPENAI_API_KEY and TELEGRAM_BOT_TOKEN."
                    )
                }
            if "url" in lowered or "dashboard" in lowered or "link" in lowered:
                return {"message": _first_url(system_prompt)}
            if "status" in lowered or "healthy" in lowered:
                return {"message": "OpenClaw is healthy."}
            if "debug" in lowered or "pairing" in lowered or "failing" in lowered:
                return {"message": "I inspected the pairing flow and the likely cause is a stale approval state."}
            return {"message": "ok"}

        return {"message": "ok"}

    monkeypatch.setattr("armorer.agent.BaseAgent.init_agent", fake_init, raising=True)
    monkeypatch.setattr("armorer.agent.BaseAgent.run", fake_run, raising=True)


def _agent_record(captured: list[dict], agent_name: str) -> dict:
    for item in reversed(captured):
        if item["agent_name"] == agent_name:
            return item
    raise AssertionError(f"Agent init record not found for {agent_name}")


@pytest.mark.parametrize("case", _load_cases(), ids=lambda case: case["id"])
def test_core_eval_corpus_cases(tmp_path: Path, monkeypatch, case: dict):
    config_dir = _setup(tmp_path, monkeypatch)
    snapshot = _snapshot_for_case(case)
    captured_agents: list[dict] = []
    captured_audits: list[tuple[str, dict]] = []

    _install_fake_agent_backend(monkeypatch, captured_agents)

    monkeypatch.setattr(
        "armorer.core.handler.build_runtime_state_snapshot",
        lambda agent="": snapshot,
        raising=True,
    )
    monkeypatch.setattr(
        "armorer.tools.runtime_state_tools.build_runtime_state_snapshot",
        lambda agent="": snapshot,
        raising=True,
    )
    monkeypatch.setattr(
        ArmorerCoreHandler,
        "_focus_mode_preflight",
        lambda self, conversation_id, prompt: (prompt, None),
        raising=True,
    )
    monkeypatch.setattr(
        ArmorerCoreHandler,
        "_handle_telegram_setup_flow",
        lambda self, source, conversation_id, prompt: (prompt, None),
        raising=True,
    )
    monkeypatch.setattr(
        ArmorerCoreHandler,
        "_handle_openclaw_setup_flow",
        lambda self, source, conversation_id, prompt, task_id: (prompt, None),
        raising=True,
    )
    monkeypatch.setattr(
        ArmorerCoreHandler,
        "_setup_security_preflight",
        lambda self, conversation_id, prompt: (prompt, None),
        raising=True,
    )
    monkeypatch.setattr(
        ArmorerCoreHandler,
        "_secure_decision_preflight",
        lambda self, conversation_id, prompt: (prompt, None),
        raising=True,
    )
    monkeypatch.setattr(
        ArmorerCoreHandler,
        "_audit",
        lambda self, event, **details: captured_audits.append((event, details)),
        raising=True,
    )

    for seed in case.get("preseed_memory", []):
        now = time.time()
        upsert_memory_record(
            DurableMemoryRecord(
                kind=MemoryKind(str(seed["kind"])),
                subject=str(seed["subject"]),
                value=dict(seed.get("value") or {}),
                source=str(seed.get("source") or "test"),
                verified=bool(seed.get("verified", True)),
                created_at=now,
                expires_at=now + 3600,
                scope=str(seed.get("scope") or "global"),
                tags=[str(tag) for tag in seed.get("tags", [])],
            )
        )

    handler = ArmorerCoreHandler(config_dir=config_dir)
    task_path = config_dir / "inbox" / f"{case['id']}.json"
    task_path.write_text(
        json.dumps(
            {
                "id": case["id"],
                "prompt": case["prompt"],
                "source": "cli",
                "timestamp": 0,
                "metadata": {"channel_id": "1", "user_id": "1"},
            }
        )
    )

    handler._process_inbox_task(str(task_path))

    out = json.loads((config_dir / "outbox" / f"{case['id']}.json").read_text())
    payload = json.loads(out["response"])
    for snippet in case.get("expected_message_substrings", []):
        assert snippet in payload.get("message", "")

    route_events = [details for event, details in captured_audits if event == "task_route_selected"]
    assert route_events, "Expected route audit event."
    assert route_events[-1]["mode"] == case["expected_mode"]

    if case["expected_mode"] == "workflow":
        executor = _agent_record(captured_agents, "armorer:core:workflow-executor")
        executor_tools = set(executor["tool_names"])
        for tool_name in case.get("expected_executor_tools", []):
            assert tool_name in executor_tools
    else:
        task_agent = _agent_record(captured_agents, "armorer:core:task")
        task_tools = set(task_agent["tool_names"])
        for tool_name in case.get("expected_task_tools", []):
            assert tool_name in task_tools
        for tool_name in case.get("forbidden_task_tools", []):
            assert tool_name not in task_tools

    if "expected_ui_action_type" in case:
        assert payload.get("ui_action", {}).get("type") == case["expected_ui_action_type"]

    if case.get("expected_memory_subjects"):
        subjects = {record.subject for record in list_memory_records()}
        for subject in case["expected_memory_subjects"]:
            assert subject in subjects

    if case.get("expected_memory_values"):
        values = {record.subject: record.value for record in list_memory_records()}
        for subject, expected_url in case["expected_memory_values"].items():
            assert values[subject]["url"] == expected_url
