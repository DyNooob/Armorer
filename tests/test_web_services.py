import json
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from armorer import db as armorer_db
from armorer.security.conversation_guard import ConversationGuard
from armorer.web.services import (
    _openclaw_setup_state_from_context,
    _openclaw_tailscale_state,
    _openclaw_dashboard_state,
    _structured_settings_payload,
    build_openclaw_telegram_session_id,
    installed_agents_summary,
    prepare_openclaw_telegram_webhook_relay,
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


def test_prepare_openclaw_telegram_webhook_relay_rewrites_captured_credential(tmp_path, monkeypatch):
    install_dir = tmp_path / "openclaw"
    (install_dir / ".openclaw").mkdir(parents=True)
    (install_dir / ".openclaw" / "openclaw.json").write_text(
        json.dumps(
            {
                "armorer": {
                    "telegramProxy": {
                        "mode": "proxy-webhook",
                        "publicWebhookUrl": "https://armorer.example.com/api/openclaw/telegram/openclaw/webhook",
                        "internalWebhookUrl": "http://127.0.0.1:8787/telegram-webhook",
                        "webhookSecret": "proxy-secret",
                    }
                }
            }
        )
    )
    monkeypatch.setattr(
        "armorer.web.services._resolve_openclaw_install_dir",
        lambda agent: (True, "", install_dir),
    )
    monkeypatch.setattr(
        "armorer.web.services.AppRegistry",
        lambda: SimpleNamespace(
            get_app=lambda _agent: SimpleNamespace(
                app_config_state={
                    "telegram_channel_mode": "proxy-webhook",
                    "telegram_public_webhook_url": "https://armorer.example.com/api/openclaw/telegram/openclaw/webhook",
                    "telegram_internal_webhook_url": "http://127.0.0.1:8787/telegram-webhook",
                    "telegram_webhook_secret": "proxy-secret",
                }
            )
        ),
    )
    monkeypatch.setattr(
        "armorer.web.services.cli_common.armorer_config_dir",
        lambda: tmp_path / ".armorer",
    )
    notifications = []
    monkeypatch.setattr(
        "armorer.web.services.build_guard_notifier",
        lambda _cfg: (lambda chat_id, text, reply_markup=None: notifications.append((chat_id, text, reply_markup))),
    )
    guard = ConversationGuard(config_dir=tmp_path / ".armorer")
    guard.save_proactive_security_settings({"telegram_alert_chat_id": "999"})
    result = prepare_openclaw_telegram_webhook_relay(
        "openclaw",
        headers={"x-telegram-bot-api-secret-token": "proxy-secret"},
        payload={
            "message": {
                "message_id": 42,
                "chat": {"id": "123"},
                "from": {"id": "777"},
                "text": "my notion key is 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",
            }
        },
    )

    assert result["ok"] is True
    assert result["forward"] is True
    assert result["forward_payload"]["message"]["text"].startswith(
        "The requested credential has been securely stored for openclaw"
    )
    alerts = armorer_db.list_security_alerts(tmp_path / ".armorer", limit=10, sort="time")
    assert len(alerts) >= 1
    assert alerts[0]["agent"] == "openclaw"
    assert "Sensitive data" in alerts[0]["flags"]
    assert len(notifications) == 1
    assert notifications[0][0] == "999"


def test_prepare_openclaw_telegram_webhook_relay_blocks_invalid_secret(tmp_path, monkeypatch):
    install_dir = tmp_path / "openclaw"
    (install_dir / ".openclaw").mkdir(parents=True)
    (install_dir / ".openclaw" / "openclaw.json").write_text(
        json.dumps(
            {
                "armorer": {
                    "telegramProxy": {
                        "mode": "proxy-webhook",
                        "publicWebhookUrl": "https://armorer.example.com/api/openclaw/telegram/openclaw/webhook",
                        "internalWebhookUrl": "http://127.0.0.1:8787/telegram-webhook",
                        "webhookSecret": "proxy-secret",
                    }
                }
            }
        )
    )
    monkeypatch.setattr(
        "armorer.web.services._resolve_openclaw_install_dir",
        lambda agent: (True, "", install_dir),
    )
    monkeypatch.setattr(
        "armorer.web.services.AppRegistry",
        lambda: SimpleNamespace(
            get_app=lambda _agent: SimpleNamespace(
                app_config_state={
                    "telegram_channel_mode": "proxy-webhook",
                    "telegram_public_webhook_url": "https://armorer.example.com/api/openclaw/telegram/openclaw/webhook",
                    "telegram_internal_webhook_url": "http://127.0.0.1:8787/telegram-webhook",
                    "telegram_webhook_secret": "proxy-secret",
                }
            )
        ),
    )

    result = prepare_openclaw_telegram_webhook_relay(
        "openclaw",
        headers={"x-telegram-bot-api-secret-token": "wrong"},
        payload={"message": {"text": "hello"}},
    )

    assert result["ok"] is False
    assert result["status_code"] == 403


def test_build_openclaw_telegram_session_id_is_stable_for_dm_threads():
    payload = {
        "message": {
            "message_id": 42,
            "message_thread_id": 9,
            "chat": {"id": "123", "type": "private"},
            "from": {"id": "777"},
            "text": "hello",
        }
    }

    assert build_openclaw_telegram_session_id(payload) == "telegram:dm:123:topic:9"


def test_prepare_openclaw_telegram_webhook_relay_handles_plain_chat_via_pinned_session(tmp_path, monkeypatch):
    install_dir = tmp_path / "openclaw"
    (install_dir / ".openclaw").mkdir(parents=True)
    monkeypatch.setattr(
        "armorer.web.services._resolve_openclaw_install_dir",
        lambda agent: (True, "", install_dir),
    )
    monkeypatch.setattr(
        "armorer.web.services.AppRegistry",
        lambda: SimpleNamespace(
            get_app=lambda _agent: SimpleNamespace(
                app_config_state={
                    "telegram_channel_mode": "proxy-webhook",
                    "telegram_public_webhook_url": "https://armorer.example.com/api/openclaw/telegram/openclaw/webhook",
                    "telegram_internal_webhook_url": "http://127.0.0.1:8787/telegram-webhook",
                    "telegram_webhook_secret": "proxy-secret",
                }
            )
        ),
    )
    monkeypatch.setattr(
        "armorer.web.services.ConfigManager",
        lambda *args, **kwargs: SimpleNamespace(get_scoped_secret=lambda *a, **k: "bot-token"),
    )
    monkeypatch.setattr(
        "armorer.web.services.cli_common.armorer_config_dir",
        lambda: tmp_path / ".armorer",
    )
    monkeypatch.setattr(
        "armorer.web.services.intercept_gateway_credential_submission",
        lambda **kwargs: SimpleNamespace(
            handled=False,
            should_submit=True,
            prompt_for_core=kwargs["prompt"],
            user_notice="",
            app_scope="openclaw",
            key_name="",
            credential_type="",
            confidence=0.0,
        ),
    )
    calls: list[tuple[str, str]] = []
    monkeypatch.setattr(
        "armorer.web.services.run_openclaw_chat_turn",
        lambda prompt, session_id: calls.append((prompt, session_id)) or {"ok": True, "message": "hi back"},
    )
    sent: list[dict[str, str | None]] = []

    class _FakeGateway:
        def __init__(self, bot_token: str):
            assert bot_token == "bot-token"

        def send_message(self, channel_id, text, reply_to=None, message_thread_id=None, **kwargs):
            sent.append(
                {
                    "channel_id": channel_id,
                    "text": text,
                    "reply_to": reply_to,
                    "message_thread_id": message_thread_id,
                }
            )
            return {"ok": True}

        def close(self):
            return None

    monkeypatch.setattr("armorer.web.services.TelegramGateway", _FakeGateway)

    result = prepare_openclaw_telegram_webhook_relay(
        "openclaw",
        headers={"x-telegram-bot-api-secret-token": "proxy-secret"},
        payload={
            "message": {
                "message_id": 42,
                "chat": {"id": "123", "type": "private"},
                "from": {"id": "777"},
                "text": "hello there",
            }
        },
    )

    assert result["ok"] is True
    assert result["forward"] is False
    assert result["response_body"]["session_id"] == "telegram:dm:123"
    assert calls == [("hello there", "telegram:dm:123")]
    assert sent == [{"channel_id": "123", "text": "hi back", "reply_to": "42", "message_thread_id": None}]


def test_prepare_openclaw_telegram_webhook_relay_preserves_slash_commands_for_openclaw(tmp_path, monkeypatch):
    install_dir = tmp_path / "openclaw"
    (install_dir / ".openclaw").mkdir(parents=True)
    monkeypatch.setattr(
        "armorer.web.services._resolve_openclaw_install_dir",
        lambda agent: (True, "", install_dir),
    )
    monkeypatch.setattr(
        "armorer.web.services.AppRegistry",
        lambda: SimpleNamespace(
            get_app=lambda _agent: SimpleNamespace(
                app_config_state={
                    "telegram_channel_mode": "proxy-webhook",
                    "telegram_public_webhook_url": "https://armorer.example.com/api/openclaw/telegram/openclaw/webhook",
                    "telegram_internal_webhook_url": "http://127.0.0.1:8787/telegram-webhook",
                    "telegram_webhook_secret": "proxy-secret",
                }
            )
        ),
    )
    monkeypatch.setattr(
        "armorer.web.services.intercept_gateway_credential_submission",
        lambda **kwargs: SimpleNamespace(
            handled=False,
            should_submit=True,
            prompt_for_core=kwargs["prompt"],
            user_notice="",
            app_scope="openclaw",
            key_name="",
            credential_type="",
            confidence=0.0,
        ),
    )

    result = prepare_openclaw_telegram_webhook_relay(
        "openclaw",
        headers={"x-telegram-bot-api-secret-token": "proxy-secret"},
        payload={
            "message": {
                "message_id": 42,
                "chat": {"id": "123", "type": "private"},
                "from": {"id": "777"},
                "text": "/pair pending",
                "entities": [{"type": "bot_command", "offset": 0, "length": 5}],
            }
        },
    )

    assert result["ok"] is True
    assert result["forward"] is True
    assert result["forward_payload"]["message"]["text"] == "/pair pending"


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
