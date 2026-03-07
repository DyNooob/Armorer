import json
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from typer.testing import CliRunner

from armorer.apps.openclaw import OpenClawInstanceConfig, apply_openclaw_instance_config
from armorer.tools.app_setup import apply_openclaw_config, get_openclaw_setup_context, validate_openclaw_selection
from armorer.main import app


runner = CliRunner()


@patch("armorer.apps.openclaw.config_adapter.ensure_openclaw_instance_ports")
def test_apply_openclaw_instance_config_writes_env_and_json(mock_ports, tmp_path):
    (tmp_path / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    cfg = OpenClawInstanceConfig(
        access_mode="reverse_proxy",
        primary_provider="openai",
        default_model="gpt-4o",
        enabled_channels=["telegram"],
        enabled_skills=["filesystem"],
        trusted_proxies=["10.0.0.2"],
        skill_settings={"filesystem": {"enabled": True, "env": {"ROOT_DIR": "/tmp"}}},
        web_search_provider="brave",
    )

    result = apply_openclaw_instance_config(
        tmp_path,
        cfg,
        secrets_map={
            "OPENAI_API_KEY": "sk-test",
            "TELEGRAM_BOT_TOKEN": "tg-token",
            "BRAVE_API_KEY": "brave-key",
        },
    )

    env_text = (tmp_path / ".env").read_text()
    data = json.loads((tmp_path / ".openclaw" / "openclaw.json").read_text())

    assert "OPENAI_API_KEY=sk-test" in env_text
    assert "TELEGRAM_BOT_TOKEN=tg-token" in env_text
    assert "OPENCLAW_GATEWAY_TOKEN=" in env_text
    assert "OPENCLAW_GATEWAY_BIND=lan" in env_text
    assert "MODEL_PROVIDER=openai" in env_text
    assert "Armorer_MODEL=gpt-4o" in env_text
    assert data["gateway"]["controlUi"]["allowedOrigins"]
    assert data["gateway"]["trustedProxies"] == ["10.0.0.2"]
    assert data["agents"]["defaults"]["model"]["primary"] == "openai/gpt-4o"
    assert data["tools"]["web"]["search"]["enabled"] is True
    assert data["tools"]["web"]["search"]["provider"] == "brave"
    assert data["tools"]["web"]["search"]["apiKey"] == "brave-key"
    assert data["skills"]["entries"]["filesystem"]["enabled"] is True
    assert data["skills"]["entries"]["filesystem"]["env"]["ROOT_DIR"] == "/tmp"
    assert "armorer" not in data
    assert result["channels_enabled"] == ["telegram"]


@patch("armorer.apps.openclaw.config_adapter.ensure_openclaw_instance_ports")
def test_apply_openclaw_instance_config_writes_ollama_runtime_config(mock_ports, tmp_path):
    (tmp_path / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    cfg = OpenClawInstanceConfig(
        access_mode="local",
        primary_provider="ollama",
        default_model="armorer-qwen3.5-9b",
        enabled_channels=[],
        enabled_skills=[],
        trusted_proxies=[],
        skill_settings={},
        web_search_provider="disabled",
    )

    apply_openclaw_instance_config(
        tmp_path,
        cfg,
        secrets_map={
            "OLLAMA_BASE_URL": "http://localhost:11434/v1/",
        },
    )

    env_text = (tmp_path / ".env").read_text()
    data = json.loads((tmp_path / ".openclaw" / "openclaw.json").read_text())

    assert "MODEL_PROVIDER=ollama" in env_text
    assert "Armorer_MODEL=armorer-qwen3.5-9b" in env_text
    assert "OLLAMA_BASE_URL=http://localhost:11434/v1/" in env_text
    assert "OLLAMA_API_KEY=ollama-local" in env_text
    assert data["agents"]["defaults"]["model"]["primary"] == "ollama/armorer-qwen3.5-9b"
    assert data["models"]["providers"]["ollama"]["baseUrl"] == "http://host.docker.internal:11434"
    assert data["models"]["providers"]["ollama"]["api"] == "ollama"
    assert data["models"]["providers"]["ollama"]["apiKey"] == "ollama-local"
    assert data["models"]["providers"]["ollama"]["models"][0]["id"] == "armorer-qwen3.5-9b"


@patch("armorer.main._check_notifications")
@patch("armorer.main.load_dotenv")
@patch("armorer.main._configure_openclaw_instance")
@patch("armorer.main.apply_openclaw_instance_config")
@patch("armorer.main.AppRegistry")
def test_app_configure_updates_registry_for_openclaw(
    mock_registry_cls,
    mock_apply,
    mock_configure,
    mock_load_dotenv,
    mock_check_notifications,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    (install_dir / ".env").write_text("")
    app_meta = SimpleNamespace(
        name="openclaw",
        install_path=str(install_dir),
        agent_id="openclaw",
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=[],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry
    mock_configure.return_value = (
        OpenClawInstanceConfig(access_mode="local", primary_provider="openai", default_model="gpt-4o"),
        {"OPENAI_API_KEY": "sk-test"},
    )
    mock_apply.return_value = {
        "app_config_state": {"access_mode": "local", "primary_provider": "openai", "default_model": "gpt-4o"},
        "managed_files": [".env", ".openclaw/openclaw.json"],
        "channels_enabled": [],
        "skills_enabled": ["filesystem"],
    }

    result = runner.invoke(app, ["app", "configure", "openclaw"])

    assert result.exit_code == 0
    assert "OpenClaw is configured inside Armorer" in result.stdout
    mock_apply.assert_called_once()
    registry.add_app.assert_called_once()


@patch("armorer.apps.openclaw.config_adapter.ensure_openclaw_instance_ports")
@patch("armorer.tools.app_setup.ConfigManager")
@patch("armorer.tools.app_setup.AppRegistry")
def test_openclaw_chat_tools_context_validate_apply(
    mock_registry_cls,
    mock_cfg_cls,
    mock_ports,
    tmp_path,
):
    install_dir = tmp_path / "openclaw"
    (install_dir / ".openclaw").mkdir(parents=True)
    (install_dir / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    (install_dir / ".openclaw" / "openclaw.json").write_text("{}\n")

    cfg = MagicMock()
    cfg.find_vault_key.return_value = None
    cfg.get_key.return_value = None
    mock_cfg_cls.return_value = cfg
    mock_ports.return_value = {
        "OPENCLAW_GATEWAY_PORT": "18789",
        "OPENCLAW_BRIDGE_PORT": "18790",
    }

    app_meta = SimpleNamespace(
        name="openclaw",
        install_path=str(install_dir),
        agent_id="openclaw",
        app_config_state={},
        managed_files=[],
        channels_enabled=[],
        skills_enabled=[],
        injected_skills=[],
    )
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry

    context = get_openclaw_setup_context("openclaw")
    assert context["ok"] is True
    assert "current_config" in context
    assert "options" in context
    assert context["state_summary"]["provider"] == "openai"
    assert "setup_kb" in context
    assert context["setup_kb"]["next_questions"]

    validation = validate_openclaw_selection(
        "openclaw",
        config_patch={
            "primary_provider": "openai",
            "default_model": "gpt-4o",
            "enabled_channels": [],
            "enabled_skills": [],
            "web_search_provider": "disabled",
        },
        secrets={"OPENAI_API_KEY": "sk-test"},
    )
    assert validation["ok"] is True

    result = apply_openclaw_config(
        "openclaw",
        config_patch={
            "primary_provider": "openai",
            "default_model": "gpt-4o",
            "enabled_channels": [],
            "enabled_skills": [],
            "web_search_provider": "disabled",
        },
        secrets={"OPENAI_API_KEY": "sk-test"},
    )
    assert result["ok"] is True
    assert "Applied OpenClaw configuration for 'openclaw'." in result["message"]

    env_text = (install_dir / ".env").read_text()
    data = json.loads((install_dir / ".openclaw" / "openclaw.json").read_text())
    assert "OPENCLAW_GATEWAY_BIND=loopback" in env_text
    assert "armorer" not in data
    registry.add_app.assert_called_once()
