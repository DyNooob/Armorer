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

