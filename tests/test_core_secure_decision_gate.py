import json
from pathlib import Path

from armorer.config import ConfigManager
from armorer.core import ArmorerCoreHandler
from armorer.registry import AppMetadata, AppRegistry


def _setup(tmp_path: Path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    config_dir = tmp_path / "armorer"
    config_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(AppRegistry, "REGISTRY_FILE", config_dir / "registry.json")
    monkeypatch.setattr(ConfigManager, "VAULT_FILE", config_dir / "vault.json")
    monkeypatch.setattr(ConfigManager, "CONFIG_DIR", config_dir)
    (config_dir / "vault.json").write_text(json.dumps({"keys": {}, "secrets": {}}, indent=2))
    return config_dir


def test_secure_gate_requests_target_selection_for_ambiguous_high_risk_prompt(tmp_path: Path, monkeypatch):
    config_dir = _setup(tmp_path, monkeypatch)
    registry = AppRegistry()
    registry.add_app(AppMetadata(name="openclaw", install_path=str(tmp_path / "installed" / "openclaw")))

    handler = ArmorerCoreHandler(config_dir=config_dir)
    handler.config_manager.use_keyring = False
    inbox = config_dir / "inbox"
    task_path = inbox / "t1.json"
    task_path.write_text(
        json.dumps(
            {
                "id": "t1",
                "prompt": "restart it now",
                "source": "cli",
                "timestamp": 0,
                "metadata": {"channel_id": "1", "user_id": "1"},
            }
        )
    )

    handler._process_inbox_task(str(task_path))
    out = json.loads((config_dir / "outbox" / "t1.json").read_text())
    payload = json.loads(out["response"])
    assert payload.get("ui_action", {}).get("type") == "select"
    assert "openclaw" in payload.get("ui_action", {}).get("options", [])
    assert "target assistant is unclear" in payload.get("message", "").lower()


def test_secure_gate_resumes_after_target_selection(tmp_path: Path, monkeypatch):
    config_dir = _setup(tmp_path, monkeypatch)
    registry = AppRegistry()
    registry.add_app(AppMetadata(name="openclaw", install_path=str(tmp_path / "installed" / "openclaw")))
    handler = ArmorerCoreHandler(config_dir=config_dir)
    handler.config_manager.use_keyring = False

    from armorer import core as core_mod

    captured: dict[str, str] = {}

    def _noop_init_agent(self, *args, **kwargs):
        return None

    def _fake_run(self, user_input=None, *args, **kwargs):
        captured["user_input"] = str(user_input or "")
        return {"message": "ok"}

    monkeypatch.setattr(core_mod.BaseAgent, "init_agent", _noop_init_agent, raising=True)
    monkeypatch.setattr(core_mod.BaseAgent, "run", _fake_run, raising=True)

    inbox = config_dir / "inbox"
    # First pass: generate pending selection decision.
    (inbox / "t1.json").write_text(
        json.dumps({"id": "t1", "prompt": "restart it now", "source": "cli", "timestamp": 0, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "t1.json"))

    # Second pass: user provides selection.
    (inbox / "t2.json").write_text(
        json.dumps({"id": "t2", "prompt": "UI selection: openclaw", "source": "cli", "timestamp": 1, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "t2.json"))

    assert "Target assistant selected by operator: openclaw" in captured.get("user_input", "")
    out = json.loads((config_dir / "outbox" / "t2.json").read_text())
    payload = json.loads(out["response"])
    assert payload.get("message") == "ok"


def test_telegram_setup_requests_token_and_skips_llm(tmp_path: Path, monkeypatch):
    config_dir = _setup(tmp_path, monkeypatch)
    handler = ArmorerCoreHandler(config_dir=config_dir)
    handler.config_manager.use_keyring = False

    from armorer import core as core_mod

    def _should_not_run(*args, **kwargs):
        raise AssertionError("LLM should not run for telegram setup preflight.")

    monkeypatch.setattr(core_mod.BaseAgent, "run", _should_not_run, raising=True)

    inbox = config_dir / "inbox"
    (inbox / "tg1.json").write_text(
        json.dumps(
            {
                "id": "tg1",
                "prompt": "Can you help me setup telegram?",
                "source": "cli",
                "timestamp": 0,
                "metadata": {"channel_id": "1"},
            }
        )
    )
    handler._process_inbox_task(str(inbox / "tg1.json"))

    out = json.loads((config_dir / "outbox" / "tg1.json").read_text())
    payload = json.loads(out["response"])
    assert payload.get("ui_action", {}).get("type") == "text"
    assert "TELEGRAM_BOT_TOKEN" in payload.get("ui_action", {}).get("message", "")


def test_telegram_setup_flow_sets_config_and_returns_gateway_command(tmp_path: Path, monkeypatch):
    config_dir = _setup(tmp_path, monkeypatch)
    handler = ArmorerCoreHandler(config_dir=config_dir)
    handler.config_manager.use_keyring = False

    inbox = config_dir / "inbox"

    # 1) Ask setup -> token prompt
    (inbox / "tg1.json").write_text(
        json.dumps({"id": "tg1", "prompt": "setup telegram integration", "source": "cli", "timestamp": 0, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "tg1.json"))
    payload1 = json.loads(json.loads((config_dir / "outbox" / "tg1.json").read_text())["response"])
    assert payload1.get("ui_action", {}).get("type") == "text"

    # 2) Provide token -> admins prompt
    (inbox / "tg2.json").write_text(
        json.dumps({"id": "tg2", "prompt": "UI input: 123456:abcDEF_token_sample_value", "source": "cli", "timestamp": 1, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "tg2.json"))
    payload2 = json.loads(json.loads((config_dir / "outbox" / "tg2.json").read_text())["response"])
    assert payload2.get("ui_action", {}).get("type") == "text"
    assert "admin" in payload2.get("message", "").lower()

    # 3) Provide admins -> alert chat prompt
    (inbox / "tg3.json").write_text(
        json.dumps({"id": "tg3", "prompt": "UI input: 12345,-100999", "source": "cli", "timestamp": 2, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "tg3.json"))
    payload3 = json.loads(json.loads((config_dir / "outbox" / "tg3.json").read_text())["response"])
    assert payload3.get("ui_action", {}).get("type") == "text"
    assert "ALERT_CHAT_ID" in payload3.get("message", "")

    # 4) Skip alert chat -> interactive command
    (inbox / "tg4.json").write_text(
        json.dumps({"id": "tg4", "prompt": "UI input: skip", "source": "cli", "timestamp": 3, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "tg4.json"))
    payload4 = json.loads(json.loads((config_dir / "outbox" / "tg4.json").read_text())["response"])
    assert payload4.get("ui_action", {}).get("type") == "interactive_command"
    assert payload4.get("ui_action", {}).get("command") == "armorer gateway telegram"

    cm = ConfigManager()
    cm.use_keyring = False
    assert cm.get_key("TELEGRAM_BOT_TOKEN") == "123456:abcDEF_token_sample_value"
    assert cm.get_key("ARMORER_TELEGRAM_ADMIN_USER_IDS") == "12345,-100999"
    assert cm.get_key("ARMORER_TELEGRAM_ADMIN_CHAT_IDS") == "12345,-100999"
    assert cm.get_key("ARMORER_GATEWAY_TELEGRAM_ENABLED") == "true"


def test_pending_telegram_setup_does_not_hijack_unrelated_prompt(tmp_path: Path, monkeypatch):
    config_dir = _setup(tmp_path, monkeypatch)
    handler = ArmorerCoreHandler(config_dir=config_dir)
    handler.config_manager.use_keyring = False

    from armorer import core as core_mod

    captured: dict[str, str] = {}

    def _noop_init_agent(self, *args, **kwargs):
        return None

    def _fake_run(self, user_input=None, *args, **kwargs):
        captured["user_input"] = str(user_input or "")
        return {"message": "normal_flow_ok"}

    monkeypatch.setattr(core_mod.BaseAgent, "init_agent", _noop_init_agent, raising=True)
    monkeypatch.setattr(core_mod.BaseAgent, "run", _fake_run, raising=True)

    inbox = config_dir / "inbox"

    # Start Telegram setup so pending state exists.
    (inbox / "tg1.json").write_text(
        json.dumps({"id": "tg1", "prompt": "setup telegram", "source": "cli", "timestamp": 0, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "tg1.json"))

    # Unrelated prompt should not be consumed by Telegram flow.
    (inbox / "q1.json").write_text(
        json.dumps({"id": "q1", "prompt": "what agents are installed right now?", "source": "cli", "timestamp": 1, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "q1.json"))

    assert "what agents are installed right now?" in captured.get("user_input", "")
    payload = json.loads(json.loads((config_dir / "outbox" / "q1.json").read_text())["response"])
    assert payload.get("message") == "normal_flow_ok"


def test_telegram_setup_admin_step_answers_question_instead_of_advancing(tmp_path: Path, monkeypatch):
    config_dir = _setup(tmp_path, monkeypatch)
    handler = ArmorerCoreHandler(config_dir=config_dir)
    handler.config_manager.use_keyring = False

    inbox = config_dir / "inbox"

    # Enter admin collection step.
    (inbox / "tg1.json").write_text(
        json.dumps({"id": "tg1", "prompt": "setup telegram integration", "source": "cli", "timestamp": 0, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "tg1.json"))
    (inbox / "tg2.json").write_text(
        json.dumps({"id": "tg2", "prompt": "UI input: 123456:abcDEF_token_sample_value", "source": "cli", "timestamp": 1, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "tg2.json"))

    # Ask a question instead of giving IDs.
    (inbox / "tg3.json").write_text(
        json.dumps({"id": "tg3", "prompt": "UI input: how can I get that?", "source": "cli", "timestamp": 2, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "tg3.json"))
    payload3 = json.loads(json.loads((config_dir / "outbox" / "tg3.json").read_text())["response"])

    assert payload3.get("ui_action", {}).get("type") == "text"
    assert "getUpdates" in payload3.get("message", "")
    assert "from.id" in payload3.get("message", "")
    assert "chat.id" in payload3.get("message", "")


def test_telegram_setup_admin_step_rejects_invalid_ids(tmp_path: Path, monkeypatch):
    config_dir = _setup(tmp_path, monkeypatch)
    handler = ArmorerCoreHandler(config_dir=config_dir)
    handler.config_manager.use_keyring = False

    inbox = config_dir / "inbox"

    # Enter admin collection step.
    (inbox / "tg1.json").write_text(
        json.dumps({"id": "tg1", "prompt": "setup telegram integration", "source": "cli", "timestamp": 0, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "tg1.json"))
    (inbox / "tg2.json").write_text(
        json.dumps({"id": "tg2", "prompt": "UI input: 123456:abcDEF_token_sample_value", "source": "cli", "timestamp": 1, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "tg2.json"))

    # Invalid IDs should not advance flow.
    (inbox / "tg3.json").write_text(
        json.dumps({"id": "tg3", "prompt": "UI input: abc,-hello", "source": "cli", "timestamp": 2, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "tg3.json"))
    payload3 = json.loads(json.loads((config_dir / "outbox" / "tg3.json").read_text())["response"])

    assert payload3.get("ui_action", {}).get("type") == "text"
    assert "numeric Telegram user/chat IDs" in payload3.get("message", "")
    cid = handler.guard.conversation_id(source="cli", metadata={"channel_id": "1"})
    assert handler._pending_decisions.get(cid, {}).get("type") == "telegram_setup_admins"


def test_pending_telegram_admin_step_routes_unrelated_question_to_llm(tmp_path: Path, monkeypatch):
    config_dir = _setup(tmp_path, monkeypatch)
    handler = ArmorerCoreHandler(config_dir=config_dir)
    handler.config_manager.use_keyring = False

    from armorer import core as core_mod

    captured: dict[str, str] = {}

    def _noop_init_agent(self, *args, **kwargs):
        return None

    def _fake_run(self, user_input=None, *args, **kwargs):
        captured["user_input"] = str(user_input or "")
        return {"message": "llm_answer"}

    monkeypatch.setattr(core_mod.BaseAgent, "init_agent", _noop_init_agent, raising=True)
    monkeypatch.setattr(core_mod.BaseAgent, "run", _fake_run, raising=True)

    inbox = config_dir / "inbox"

    # Enter admin collection step.
    (inbox / "tg1.json").write_text(
        json.dumps({"id": "tg1", "prompt": "setup telegram integration", "source": "cli", "timestamp": 0, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "tg1.json"))
    (inbox / "tg2.json").write_text(
        json.dumps({"id": "tg2", "prompt": "UI input: 123456:abcDEF_token_sample_value", "source": "cli", "timestamp": 1, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "tg2.json"))

    # Unrelated question should be sent to normal LLM path, not consumed as admin IDs.
    (inbox / "q1.json").write_text(
        json.dumps({"id": "q1", "prompt": "UI input: what agents are currently running?", "source": "cli", "timestamp": 2, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "q1.json"))
    payload = json.loads(json.loads((config_dir / "outbox" / "q1.json").read_text())["response"])

    assert payload.get("message") == "llm_answer"
    assert "what agents are currently running?" in captured.get("user_input", "")
    cid = handler.guard.conversation_id(source="cli", metadata={"channel_id": "1"})
    assert handler._pending_decisions.get(cid, {}).get("type") == "telegram_setup_admins"


def test_setup_security_profile_is_requested_for_third_party_agent_setup(tmp_path: Path, monkeypatch):
    config_dir = _setup(tmp_path, monkeypatch)
    handler = ArmorerCoreHandler(config_dir=config_dir)
    handler.config_manager.use_keyring = False

    inbox = config_dir / "inbox"
    (inbox / "s1.json").write_text(
        json.dumps(
            {
                "id": "s1",
                "prompt": "install https://github.com/Significant-Gravitas/AutoGPT and configure it",
                "source": "cli",
                "timestamp": 0,
                "metadata": {"channel_id": "1"},
            }
        )
    )
    handler._process_inbox_task(str(inbox / "s1.json"))
    payload = json.loads(json.loads((config_dir / "outbox" / "s1.json").read_text())["response"])
    assert payload.get("ui_action", {}).get("type") == "select"
    assert payload.get("ui_action", {}).get("options") == ["strict", "balanced", "flexible"]


def test_setup_security_profile_selection_resumes_with_context(tmp_path: Path, monkeypatch):
    config_dir = _setup(tmp_path, monkeypatch)
    handler = ArmorerCoreHandler(config_dir=config_dir)
    handler.config_manager.use_keyring = False

    from armorer import core as core_mod

    captured: dict[str, str] = {}

    def _noop_init_agent(self, *args, **kwargs):
        return None

    def _fake_run(self, user_input=None, *args, **kwargs):
        captured["user_input"] = str(user_input or "")
        return {"message": "ok"}

    monkeypatch.setattr(core_mod.BaseAgent, "init_agent", _noop_init_agent, raising=True)
    monkeypatch.setattr(core_mod.BaseAgent, "run", _fake_run, raising=True)

    inbox = config_dir / "inbox"
    (inbox / "s1.json").write_text(
        json.dumps(
            {
                "id": "s1",
                "prompt": "setup third party assistant from github.com/foo/bar",
                "source": "cli",
                "timestamp": 0,
                "metadata": {"channel_id": "1"},
            }
        )
    )
    handler._process_inbox_task(str(inbox / "s1.json"))

    (inbox / "s2.json").write_text(
        json.dumps(
            {
                "id": "s2",
                "prompt": "UI selection: strict",
                "source": "cli",
                "timestamp": 1,
                "metadata": {"channel_id": "1"},
            }
        )
    )
    handler._process_inbox_task(str(inbox / "s2.json"))
    payload = json.loads(json.loads((config_dir / "outbox" / "s2.json").read_text())["response"])
    assert payload.get("message") == "ok"
    assert "[SECURE_SETUP_PROFILE=strict]" in captured.get("user_input", "")


def test_focus_mode_blocks_unrelated_questions_during_setup_config(tmp_path: Path, monkeypatch):
    config_dir = _setup(tmp_path, monkeypatch)
    handler = ArmorerCoreHandler(config_dir=config_dir)
    handler.config_manager.use_keyring = False

    inbox = config_dir / "inbox"
    (inbox / "f1.json").write_text(
        json.dumps({"id": "f1", "prompt": "help me setup telegram for openclaw", "source": "cli", "timestamp": 0, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "f1.json"))

    (inbox / "f2.json").write_text(
        json.dumps({"id": "f2", "prompt": "what is the weather today?", "source": "cli", "timestamp": 1, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "f2.json"))
    payload = json.loads(json.loads((config_dir / "outbox" / "f2.json").read_text())["response"])

    assert payload.get("ui_action", {}).get("type") == "confirm"
    assert "focused on assistant setup/configuration" in payload.get("message", "").lower()


def test_focus_mode_switch_yes_resumes_unrelated_prompt(tmp_path: Path, monkeypatch):
    config_dir = _setup(tmp_path, monkeypatch)
    handler = ArmorerCoreHandler(config_dir=config_dir)
    handler.config_manager.use_keyring = False

    from armorer import core as core_mod

    captured: dict[str, str] = {}

    def _noop_init_agent(self, *args, **kwargs):
        return None

    def _fake_run(self, user_input=None, *args, **kwargs):
        captured["user_input"] = str(user_input or "")
        return {"message": "switched_ok"}

    monkeypatch.setattr(core_mod.BaseAgent, "init_agent", _noop_init_agent, raising=True)
    monkeypatch.setattr(core_mod.BaseAgent, "run", _fake_run, raising=True)

    inbox = config_dir / "inbox"
    (inbox / "f1.json").write_text(
        json.dumps({"id": "f1", "prompt": "setup telegram for autogpt", "source": "cli", "timestamp": 0, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "f1.json"))

    (inbox / "f2.json").write_text(
        json.dumps({"id": "f2", "prompt": "tell me a joke", "source": "cli", "timestamp": 1, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "f2.json"))

    (inbox / "f3.json").write_text(
        json.dumps({"id": "f3", "prompt": "UI confirmation: yes", "source": "cli", "timestamp": 2, "metadata": {"channel_id": "1"}})
    )
    handler._process_inbox_task(str(inbox / "f3.json"))
    payload = json.loads(json.loads((config_dir / "outbox" / "f3.json").read_text())["response"])

    assert payload.get("message") == "switched_ok"
    assert "tell me a joke" in captured.get("user_input", "")
