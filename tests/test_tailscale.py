from types import SimpleNamespace
from unittest.mock import patch

from armorer.tailscale import ensure_tailscale_serve, tailscale_serve_status_summary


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


@patch("armorer.tailscale.tailscale_status_summary")
@patch("armorer.tailscale.tailscale_serve_status_summary")
@patch("armorer.tailscale._run_command")
def test_ensure_tailscale_serve_treats_existing_matching_listener_as_success(
    mock_run_command,
    mock_serve_status,
    mock_status,
):
    mock_status.return_value = {
        "available": True,
        "logged_in": True,
        "magicdns_name": "raspberrypi.tailnet.ts.net",
        "tailnet_name": "tailnet.ts.net",
        "reachable": True,
        "last_check_error": "",
    }
    mock_run_command.return_value = SimpleNamespace(
        returncode=1,
        stdout="",
        stderr="sending serve config: updating config: listener already exists for port 443",
    )
    mock_serve_status.return_value = {
        "available": True,
        "enabled": True,
        "configured": True,
        "enable_url": "",
        "last_check_error": "",
        "raw": {
            "Background": {
                "https:443": {
                    "Proxy": "localhost:3000",
                }
            }
        },
    }

    result = ensure_tailscale_serve("localhost:3000")

    assert result["ok"] is True
    assert result["configured"] is True
    assert result["url"] == "https://raspberrypi.tailnet.ts.net"
