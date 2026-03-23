from fastapi.testclient import TestClient
from types import SimpleNamespace

from armorer.web.api import app


client = TestClient(app)


def test_status_endpoint_shape(monkeypatch):
    monkeypatch.setattr(
        "armorer.web.api.status_summary",
        lambda: {
            "ok": True,
            "runtime_mode": "docker-enabled",
            "core_running": True,
            "telegram": {"enabled": True, "bot_token_configured": True, "routing_configured": True, "setup_complete": True},
        },
    )
    resp = client.get("/api/status")
    assert resp.status_code == 200
    payload = resp.json()
    assert payload["ok"] is True
    assert "runtime_mode" in payload


def test_settings_endpoint_shape(monkeypatch):
    monkeypatch.setattr(
        "armorer.web.api.settings_summary",
        lambda: {
            "ok": True,
            "config_dir": "/tmp/.armorer",
            "env_path": ".env",
            "vault_path": "/tmp/.armorer/vault.json",
            "non_secret_settings": [{"key": "MODEL_PROVIDER", "value": "openai", "source": "env_file"}],
            "secret_settings": [{"key": "OPENAI_API_KEY", "configured": True, "source": "vault", "description": "", "aliases": []}],
            "guard_settings": {"alerting_enabled": True},
            "sections": {"llm": {"provider": "openai", "required_key": "OPENAI_API_KEY", "credential_present": True, "model_choices": ["gpt-5.4"]}},
        },
    )
    resp = client.get("/api/settings")
    assert resp.status_code == 200
    payload = resp.json()
    assert payload["ok"] is True
    assert payload["non_secret_settings"][0]["key"] == "MODEL_PROVIDER"
    assert payload["secret_settings"][0]["key"] == "OPENAI_API_KEY"
    assert payload["sections"]["llm"]["provider"] == "openai"
    assert payload["sections"]["llm"]["required_key"] == "OPENAI_API_KEY"


def test_settings_update_requires_token(monkeypatch):
    monkeypatch.setenv("ARMORER_UI_API_TOKEN", "secret-token")
    resp = client.post("/api/settings", json={"llm": {"provider": "openai"}})
    assert resp.status_code == 401


def test_settings_update_accepts_valid_token(monkeypatch):
    monkeypatch.setenv("ARMORER_UI_API_TOKEN", "secret-token")
    monkeypatch.setattr(
        "armorer.web.api.update_settings",
        lambda payload: {
            "ok": True,
            "config_dir": "/tmp/.armorer",
            "env_path": ".env",
            "vault_path": "/tmp/.armorer/vault.json",
            "non_secret_settings": [],
            "secret_settings": [],
            "guard_settings": {},
            "sections": {"llm": {"provider": payload["llm"]["provider"]}},
        },
    )
    resp = client.post(
        "/api/settings",
        headers={"X-ARMORER-UI-TOKEN": "secret-token"},
        json={"llm": {"provider": "gemini"}},
    )
    assert resp.status_code == 200
    assert resp.json()["sections"]["llm"]["provider"] == "gemini"


def test_settings_secret_requires_token(monkeypatch):
    monkeypatch.setenv("ARMORER_UI_API_TOKEN", "secret-token")
    resp = client.get("/api/settings/secret", params={"key": "OPENAI_API_KEY"})
    assert resp.status_code == 401


def test_settings_secret_accepts_valid_token(monkeypatch):
    monkeypatch.setenv("ARMORER_UI_API_TOKEN", "secret-token")
    monkeypatch.setattr(
        "armorer.web.api.reveal_secret_value",
        lambda key: {"ok": True, "key": key, "configured": True, "value": "sk-live-demo"},
    )
    resp = client.get(
        "/api/settings/secret",
        headers={"X-ARMORER-UI-TOKEN": "secret-token"},
        params={"key": "OPENAI_API_KEY"},
    )
    assert resp.status_code == 200
    payload = resp.json()
    assert payload["configured"] is True
    assert payload["value"] == "sk-live-demo"


def test_settings_telegram_sync_accepts_valid_token(monkeypatch):
    monkeypatch.setenv("ARMORER_UI_API_TOKEN", "secret-token")
    monkeypatch.setattr(
        "armorer.web.api.sync_telegram_setup",
        lambda: {
            "ok": True,
            "config_dir": "/tmp/.armorer",
            "env_path": ".env",
            "vault_path": "/tmp/.armorer/vault.json",
            "non_secret_settings": [],
            "secret_settings": [],
            "guard_settings": {},
            "sections": {"telegram": {"gateway_enabled": True, "bot_token_configured": True}},
        },
    )
    resp = client.post(
        "/api/settings/telegram/sync",
        headers={"X-ARMORER-UI-TOKEN": "secret-token"},
    )
    assert resp.status_code == 200
    assert resp.json()["sections"]["telegram"]["bot_token_configured"] is True


def test_openclaw_setup_get_requires_token(monkeypatch):
    monkeypatch.setenv("ARMORER_UI_API_TOKEN", "secret-token")
    resp = client.get("/api/openclaw/setup", params={"agent": "openclaw"})
    assert resp.status_code == 401


def test_openclaw_setup_get_accepts_valid_token(monkeypatch):
    monkeypatch.setenv("ARMORER_UI_API_TOKEN", "secret-token")
    monkeypatch.setattr(
        "armorer.web.api.openclaw_setup_summary",
        lambda agent: {
            "ok": True,
            "agent": agent,
            "setup": {"requires_setup": True},
            "context": {"current_config": {}, "options": {"providers": ["gemini"], "provider_default_models": {}, "skills": []}},
            "armorer_telegram_identity": {"available": True, "alert_chat_id": "123", "admin_chat_ids": ["123"], "admin_user_ids": ["123"]},
            "pending_pairings": [],
        },
    )
    resp = client.get(
        "/api/openclaw/setup",
        headers={"X-ARMORER-UI-TOKEN": "secret-token"},
        params={"agent": "openclaw"},
    )
    assert resp.status_code == 200
    assert resp.json()["setup"]["requires_setup"] is True


def test_openclaw_setup_post_accepts_valid_token(monkeypatch):
    monkeypatch.setenv("ARMORER_UI_API_TOKEN", "secret-token")
    monkeypatch.setattr(
        "armorer.web.api.apply_openclaw_setup",
        lambda agent, payload: {
            "ok": True,
            "message": f"Applied setup for {agent}",
            "setup": {"requires_setup": False},
        },
    )
    resp = client.post(
        "/api/openclaw/setup?agent=openclaw",
        headers={"X-ARMORER-UI-TOKEN": "secret-token"},
        json={
            "provider": "gemini",
            "model": "google/gemini-3.1-flash-lite-preview",
            "telegramEnabled": True,
            "reuseArmorerTelegramIdentity": True,
            "enabledSkills": ["blogwatcher"],
            "webSearchProvider": "disabled",
        },
    )
    assert resp.status_code == 200
    assert resp.json()["setup"]["requires_setup"] is False


def test_core_service_running_detects_docker_container(monkeypatch):
    monkeypatch.setattr("armorer.web.services.list_running_host_core_pids", lambda: [])
    monkeypatch.setattr(
        "armorer.web.services.subprocess.run",
        lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout="armorer-core\n"),
    )
    from armorer.web.services import core_service_running

    assert core_service_running() is True


def test_update_settings_telegram_autoconfigures_from_recent_updates(monkeypatch):
    from armorer.web import services

    class DummyConfigManager:
        CONFIG_DIR = "/tmp/.armorer"

        def __init__(self):
            self.values = {}

        def get_key(self, key):
            return self.values.get(key, "")

        def set_key(self, key, value):
            self.values[key] = value

    class DummyGuard:
        def __init__(self, _config_dir):
            self.saved = None

        def get_guard_settings(self):
            return {}

        def save_guard_settings(self, settings):
            self.saved = settings

    cfg = DummyConfigManager()
    guard = DummyGuard("/tmp/.armorer")

    monkeypatch.setattr(services, "ConfigManager", lambda: cfg)
    monkeypatch.setattr(services, "ConversationGuard", lambda _config_dir: guard)
    monkeypatch.setattr(services, "_discover_targets_from_updates", lambda _gateway: [{"chat_id": "12345", "chat_type": "private", "user_id": "67890"}])
    monkeypatch.setattr(services, "_recommended_ids_from_targets", lambda _targets: (["12345", "67890"], "12345"))
    monkeypatch.setattr(services, "TelegramGateway", lambda bot_token: SimpleNamespace(bot_token=bot_token))
    monkeypatch.setattr(services, "_validate_telegram_bot_token", lambda _token: (True, "Connected to Telegram bot @demo_bot.", {"username": "demo_bot"}))
    monkeypatch.setattr(services, "settings_summary", lambda: {"ok": True})

    payload = {
        "telegram": {
            "gateway_enabled": True,
            "bot_token": "123456:ABC",
        }
    }
    response = services.update_settings(payload)

    assert response["ok"] is True
    assert "Restart the Telegram gateway" in response["message"]
    assert cfg.values["TELEGRAM_BOT_TOKEN"] == "123456:ABC"
    assert cfg.values["ARMORER_TELEGRAM_ADMIN_CHAT_IDS"] == "12345,67890"
    assert cfg.values["ARMORER_TELEGRAM_ADMIN_USER_IDS"] == "12345,67890"
    assert cfg.values["TELEGRAM_ALERT_CHAT_ID"] == "12345"
    assert guard.saved["telegram_alert_chat_id"] == "12345"
    assert guard.saved["telegram_allow_unconfigured_admins"] is False


def test_update_settings_telegram_restart_on_confirm(monkeypatch):
    from armorer.web import services

    class DummyConfigManager:
        CONFIG_DIR = "/tmp/.armorer"

        def __init__(self):
            self.values = {
                "ARMORER_GATEWAY_TELEGRAM_ENABLED": "true",
                "TELEGRAM_BOT_TOKEN": "old-token",
            }

        def get_key(self, key):
            return self.values.get(key, "")

        def set_key(self, key, value):
            self.values[key] = value

    class DummyGuard:
        def __init__(self, _config_dir):
            self.saved = None

        def get_guard_settings(self):
            return {}

        def save_guard_settings(self, settings):
            self.saved = settings

    cfg = DummyConfigManager()
    guard = DummyGuard("/tmp/.armorer")
    summary_calls = iter(
        [
            {"ok": True, "sections": {"telegram": {"gateway_enabled": True, "bot_token_configured": True}}},
            {"ok": True, "sections": {"telegram": {"gateway_enabled": True, "bot_token_configured": True}}},
        ]
    )

    monkeypatch.setattr(services, "ConfigManager", lambda: cfg)
    monkeypatch.setattr(services, "ConversationGuard", lambda _config_dir: guard)
    monkeypatch.setattr(services, "_validate_telegram_bot_token", lambda _token: (True, "Connected to Telegram bot @demo_bot.", {"username": "demo_bot"}))
    monkeypatch.setattr(services, "_autoconfigure_telegram_from_recent_updates", lambda **_kwargs: True)
    monkeypatch.setattr(services, "restart_telegram_gateway_process", lambda: (True, "Telegram gateway restarted."))
    monkeypatch.setattr(services, "settings_summary", lambda: next(summary_calls))

    response = services.update_settings(
        {
            "restartTelegramGateway": True,
            "telegram": {
                "gateway_enabled": True,
                "bot_token": "new-token",
            },
        }
    )

    assert response["ok"] is True
    assert response["message"] == "Connected to Telegram bot @demo_bot. Telegram gateway restarted."
    assert cfg.values["TELEGRAM_BOT_TOKEN"] == "new-token"


def test_update_settings_rejects_invalid_telegram_token(monkeypatch):
    from armorer.web import services

    class DummyConfigManager:
        CONFIG_DIR = "/tmp/.armorer"

        def __init__(self):
            self.values = {}

        def get_key(self, key):
            return self.values.get(key, "")

        def set_key(self, key, value):
            self.values[key] = value

    class DummyGuard:
        def __init__(self, _config_dir):
            self.saved = None

        def get_guard_settings(self):
            return {}

        def save_guard_settings(self, settings):
            self.saved = settings

    cfg = DummyConfigManager()
    monkeypatch.setattr(services, "ConfigManager", lambda: cfg)
    monkeypatch.setattr(services, "ConversationGuard", lambda _config_dir: DummyGuard("/tmp/.armorer"))
    monkeypatch.setattr(services, "_validate_telegram_bot_token", lambda _token: (False, "Invalid Telegram bot token.", {}))

    response = services.update_settings(
        {
            "telegram": {
                "gateway_enabled": True,
                "bot_token": "bad-token",
            }
        }
    )

    assert response["ok"] is False
    assert response["message"] == "Invalid Telegram bot token."


def test_get_job_not_found(monkeypatch):
    monkeypatch.setattr(
        "armorer.web.api.orchestrator.get_job_status",
        lambda _job_id: {"ok": False, "message": "missing"},
    )
    resp = client.get("/api/jobs/abc")
    assert resp.status_code == 404


def test_action_requires_token(monkeypatch):
    monkeypatch.setenv("ARMORER_UI_API_TOKEN", "secret-token")
    resp = client.post("/api/actions/install", json={"agent": "openclaw"})
    assert resp.status_code == 401


def test_action_accepts_valid_token(monkeypatch):
    monkeypatch.setenv("ARMORER_UI_API_TOKEN", "secret-token")
    monkeypatch.setattr(
        "armorer.web.api.orchestrator.start_install_agent_job",
        lambda **_kwargs: {"ok": True, "job_id": "job-1", "status": "queued"},
    )
    resp = client.post(
        "/api/actions/install",
        headers={"X-ARMORER-UI-TOKEN": "secret-token"},
        json={"agent": "openclaw", "skipScan": True},
    )
    assert resp.status_code == 200
    assert resp.json()["job_id"] == "job-1"


def test_chat_requires_token(monkeypatch):
    monkeypatch.setenv("ARMORER_UI_API_TOKEN", "secret-token")
    resp = client.post("/api/chat", json={"prompt": "hello"})
    assert resp.status_code == 401


def test_chat_accepts_valid_token(monkeypatch):
    monkeypatch.setenv("ARMORER_UI_API_TOKEN", "secret-token")
    monkeypatch.setattr("armorer.web.api.ensure_armorer_core", lambda: None)

    class DummyRelay:
        def __init__(self, *args, **kwargs):
            pass

        def submit_task(self, prompt, source, metadata=None):
            assert prompt == "hello"
            assert source == "cli"
            assert metadata
            return "task-1"

        def wait_for_response(self, task_id, timeout=300, poll_interval=0.5, include_ui_hints=False):
            assert task_id == "task-1"
            return {
                "raw": {
                    "response": {
                        "message": "Hi from Armorer",
                        "ui_action": {"type": "confirm", "message": "Proceed?"},
                    }
                }
            }

    monkeypatch.setattr("armorer.web.api.InboxOutboxRelay", DummyRelay)
    resp = client.post(
        "/api/chat",
        headers={"X-ARMORER-UI-TOKEN": "secret-token"},
        json={"prompt": "hello", "sessionId": "browser-1"},
    )
    assert resp.status_code == 200
    payload = resp.json()
    assert payload["ok"] is True
    assert payload["message"] == "Hi from Armorer"
    assert payload["ui_action"]["type"] == "confirm"


def test_openclaw_chat_history_requires_token(monkeypatch):
    monkeypatch.setenv("ARMORER_UI_API_TOKEN", "secret-token")
    resp = client.get("/api/openclaw/chat/history", params={"sessionId": "chat-1"})
    assert resp.status_code == 401


def test_openclaw_chat_history_accepts_valid_token(monkeypatch):
    monkeypatch.setenv("ARMORER_UI_API_TOKEN", "secret-token")
    monkeypatch.setattr(
        "armorer.web.api.openclaw_chat_history",
        lambda session_id, limit=60: {
            "ok": True,
            "session_id": session_id,
            "messages": [{"role": "assistant", "text": "hello"}],
        },
    )
    resp = client.get(
        "/api/openclaw/chat/history",
        headers={"X-ARMORER-UI-TOKEN": "secret-token"},
        params={"sessionId": "chat-1", "limit": 5},
    )
    assert resp.status_code == 200
    assert resp.json()["messages"][0]["text"] == "hello"


def test_openclaw_chat_accepts_valid_token(monkeypatch):
    monkeypatch.setenv("ARMORER_UI_API_TOKEN", "secret-token")
    monkeypatch.setattr(
        "armorer.web.api.run_openclaw_chat_turn",
        lambda prompt, session_id: {
            "ok": True,
            "session_id": session_id,
            "message": "OPENCLAW_OK",
            "history": [
                {"role": "user", "text": prompt},
                {"role": "assistant", "text": "OPENCLAW_OK"},
            ],
        },
    )
    resp = client.post(
        "/api/openclaw/chat",
        headers={"X-ARMORER-UI-TOKEN": "secret-token"},
        json={"prompt": "hi", "sessionId": "chat-1"},
    )
    assert resp.status_code == 200
    payload = resp.json()
    assert payload["message"] == "OPENCLAW_OK"
    assert payload["history"][-1]["text"] == "OPENCLAW_OK"
