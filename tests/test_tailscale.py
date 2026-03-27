from types import SimpleNamespace
from unittest.mock import patch

from armorer.tailscale import tailscale_serve_status_summary


@patch("armorer.tailscale.tailscale_cli_available", return_value=True)
@patch("armorer.tailscale._run_command")
def test_tailscale_serve_status_summary_detects_enable_link(mock_run_command, _mock_cli_available):
    mock_run_command.return_value = SimpleNamespace(
        returncode=1,
        stdout="",
        stderr="Serve is not enabled on your tailnet.\nTo enable, visit:\n\n https://login.tailscale.com/f/serve?node=node123\n",
    )

    summary = tailscale_serve_status_summary()

    assert summary["available"] is True
    assert summary["enabled"] is False
    assert summary["enable_url"] == "https://login.tailscale.com/f/serve?node=node123"
    assert summary["last_check_error"] == "Enable Tailscale Serve in your tailnet before using remote OpenClaw access."


@patch("armorer.tailscale.tailscale_cli_available", return_value=True)
@patch("armorer.tailscale._run_command")
def test_tailscale_serve_status_summary_marks_enabled_when_no_config(mock_run_command, _mock_cli_available):
    mock_run_command.return_value = SimpleNamespace(
        returncode=0,
        stdout="No serve config\n",
        stderr="",
    )

    summary = tailscale_serve_status_summary()

    assert summary["available"] is True
    assert summary["enabled"] is True
    assert summary["configured"] is False
    assert summary["enable_url"] == ""
