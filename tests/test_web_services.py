import json
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from armorer.web.services import (
    _openclaw_setup_state_from_context,
    _openclaw_tailscale_state,
    _openclaw_dashboard_state,
    _structured_settings_payload,
    installed_agents_summary,
    openclaw_setup_summary,
    _sync_openclaw_control_ui_origin,
    urls_summary,
)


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


def test_openclaw_dashboard_state_uses_tailscale_https_for_remote_mode(monkeypatch):
    app = SimpleNamespace(
        alias="openclaw",
        install_path="/tmp/openclaw",
        dashboard_url="http://127.0.0.1:18789/#token=abc123",
        app_config_state={},
    )
    monkeypatch.setattr(
        "armorer.web.services.load_openclaw_instance_config",
        lambda install_dir, state: SimpleNamespace(
            access_mode="remote_tailscale",
            remote_host="raspberrypi.tailnet.ts.net",
            remote_magicdns_name="raspberrypi.tailnet.ts.net",
        ),
    )
    monkeypatch.setattr(
        "armorer.web.services._openclaw_dashboard_url",
        lambda install_path: "http://127.0.0.1:18789/#token=abc123",
    )
    monkeypatch.setattr(
        "armorer.web.services._openclaw_tailscale_state",
        lambda current: {
            "configured": True,
            "local_available": True,
            "local_logged_in": True,
            "remote_available": True,
            "remote_logged_in": True,
            "remote_magicdns_name": "raspberrypi.tailnet.ts.net",
            "tailnet_name": "tailnet.ts.net",
            "reachable": True,
            "serve_enabled": True,
            "serve_configured": True,
            "serve_enable_url": "",
            "last_check_error": "",
        },
    )

    state = _openclaw_dashboard_state(app)

    assert state["access_mode"] == "remote_tailscale"
    assert state["dashboard_ready"] is True
    assert state["dashboard_url"] == "https://raspberrypi.tailnet.ts.net/native/openclaw/openclaw/#token=abc123"


def test_openclaw_dashboard_state_recovers_remote_mode_from_config_when_state_is_stale(monkeypatch):
    app = SimpleNamespace(
        alias="openclaw",
        install_path="/tmp/openclaw",
        dashboard_url="http://127.0.0.1:18789/#token=abc123",
        app_config_state={"access_mode": "local"},
    )
    monkeypatch.setattr(
        "armorer.web.services.load_openclaw_instance_config",
        lambda install_dir, state: SimpleNamespace(
            access_mode="remote_tailscale",
            remote_host="raspberrypi.tailnet.ts.net",
            remote_magicdns_name="raspberrypi.tailnet.ts.net",
        ),
    )
    monkeypatch.setattr(
        "armorer.web.services._openclaw_dashboard_url",
        lambda install_path: "http://127.0.0.1:18789/#token=abc123",
    )
    monkeypatch.setattr(
        "armorer.web.services._openclaw_tailscale_state",
        lambda current: {
            "configured": True,
            "local_available": True,
            "local_logged_in": True,
            "remote_available": True,
            "remote_logged_in": True,
            "remote_magicdns_name": "raspberrypi.tailnet.ts.net",
            "tailnet_name": "tailnet.ts.net",
            "reachable": True,
            "serve_enabled": True,
            "serve_configured": True,
            "serve_enable_url": "",
            "last_check_error": "",
        },
    )

    state = _openclaw_dashboard_state(app)

    assert state["access_mode"] == "remote_tailscale"
    assert state["dashboard_ready"] is True
    assert state["dashboard_url"] == "https://raspberrypi.tailnet.ts.net/native/openclaw/openclaw/#token=abc123"


def test_openclaw_tailscale_state_reuses_local_status_for_same_machine_remote_host(monkeypatch):
    status_calls: list[str | None] = []
    serve_calls: list[str | None] = []

    def fake_status(host: str | None = None):
        status_calls.append(host)
        return {
            "available": True,
            "logged_in": True,
            "magicdns_name": "raspberrypi.tailnet.ts.net",
            "tailnet_name": "tailnet.ts.net",
            "reachable": True,
            "last_check_error": "",
        }

    def fake_serve(host: str | None = None):
        serve_calls.append(host)
        return {
            "available": True,
            "enabled": True,
            "configured": True,
            "enable_url": "",
            "last_check_error": "",
        }

    monkeypatch.setattr("armorer.web.services.tailscale_status_summary", fake_status)
    monkeypatch.setattr("armorer.web.services.tailscale_serve_status_summary", fake_serve)

    state = _openclaw_tailscale_state(
        SimpleNamespace(
            access_mode="remote_tailscale",
            remote_host="raspberrypi.tailnet.ts.net",
            remote_magicdns_name="",
        )
    )

    assert state["configured"] is True
    assert state["remote_magicdns_name"] == "raspberrypi.tailnet.ts.net"
    assert status_calls == [None]
    assert serve_calls == [None]


def test_openclaw_setup_state_accepts_oauth_provider_auth_without_env_key():
    setup = _openclaw_setup_state_from_context(
        {
            "current_config": {
                "primary_provider": "openai-codex",
                "default_model": "gpt-5.4",
                "enabled_channels": ["telegram"],
                "enabled_skills": [],
                "access_mode": "remote_tailscale",
            },
            "state_summary": {
                "provider_credential_present": False,
                "channel_state": {
                    "telegram": {"missing_keys": []},
                },
            },
            "options": {
                "provider_auth_statuses": {
                    "openai-codex": {"ready": True},
                },
            },
            "tailscale": {"configured": True},
        }
    )

    assert setup["provider_credential_present"] is False
    assert setup["provider_auth_ready"] is True
    assert setup["provider_ready"] is True
    assert setup["telegram_ready"] is True
    assert setup["requires_setup"] is False


def test_openclaw_setup_state_still_requires_setup_when_provider_auth_is_missing():
    setup = _openclaw_setup_state_from_context(
        {
            "current_config": {
                "primary_provider": "openai-codex",
                "default_model": "gpt-5.4",
                "enabled_channels": ["telegram"],
                "enabled_skills": [],
            },
            "state_summary": {
                "provider_credential_present": False,
                "channel_state": {
                    "telegram": {"missing_keys": []},
                },
            },
            "options": {
                "provider_auth_statuses": {
                    "openai-codex": {"ready": False},
                },
            },
        }
    )

    assert setup["provider_auth_ready"] is False
    assert setup["provider_ready"] is False
    assert setup["requires_setup"] is True


def test_openclaw_setup_state_allows_provider_ready_without_channels():
    setup = _openclaw_setup_state_from_context(
        {
            "current_config": {
                "primary_provider": "gemini",
                "default_model": "gemini-3.1-flash-lite-preview",
                "enabled_channels": [],
                "enabled_skills": [],
            },
            "state_summary": {
                "provider_credential_present": True,
                "channel_state": {},
            },
            "options": {"provider_auth_statuses": {}},
        }
    )

    assert setup["provider_ready"] is True
    assert setup["telegram_ready"] is True
    assert setup["requires_setup"] is False


@patch("armorer.web.services._telegram_bot_identity")
@patch("armorer.web.services.discover_openclaw_pairing_requests")
@patch("armorer.web.services.ConfigManager")
@patch("armorer.web.services.resolve_openclaw_registered_install_path")
@patch("armorer.web.services.AppRegistry")
@patch("armorer.web.services.get_openclaw_setup_context")
def test_openclaw_setup_summary_skips_pairing_lookup_when_telegram_disabled(
    mock_get_context,
    mock_registry_cls,
    mock_resolve_install,
    mock_cfg_cls,
    mock_discover_pairings,
    mock_telegram_identity,
):
    mock_get_context.return_value = {
        "ok": True,
        "current_config": {
            "primary_provider": "openai",
            "default_model": "gpt-4o",
            "enabled_channels": [],
            "enabled_skills": [],
        },
        "state_summary": {
            "provider_credential_present": False,
            "channel_state": {"telegram": {"missing_keys": []}},
        },
        "options": {"provider_auth_statuses": {}},
        "tailscale": {},
    }
    registry = MagicMock()
    registry.get_app.return_value = SimpleNamespace(
        agent_id="openclaw",
        name="openclaw",
        install_path="/tmp/openclaw",
        app_config_state={},
    )
    mock_registry_cls.return_value = registry
    mock_resolve_install.return_value = "/tmp/openclaw"
    mock_cfg_cls.return_value = MagicMock()
    mock_telegram_identity.return_value = {}

    result = openclaw_setup_summary("openclaw")

    assert result["ok"] is True
    mock_discover_pairings.assert_not_called()


@patch("armorer.web.services.load_openclaw_instance_config")
@patch("armorer.web.services.resolve_openclaw_registered_install_path")
@patch("armorer.web.services.AppRegistry")
def test_structured_settings_payload_shows_tailscale_only_for_remote_openclaw(
    mock_registry_cls,
    mock_resolve_install,
    mock_load_config,
):
    cm = MagicMock()
    cm.get_key.return_value = ""
    cm.get_armorer_telegram_bot_token.return_value = ""
    app = SimpleNamespace(agent_id="openclaw", name="openclaw", install_path="/tmp/openclaw", app_config_state={})
    registry = MagicMock()
    registry.list_apps.return_value = [app]
    mock_registry_cls.return_value = registry
    mock_resolve_install.return_value = "/tmp/openclaw"
    mock_load_config.return_value = SimpleNamespace(
        access_mode="remote_tailscale",
        remote_host="raspberrypi.tailnet.ts.net",
        remote_magicdns_name="raspberrypi.tailnet.ts.net",
    )

    with patch(
        "armorer.web.services._openclaw_tailscale_state",
        return_value={
            "configured": True,
            "local_available": True,
            "local_logged_in": True,
            "remote_available": True,
            "remote_logged_in": True,
            "remote_magicdns_name": "raspberrypi.tailnet.ts.net",
            "tailnet_name": "tailnet.ts.net",
            "reachable": True,
            "serve_enabled": True,
            "serve_configured": True,
            "serve_enable_url": "",
            "last_check_error": "",
        },
    ):
        sections = _structured_settings_payload(cm, [], [], {})

    assert sections["tailscale"]["visible"] is True
    assert sections["tailscale"]["remote_magicdns_name"] == "raspberrypi.tailnet.ts.net"
    assert sections["tailscale"]["serve_enabled"] is True


def test_urls_summary_includes_armorer_and_openclaw(monkeypatch):
    monkeypatch.setattr(
        "armorer.web.services.installed_agents_summary",
        lambda: {
            "ok": True,
            "agents": [
                {
                    "alias": "openclaw",
                    "agent_id": "openclaw",
                    "dashboard_url": "https://raspberrypi.tailnet.ts.net/native/openclaw/openclaw/#token=abc123",
                    "dashboard_ready": True,
                    "access_mode": "remote_tailscale",
                    "setup": {"requires_setup": False},
                    "tailscale": {"serve_enable_url": ""},
                }
            ],
        },
    )
    monkeypatch.setattr(
        "armorer.web.services._armorer_base_urls",
        lambda: {
            "local_url": "http://127.0.0.1:3000",
            "secure_url": "https://raspberrypi.tailnet.ts.net",
        },
    )

    payload = urls_summary()

    assert payload["ok"] is True
    assert payload["items"][0]["url"] == "https://raspberrypi.tailnet.ts.net"
    assert any(item["label"] == "openclaw dashboard" for item in payload["items"])


def test_installed_agents_summary_uses_lightweight_openclaw_setup_snapshot(monkeypatch):
    app = SimpleNamespace(
        name="openclaw",
        agent_id="openclaw",
        install_path="/tmp/openclaw",
        description="",
        run_commands=[],
        channels_enabled=["telegram"],
        skills_enabled=["healthcheck"],
    )
    registry = MagicMock()
    registry.list_apps.return_value = [app]
    monkeypatch.setattr("armorer.web.services.AppRegistry", lambda: registry)
    monkeypatch.setattr("armorer.web.services.list_agents_structured", lambda: {"agents": []})
    monkeypatch.setattr(
        "armorer.web.services._dashboard_state_for_app",
        lambda _app: {"dashboard_ready": True, "dashboard_url": "https://example.test"},
    )
    monkeypatch.setattr(
        "armorer.web.services._openclaw_setup_snapshot",
        lambda agent: {
            "requires_setup": False,
            "provider": "openai-codex",
            "provider_ready": True,
            "access_mode": "remote_tailscale",
        },
    )

    payload = installed_agents_summary()

    assert payload["ok"] is True
    assert payload["agents"][0]["setup"]["requires_setup"] is False
    assert payload["agents"][0]["setup"]["provider"] == "openai-codex"
