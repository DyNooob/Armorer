from pathlib import Path

from typer.testing import CliRunner

from armorer import db as armorer_db
from armorer.main import app


runner = CliRunner()


def test_monitor_cli_renders_runtime_events(tmp_path: Path, monkeypatch):
    config_dir = tmp_path / ".armorer"
    monkeypatch.setenv("ARMORER_CONFIG_DIR", str(config_dir))
    armorer_db.insert_runtime_event(
        config_dir,
        {
            "ts": 1710000000.0,
            "agent_alias": "openclaw",
            "agent_id": "openclaw",
            "event_type": "ebpf",
            "subtype": "connect",
            "severity": "warn",
            "dst_host": "api.openai.com",
            "dst_port": 443,
            "verdict": "observed",
            "raw": {"proto": "tcp"},
        },
    )

    result = runner.invoke(app, ["monitor", "--agent", "openclaw"], catch_exceptions=False)

    assert result.exit_code == 0
    assert "Runtime Events" in result.stdout
    assert "openclaw" in result.stdout
    assert "api.openai.com" in result.stdout
