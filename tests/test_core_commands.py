from typer.testing import CliRunner

from armorer.cli.core_commands import get_core_app


runner = CliRunner()


def test_core_status_reports_host_mode_core(monkeypatch):
    app = get_core_app()
    monkeypatch.setattr(
        "armorer.cli.core_commands.cli_lifecycle.inspect_armorer_core_runtime",
        lambda: {"exists": True, "running": True, "mode": "host", "status": "Host process (PID 11068)", "pid": 11068},
    )

    result = runner.invoke(app, ["status"])

    assert result.exit_code == 0
    assert "Active" in result.stdout
    assert "host mode" in result.stdout
    assert "11068" in result.stdout
