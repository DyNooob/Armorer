import json
from pathlib import Path

from armorer.config import ConfigManager
from armorer.core import ArmorerCoreHandler
from armorer.core.memory_store import list_memory_records
from armorer.core.router_models import ExecutionMode, RouteDecision
from armorer.registry import AppRegistry


def _setup(tmp_path: Path, monkeypatch):
    config_dir = tmp_path / "armorer"
    config_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(AppRegistry, "REGISTRY_FILE", config_dir / "registry.json")
    monkeypatch.setattr(ConfigManager, "VAULT_FILE", config_dir / "vault.json")
    monkeypatch.setattr(ConfigManager, "CONFIG_DIR", config_dir)
    (config_dir / "vault.json").write_text(json.dumps({"keys": {}, "secrets": {}}, indent=2))
    return config_dir


def test_remote_unsigned_task_rejected_when_no_signing_key(tmp_path: Path, monkeypatch):
    config_dir = _setup(tmp_path, monkeypatch)
    handler = ArmorerCoreHandler(config_dir=config_dir)
    inbox = config_dir / "inbox"
    task_path = inbox / "t1.json"
    task_path.write_text(
        json.dumps(
            {
                "id": "t1",
                "prompt": "status",
                "source": "telegram",
                "timestamp": 0,
                "metadata": {"channel_id": "1", "user_id": "1"},
            }
        )
    )
    handler._process_inbox_task(str(task_path))
    out = json.loads((config_dir / "outbox" / "t1.json").read_text())
    payload = json.loads(out["response"])
    assert "signature verification failed" in payload.get("message", "").lower()


def test_local_unsigned_cli_task_allowed_by_default(tmp_path: Path, monkeypatch):
    config_dir = _setup(tmp_path, monkeypatch)
    handler = ArmorerCoreHandler(config_dir=config_dir)

    from armorer import core as core_mod

    def _noop_init_agent(self, *args, **kwargs):
        return None

    def _fake_run(self, *args, **kwargs):
        return {"message": "ok"}

    monkeypatch.setattr(core_mod.BaseAgent, "init_agent", _noop_init_agent, raising=True)
    monkeypatch.setattr(core_mod.BaseAgent, "run", _fake_run, raising=True)

    inbox = config_dir / "inbox"
    task_path = inbox / "t2.json"
    task_path.write_text(
        json.dumps(
            {
                "id": "t2",
                "prompt": "status",
                "source": "cli",
                "timestamp": 0,
                "metadata": {"channel_id": "1", "user_id": "1"},
            }
        )
    )
    handler._process_inbox_task(str(task_path))
    out = json.loads((config_dir / "outbox" / "t2.json").read_text())
    payload = json.loads(out["response"])
    assert payload.get("message") == "ok"


def test_urls_command_returns_built_in_url_summary(tmp_path: Path, monkeypatch):
    config_dir = _setup(tmp_path, monkeypatch)
    handler = ArmorerCoreHandler(config_dir=config_dir)
    monkeypatch.setattr(
        "armorer.web.services.urls_summary",
        lambda agent="": {
            "ok": True,
            "items": [
                {
                    "label": "Armorer",
                    "url": "https://raspberrypi.tailnet.ts.net",
                    "note": "Private via Tailscale",
                },
                {
                    "label": "openclaw dashboard",
                    "url": "https://raspberrypi.tailnet.ts.net/native/openclaw/openclaw/#token=abc123",
                    "note": "Ready",
                },
            ],
            "notes": [],
        },
    )

    inbox = config_dir / "inbox"
    task_path = inbox / "t3.json"
    task_path.write_text(
        json.dumps(
            {
                "id": "t3",
                "prompt": "/urls openclaw",
                "source": "cli",
                "timestamp": 0,
                "metadata": {"channel_id": "1", "user_id": "1"},
            }
        )
    )
    handler._process_inbox_task(str(task_path))
    out = json.loads((config_dir / "outbox" / "t3.json").read_text())
    payload = json.loads(out["response"])
    assert "Armorer URLs" in payload.get("message", "")
    assert "openclaw dashboard" in payload.get("message", "")


def test_natural_language_dashboard_question_includes_runtime_access_snapshot(tmp_path: Path, monkeypatch):
    config_dir = _setup(tmp_path, monkeypatch)
    captured: dict[str, str] = {}

    from armorer import core as core_mod

    def _noop_init_agent(self, *args, **kwargs):
        captured["system_prompt"] = kwargs.get("system_prompt", "")
        return None

    def _fake_run(self, *args, **kwargs):
        return {"message": "Here is the dashboard URL."}

    monkeypatch.setattr(core_mod.BaseAgent, "init_agent", _noop_init_agent, raising=True)
    monkeypatch.setattr(core_mod.BaseAgent, "run", _fake_run, raising=True)
    monkeypatch.setattr(
        "armorer.web.services.urls_summary",
        lambda agent="": {
            "ok": True,
            "items": [
                {
                    "label": "openclaw dashboard",
                    "url": "https://raspberrypi.tailnet.ts.net/native/openclaw/openclaw/#token=abc123",
                    "note": "Ready",
                }
            ],
            "notes": [],
        },
    )
    monkeypatch.setattr(
        "armorer.web.services.installed_agents_summary",
        lambda: {"ok": True, "agents": [{"alias": "openclaw", "dashboard_url": "https://raspberrypi.tailnet.ts.net/native/openclaw/openclaw/#token=abc123"}]},
    )

    handler = ArmorerCoreHandler(config_dir=config_dir)
    inbox = config_dir / "inbox"
    task_path = inbox / "t4.json"
    task_path.write_text(
        json.dumps(
            {
                "id": "t4",
                "prompt": "give me the url for openclaw dashboard",
                "source": "cli",
                "timestamp": 0,
                "metadata": {"channel_id": "1", "user_id": "1"},
            }
        )
    )
    handler._process_inbox_task(str(task_path))

    prompt = captured.get("system_prompt", "")
    assert "Runtime Access Snapshot" in prompt
    assert "https://raspberrypi.tailnet.ts.net/native/openclaw/openclaw/#token=abc123" in prompt
    assert "Do not guess from docker-compose defaults" in prompt


def test_process_inbox_task_includes_execution_mode_and_runtime_state_tools(tmp_path: Path, monkeypatch):
    config_dir = _setup(tmp_path, monkeypatch)
    captured: dict[str, object] = {}

    from armorer import core as core_mod

    def _fake_init_agent(self, *args, **kwargs):
        captured["system_prompt"] = kwargs.get("system_prompt", "")
        captured["tools"] = kwargs.get("tools", [])
        return None

    def _fake_run(self, *args, **kwargs):
        return {"message": "Here is the dashboard URL."}

    monkeypatch.setattr(core_mod.BaseAgent, "init_agent", _fake_init_agent, raising=True)
    monkeypatch.setattr(core_mod.BaseAgent, "run", _fake_run, raising=True)
    monkeypatch.setattr(
        ArmorerCoreHandler,
        "_route_execution_mode",
        lambda self, run_context: RouteDecision(
            mode=ExecutionMode.RETRIEVAL,
            reason="Runtime access lookup.",
            confidence=0.97,
            required_tool_groups=["runtime_state"],
        ),
        raising=True,
    )
    monkeypatch.setattr(
        "armorer.web.services.urls_summary",
        lambda agent="": {
            "ok": True,
            "items": [{"label": "openclaw dashboard", "url": "https://example.ts.net/native/openclaw/openclaw/#token=abc", "note": "Ready"}],
            "notes": [],
        },
    )
    monkeypatch.setattr(
        "armorer.web.services.installed_agents_summary",
        lambda: {"ok": True, "agents": [{"alias": "openclaw", "agent_id": "openclaw", "dashboard_url": "https://example.ts.net/native/openclaw/openclaw/#token=abc"}]},
    )
    monkeypatch.setattr("armorer.web.services.status_summary", lambda: {"ok": True, "core_running": True, "telegram_gateway_running": True, "llm": {"provider": "openai", "model": "gpt-4o-mini"}})
    monkeypatch.setattr("armorer.web.services.read_recent_jobs", lambda limit=10: [])

    handler = ArmorerCoreHandler(config_dir=config_dir)
    inbox = config_dir / "inbox"
    task_path = inbox / "t5.json"
    task_path.write_text(
        json.dumps(
            {
                "id": "t5",
                "prompt": "what is the openclaw dashboard url",
                "source": "cli",
                "timestamp": 0,
                "metadata": {"channel_id": "1", "user_id": "1"},
            }
        )
    )

    handler._process_inbox_task(str(task_path))

    prompt = str(captured.get("system_prompt") or "")
    tools = captured.get("tools") or []
    tool_names = {getattr(tool, "__name__", getattr(tool, "name", "")) for tool in tools}
    assert "Execution Mode" in prompt
    assert "mode: retrieval" in prompt
    assert "get_runtime_access_snapshot" in tool_names
    assert "get_dashboard_urls" in tool_names
    assert "runtime_access_specialist" in tool_names
    assert "setup_state_specialist" in tool_names
    assert "repair_specialist" in tool_names
    assert "install_agent" not in tool_names
    assert "run_agent" not in tool_names
    assert "stop_agent" not in tool_names


def test_runtime_retrieval_promotes_verified_url_memory(tmp_path: Path, monkeypatch):
    config_dir = _setup(tmp_path, monkeypatch)

    from armorer import core as core_mod

    monkeypatch.setattr(core_mod.BaseAgent, "init_agent", lambda self, *args, **kwargs: None, raising=True)
    monkeypatch.setattr(core_mod.BaseAgent, "run", lambda self, *args, **kwargs: {"message": "https://example.ts.net/native/openclaw/openclaw/#token=abc"}, raising=True)
    monkeypatch.setattr(
        ArmorerCoreHandler,
        "_route_execution_mode",
        lambda self, run_context: RouteDecision(
            mode=ExecutionMode.RETRIEVAL,
            reason="Runtime access lookup.",
            confidence=0.97,
            required_tool_groups=["runtime_state"],
        ),
        raising=True,
    )
    monkeypatch.setattr(
        "armorer.web.services.urls_summary",
        lambda agent="": {
            "ok": True,
            "items": [{"label": "openclaw dashboard", "url": "https://example.ts.net/native/openclaw/openclaw/#token=abc", "note": "Ready", "access": "remote_tailscale", "ready": True}],
            "notes": [],
        },
    )
    monkeypatch.setattr(
        "armorer.web.services.installed_agents_summary",
        lambda: {"ok": True, "agents": [{"alias": "openclaw", "agent_id": "openclaw", "dashboard_url": "https://example.ts.net/native/openclaw/openclaw/#token=abc"}]},
    )
    monkeypatch.setattr("armorer.web.services.status_summary", lambda: {"ok": True, "core_running": True, "telegram_gateway_running": True, "llm": {"provider": "openai", "model": "gpt-4o-mini"}})
    monkeypatch.setattr("armorer.web.services.read_recent_jobs", lambda limit=10: [])

    handler = ArmorerCoreHandler(config_dir=config_dir)
    inbox = config_dir / "inbox"
    task_path = inbox / "t6.json"
    task_path.write_text(
        json.dumps(
            {
                "id": "t6",
                "prompt": "give me the url for openclaw dashboard",
                "source": "cli",
                "timestamp": 0,
                "metadata": {"channel_id": "1", "user_id": "1"},
            }
        )
    )

    handler._process_inbox_task(str(task_path))

    assert any(item.subject == "url:openclaw_dashboard" for item in list_memory_records())


def test_route_selection_is_audited(tmp_path: Path, monkeypatch):
    config_dir = _setup(tmp_path, monkeypatch)
    captured_events: list[tuple[str, dict]] = []

    from armorer import core as core_mod

    monkeypatch.setattr(core_mod.BaseAgent, "init_agent", lambda self, *args, **kwargs: None, raising=True)
    monkeypatch.setattr(core_mod.BaseAgent, "run", lambda self, *args, **kwargs: {"message": "https://example.ts.net/native/openclaw/openclaw/#token=abc"}, raising=True)
    monkeypatch.setattr(
        ArmorerCoreHandler,
        "_route_execution_mode",
        lambda self, run_context: RouteDecision(
            mode=ExecutionMode.RETRIEVAL,
            reason="Runtime access lookup.",
            confidence=0.97,
            required_tool_groups=["runtime_state"],
        ),
        raising=True,
    )
    monkeypatch.setattr(
        ArmorerCoreHandler,
        "_audit",
        lambda self, event, **details: captured_events.append((event, details)),
        raising=True,
    )
    monkeypatch.setattr(
        "armorer.web.services.urls_summary",
        lambda agent="": {"ok": True, "items": [], "notes": []},
    )
    monkeypatch.setattr(
        "armorer.web.services.installed_agents_summary",
        lambda: {"ok": True, "agents": []},
    )
    monkeypatch.setattr("armorer.web.services.status_summary", lambda: {"ok": True, "core_running": True, "telegram_gateway_running": True, "llm": {"provider": "openai", "model": "gpt-4o-mini"}})
    monkeypatch.setattr("armorer.web.services.read_recent_jobs", lambda limit=10: [])

    handler = ArmorerCoreHandler(config_dir=config_dir)
    inbox = config_dir / "inbox"
    task_path = inbox / "t7.json"
    task_path.write_text(
        json.dumps(
            {
                "id": "t7",
                "prompt": "give me the url for openclaw dashboard",
                "source": "cli",
                "timestamp": 0,
                "metadata": {"channel_id": "1", "user_id": "1"},
            }
        )
    )

    handler._process_inbox_task(str(task_path))

    route_events = [details for event, details in captured_events if event == "task_route_selected"]
    assert route_events
    assert route_events[-1]["mode"] == "retrieval"
    assert route_events[-1]["tool_groups"] == ["runtime_state"]
