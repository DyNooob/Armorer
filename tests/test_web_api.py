from fastapi.testclient import TestClient

from armorer.web.api import app


client = TestClient(app)


def test_status_endpoint_shape(monkeypatch):
    monkeypatch.setattr(
        "armorer.web.api.status_summary",
        lambda: {"ok": True, "runtime_mode": "docker-enabled", "core_running": True},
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
        },
    )
    resp = client.get("/api/settings")
    assert resp.status_code == 200
    payload = resp.json()
    assert payload["ok"] is True
    assert payload["non_secret_settings"][0]["key"] == "MODEL_PROVIDER"
    assert payload["secret_settings"][0]["key"] == "OPENAI_API_KEY"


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
