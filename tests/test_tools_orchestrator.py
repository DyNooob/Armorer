from unittest.mock import MagicMock

from armorer.registry import AppMetadata
from armorer.tools import orchestrator


def test_collect_agent_statuses_ignores_openclaw_cli_exit_nonzero(monkeypatch):
    apps = [
        AppMetadata(
            name="openclaw",
            agent_id="openclaw",
            install_path="/tmp/openclaw",
        )
    ]

    monkeypatch.setattr(
        orchestrator.subprocess,
        "run",
        lambda *args, **kwargs: MagicMock(
            returncode=0,
            stdout=(
                "openclaw-openclaw-gateway-1\tUp 34 hours (healthy)\n"
                "openclaw-openclaw-cli-1\tExited (1) 35 hours ago\n"
            ),
            stderr="",
        ),
    )

    status = orchestrator._collect_agent_statuses(apps)["openclaw"]

    assert status["state"] == "running"
    assert status["health"] == "healthy"
    assert status["summary"] == "Running (1 container)"
    assert status["container_statuses"] == ["Up 34 hours (healthy)"]


def test_collect_agent_statuses_keeps_non_openclaw_cli_exit_nonzero(monkeypatch):
    apps = [
        AppMetadata(
            name="example",
            agent_id="example",
            install_path="/tmp/example",
        )
    ]

    monkeypatch.setattr(
        orchestrator.subprocess,
        "run",
        lambda *args, **kwargs: MagicMock(
            returncode=0,
            stdout=(
                "example-app-1\tUp 2 hours (healthy)\n"
                "example-cli-1\tExited (1) 5 minutes ago\n"
            ),
            stderr="",
        ),
    )

    status = orchestrator._collect_agent_statuses(apps)["example"]

    assert status["state"] == "partial"
    assert status["health"] == "degraded"
    assert status["summary"] == "Partial (1/2 up)"
