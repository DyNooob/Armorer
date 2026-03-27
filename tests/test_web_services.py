import json

from armorer.web.services import _sync_openclaw_control_ui_origin


def test_sync_openclaw_control_ui_origin_appends_new_origin(tmp_path):
    cfg_dir = tmp_path / ".openclaw"
    cfg_dir.mkdir(parents=True)
    cfg_path = cfg_dir / "openclaw.json"
    cfg_path.write_text(
        json.dumps(
            {
                "gateway": {
                    "controlUi": {
                        "allowedOrigins": ["http://127.0.0.1:18789"],
                    }
                }
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    changed = _sync_openclaw_control_ui_origin(tmp_path, "https://armorer.local:8443")

    assert changed is True
    data = json.loads(cfg_path.read_text(encoding="utf-8"))
    assert data["gateway"]["controlUi"]["allowedOrigins"] == [
        "http://127.0.0.1:18789",
        "https://armorer.local:8443",
    ]
