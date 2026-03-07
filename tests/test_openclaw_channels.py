import json
from unittest.mock import MagicMock, patch

from armorer.apps.openclaw.channels import bind_openclaw_channels, verify_openclaw_channels


@patch("armorer.apps.openclaw.channels.subprocess.run")
def test_bind_openclaw_channels_telegram(mock_run, tmp_path):
    mock_run.return_value = MagicMock(returncode=0, stdout="", stderr="")

    result = bind_openclaw_channels(
        tmp_path,
        ["telegram"],
        {"TELEGRAM_BOT_TOKEN": "123:abc"},
    )

    assert result["bound_channels"] == ["telegram"]
    assert result["warnings"] == []
    args, kwargs = mock_run.call_args
    assert args[0][-5:] == ["channels", "add", "--channel", "telegram", "--token", "123:abc"][-5:]
    assert kwargs["cwd"] == tmp_path


@patch("armorer.apps.openclaw.channels.subprocess.run")
def test_verify_openclaw_channels_reports_probe_state(mock_run, tmp_path):
    mock_run.return_value = MagicMock(
        returncode=0,
        stdout=json.dumps(
            {
                "channelAccounts": {
                    "telegram": [
                        {
                            "configured": True,
                            "connected": True,
                            "running": True,
                            "probe": {"ok": True},
                        }
                    ]
                }
            }
        ),
        stderr="",
    )

    result = verify_openclaw_channels(tmp_path, ["telegram"])

    assert result["ok"] is True
    assert result["statuses"]["telegram"]["configured"] is True
    assert result["statuses"]["telegram"]["verified"] is True
    assert result["warnings"] == []
