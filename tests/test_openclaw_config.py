import json
import socket
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
import os

from armorer.apps.openclaw import OpenClawInstanceConfig, apply_openclaw_instance_config
from armorer.apps.openclaw.config_adapter import _repair_openclaw_runtime_access, load_openclaw_instance_config
from armorer.main import _build_runtime_env
from armorer.openclaw_config import (
    canonicalize_openclaw_mount_env_paths,
    _port_is_bindable,
    derive_openclaw_control_ui_origins,
    ensure_openclaw_runtime_bootstrap,
    ensure_openclaw_instance_ports,
    ensure_openclaw_bootstrap_config,
    OPENCLAW_RUNTIME_IMAGE_DEFAULT,
    resolve_openclaw_runtime_image,
    resolve_openclaw_registered_install_path,
    validate_openclaw_runtime_bootstrap,
)


def test_derive_openclaw_control_ui_origins_uses_custom_port_and_host_bind(tmp_path):
    (tmp_path / ".env").write_text("OPENCLAW_GATEWAY_PORT=19001\nOPENCLAW_GATEWAY_BIND=myhost.local\n")
    (tmp_path / "docker-compose.yml").write_text(
        """
services:
  openclaw-gateway:
    command:
      - node
      - dist/index.js
      - gateway
      - --bind
      - ${OPENCLAW_GATEWAY_BIND:-lan}
      - --port
      - "18789"
    ports:
      - ${OPENCLAW_GATEWAY_PORT:-18789}:18789
"""
    )

    origins = derive_openclaw_control_ui_origins(tmp_path)

    assert origins == [
        "http://127.0.0.1:19001",
        "http://localhost:19001",
        "http://[::1]:19001",
        "http://myhost.local:19001",
    ]


def test_ensure_openclaw_bootstrap_config_merges_existing_origins(tmp_path):
    (tmp_path / ".env").write_text("")
    (tmp_path / "docker-compose.yml").write_text(
        """
services:
  openclaw-gateway:
    command:
      - node
      - dist/index.js
      - gateway
      - --bind
      - ${OPENCLAW_GATEWAY_BIND:-lan}
    ports:
      - ${OPENCLAW_GATEWAY_PORT:-18789}:18789
"""
    )
    config_path = tmp_path / ".openclaw" / "openclaw.json"
    config_path.parent.mkdir(parents=True, exist_ok=True)
    config_path.write_text(
        json.dumps(
            {
                "gateway": {
                    "mode": "local",
                    "controlUi": {
                        "allowedOrigins": ["https://openclaw.example.com"]
                    },
                }
            },
            indent=2,
        )
        + "\n"
    )

    changed = ensure_openclaw_bootstrap_config(config_path, tmp_path)
    data = json.loads(config_path.read_text())

    assert changed is True
    assert data["gateway"]["controlUi"]["allowedOrigins"] == [
        "https://openclaw.example.com",
        "http://127.0.0.1:18789",
        "http://localhost:18789",
        "http://[::1]:18789",
    ]
    assert data["gateway"]["auth"]["mode"] == "token"
    assert len(data["gateway"]["auth"]["token"]) >= 16
    assert data["gateway"]["remote"]["token"] == data["gateway"]["auth"]["token"]
    env_text = (tmp_path / ".env").read_text()
    assert "OPENCLAW_GATEWAY_TOKEN=" in env_text


def test_ensure_openclaw_bootstrap_config_is_idempotent(tmp_path):
    (tmp_path / ".env").write_text("")
    (tmp_path / "docker-compose.yml").write_text(
        """
services:
  openclaw-gateway:
    command:
      - node
      - dist/index.js
      - gateway
      - --bind
      - ${OPENCLAW_GATEWAY_BIND:-lan}
    ports:
      - ${OPENCLAW_GATEWAY_PORT:-18789}:18789
"""
    )
    config_path = tmp_path / ".openclaw" / "openclaw.json"

    first = ensure_openclaw_bootstrap_config(config_path, tmp_path)
    second = ensure_openclaw_bootstrap_config(config_path, tmp_path)

    assert first is True
    assert second is False


@patch("armorer.openclaw_config._docker_published_ports", return_value=set())
@patch("armorer.openclaw_config._port_is_bindable", return_value=True)
@patch("armorer.openclaw_config.AppRegistry")
def test_ensure_openclaw_instance_ports_assigns_next_free_pair(
    mock_registry_cls, mock_bindable, mock_docker_ports, tmp_path
):
    other = tmp_path.parent / "openclaw_2"
    other.mkdir()
    (other / ".env").write_text("OPENCLAW_GATEWAY_PORT=18789\nOPENCLAW_BRIDGE_PORT=18790\n")
    mock_registry = mock_registry_cls.return_value
    mock_registry.list_apps.return_value = [
        SimpleNamespace(name="openclaw_2", agent_id="openclaw", install_path=str(other))
    ]
    (tmp_path / ".env").write_text("")

    env = ensure_openclaw_instance_ports(tmp_path)

    assert env["OPENCLAW_GATEWAY_PORT"] == "18791"
    assert env["OPENCLAW_BRIDGE_PORT"] == "18792"
    saved = (tmp_path / ".env").read_text()
    assert "OPENCLAW_GATEWAY_PORT=18791" in saved
    assert "OPENCLAW_BRIDGE_PORT=18792" in saved


@patch("armorer.openclaw_config._docker_published_ports", return_value=set())
@patch("armorer.openclaw_config._port_is_bindable", return_value=True)
@patch("armorer.openclaw_config.AppRegistry")
def test_ensure_openclaw_instance_ports_preserves_existing_values(
    mock_registry_cls, mock_bindable, mock_docker_ports, tmp_path
):
    mock_registry_cls.return_value.list_apps.return_value = []
    (tmp_path / ".env").write_text("OPENCLAW_GATEWAY_PORT=19001\nOPENCLAW_BRIDGE_PORT=19002\n")

    env = ensure_openclaw_instance_ports(tmp_path)

    assert env["OPENCLAW_GATEWAY_PORT"] == "19001"
    assert env["OPENCLAW_BRIDGE_PORT"] == "19002"


@patch("armorer.openclaw_config._docker_published_ports", return_value={18789, 18790})
@patch("armorer.openclaw_config._port_is_bindable", return_value=True)
@patch("armorer.openclaw_config.AppRegistry")
def test_ensure_openclaw_instance_ports_avoids_docker_published_ports(
    mock_registry_cls, mock_bindable, mock_docker_ports, tmp_path
):
    mock_registry_cls.return_value.list_apps.return_value = []
    (tmp_path / ".env").write_text("")

    env = ensure_openclaw_instance_ports(tmp_path)

    assert env["OPENCLAW_GATEWAY_PORT"] == "18791"
    assert env["OPENCLAW_BRIDGE_PORT"] == "18792"


def test_port_is_bindable_tolerates_missing_ipv6_loopback(monkeypatch):
    class IPv6MissingSocket:
        def __init__(self, family, *args, **kwargs):
            self._family = family
            self._closed = False

        def setsockopt(self, *args, **kwargs):
            return None

        def bind(self, address):
            if self._family == socket.AF_INET6:
                raise OSError("Address family not supported by protocol")
            return None

        def close(self):
            self._closed = True

    monkeypatch.setattr("armorer.openclaw_config.socket.socket", IPv6MissingSocket)

    assert _port_is_bindable(19889) is True


def test_resolve_openclaw_registered_install_path_prefers_host_visible_dir(tmp_path, monkeypatch):
    project_root = tmp_path / "project"
    host_install = project_root / "installed" / "openclaw_2"
    host_install.mkdir(parents=True)

    monkeypatch.setenv("HOST_PROJECT_ROOT", str(project_root))
    monkeypatch.setattr("armorer.openclaw_config.os.path.exists", lambda p: p == "/.dockerenv")

    resolved = resolve_openclaw_registered_install_path("/app/installed/openclaw_2")

    assert resolved == host_install.resolve()


def test_ensure_openclaw_runtime_bootstrap_creates_host_visible_runtime_files(tmp_path):
    (tmp_path / "docker-compose.yml").write_text(
        """
services:
  openclaw-gateway:
    command:
      - node
      - dist/index.js
      - gateway
      - --bind
      - ${OPENCLAW_GATEWAY_BIND:-lan}
    ports:
      - ${OPENCLAW_GATEWAY_PORT:-18789}:18789
"""
    )

    runtime = ensure_openclaw_runtime_bootstrap(tmp_path)

    assert runtime["config_dir"] == (tmp_path / ".openclaw")
    assert runtime["workspace_dir"] == (tmp_path / "workspace")
    assert runtime["config_path"].exists()
    assert runtime["runtime_env_path"].exists()
    assert validate_openclaw_runtime_bootstrap(tmp_path) == []
    env_text = (tmp_path / ".env").read_text()
    assert f"OPENCLAW_CONFIG_DIR={(tmp_path / '.openclaw').resolve()}" in env_text
    assert f"OPENCLAW_WORKSPACE_DIR={(tmp_path / 'workspace').resolve()}" in env_text

    data = json.loads(runtime["config_path"].read_text())
    assert data["gateway"]["mode"] == "local"
    assert data["gateway"]["auth"]["mode"] == "token"
    assert len(data["gateway"]["auth"]["token"]) >= 16
    assert data["gateway"]["remote"]["token"] == data["gateway"]["auth"]["token"]
    assert data["gateway"]["controlUi"]["allowedOrigins"]


def test_ensure_openclaw_runtime_bootstrap_preserves_runtime_secrets_in_compose_env(tmp_path):
    (tmp_path / ".env").write_text("OPENCLAW_IMAGE=openclaw:armorer-current\n")
    (tmp_path / ".openclaw").mkdir()
    (tmp_path / ".openclaw" / ".env").write_text("GEMINI_API_KEY=gm-existing\n")

    ensure_openclaw_runtime_bootstrap(tmp_path)

    env_text = (tmp_path / ".env").read_text()
    assert "OPENCLAW_IMAGE=openclaw:armorer-current" in env_text
    assert "GEMINI_API_KEY=gm-existing" in env_text


def test_repair_openclaw_runtime_access_ignores_stale_nested_workspace(tmp_path, monkeypatch):
    config_dir = tmp_path / ".openclaw"
    workspace_dir = tmp_path / "workspace"
    stale_workspace = config_dir / "workspace"
    config_dir.mkdir(parents=True)
    workspace_dir.mkdir(parents=True)
    stale_workspace.mkdir(parents=True)
    config_path = config_dir / "openclaw.json"
    runtime_env_path = config_dir / ".env"
    config_path.write_text("{}\n")
    runtime_env_path.write_text("TELEGRAM_BOT_TOKEN=test\n")

    real_chmod = Path.chmod

    def fake_chmod(self, mode):
        if Path(self) == stale_workspace:
            raise PermissionError(1, "Operation not permitted", str(self))
        return real_chmod(self, mode)

    monkeypatch.setattr(Path, "chmod", fake_chmod)
    monkeypatch.setattr(os, "chown", lambda *args, **kwargs: None)

    issues = _repair_openclaw_runtime_access(tmp_path, config_path, runtime_env_path)

    assert issues == []


def test_repair_openclaw_runtime_access_ignores_broken_runtime_symlinks(tmp_path, monkeypatch):
    config_dir = tmp_path / ".openclaw"
    workspace_dir = tmp_path / "workspace"
    plugin_dist = config_dir / "plugin-runtime-deps" / "openclaw-current" / "dist"
    browser_profile = config_dir / "browser" / "openclaw" / "user-data"
    plugin_dist.mkdir(parents=True)
    browser_profile.mkdir(parents=True)
    workspace_dir.mkdir(parents=True)
    config_path = config_dir / "openclaw.json"
    runtime_env_path = config_dir / ".env"
    config_path.write_text("{}\n")
    runtime_env_path.write_text("GEMINI_API_KEY=test\n")
    (plugin_dist / "missing-plugin.js").symlink_to(plugin_dist / "missing-target.js")
    (browser_profile / "SingletonLock").symlink_to(browser_profile / "gone")

    monkeypatch.setattr(os, "chown", lambda *args, **kwargs: None)
    monkeypatch.setattr("armorer.apps.openclaw.config_adapter.platform.system", lambda: "Linux")

    issues = _repair_openclaw_runtime_access(tmp_path, config_path, runtime_env_path)

    assert issues == []


def test_canonicalize_openclaw_mount_env_paths_uses_host_visible_runtime_dir(tmp_path, monkeypatch):
    host_project = tmp_path / "host-project"
    host_install = host_project / "installed" / "openclaw"
    host_install.mkdir(parents=True)

    monkeypatch.setenv("HOST_PROJECT_ROOT", str(host_project))
    monkeypatch.setattr("armorer.openclaw_config.os.path.exists", lambda p: p == "/.dockerenv")

    env, changed = canonicalize_openclaw_mount_env_paths(Path("/app/installed/openclaw"), {})

    assert changed is True
    assert env["OPENCLAW_CONFIG_DIR"] == str((host_install / ".openclaw").resolve())
    assert env["OPENCLAW_WORKSPACE_DIR"] == str((host_install / "workspace").resolve())


@patch("armorer.apps.openclaw.config_adapter.ensure_openclaw_instance_ports")
def test_apply_openclaw_instance_config_persists_absolute_mount_paths(mock_ports, tmp_path):
    (tmp_path / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    cfg = OpenClawInstanceConfig(
        access_mode="local",
        primary_provider="gemini",
        default_model="gemini-3.1-flash-lite-preview",
        enabled_channels=["telegram"],
        enabled_skills=[],
        trusted_proxies=[],
        skill_settings={},
        web_search_provider="disabled",
    )

    apply_openclaw_instance_config(
        tmp_path,
        cfg,
        secrets_map={"GEMINI_API_KEY": "gm-test", "TELEGRAM_BOT_TOKEN": "tg-test"},
    )

    env_text = (tmp_path / ".env").read_text()
    assert f"OPENCLAW_CONFIG_DIR={(tmp_path / '.openclaw').resolve()}" in env_text
    assert f"OPENCLAW_WORKSPACE_DIR={(tmp_path / 'workspace').resolve()}" in env_text


def test_apply_openclaw_instance_config_syncs_gateway_token_into_bootstrap_config(tmp_path):
    token = "1234567890abcdef1234567890abcdef"
    (tmp_path / ".env").write_text(f"OPENCLAW_GATEWAY_TOKEN={token}\n")
    config_path = tmp_path / ".openclaw" / "openclaw.json"
    config_path.parent.mkdir(parents=True, exist_ok=True)
    config_path.write_text(
        json.dumps(
            {
                "gateway": {
                    "auth": {"mode": "token", "token": "stale-token-value-0001"},
                    "remote": {"token": "stale-token-value-0001"},
                }
            }
        )
        + "\n"
    )
    cfg = OpenClawInstanceConfig(
        access_mode="local",
        primary_provider="gemini",
        default_model="gemini-3.1-flash-lite-preview",
        enabled_channels=["telegram"],
        enabled_skills=[],
        trusted_proxies=[],
        skill_settings={},
        web_search_provider="disabled",
    )

    apply_openclaw_instance_config(
        tmp_path,
        cfg,
        secrets_map={"GEMINI_API_KEY": "gm-test", "TELEGRAM_BOT_TOKEN": "tg-test"},
    )

    data = json.loads(config_path.read_text())
    assert data["gateway"]["mode"] == "local"
    assert data["gateway"]["auth"]["mode"] == "token"
    assert data["gateway"]["auth"]["token"] == token
    assert data["gateway"]["remote"]["token"] == token


def test_build_runtime_env_absolutizes_mount_paths_outside_docker(tmp_path, monkeypatch):
    (tmp_path / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    monkeypatch.setattr("armorer.main.os.path.exists", lambda p: False)

    env = _build_runtime_env(tmp_path)

    assert env["OPENCLAW_CONFIG_DIR"] == str((tmp_path / ".openclaw").resolve())
    assert env["OPENCLAW_WORKSPACE_DIR"] == str((tmp_path / "workspace").resolve())


def test_build_runtime_env_tolerates_platforms_without_uid_gid(tmp_path, monkeypatch):
    (tmp_path / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    monkeypatch.setattr("armorer.main.os.path.exists", lambda p: False)
    monkeypatch.delattr("armorer.main.os.getuid", raising=False)
    monkeypatch.delattr("armorer.main.os.getgid", raising=False)

    env = _build_runtime_env(tmp_path)

    assert "UID" not in env
    assert "GID" not in env
    assert env["OPENCLAW_CONFIG_DIR"] == str((tmp_path / ".openclaw").resolve())
    assert env["OPENCLAW_WORKSPACE_DIR"] == str((tmp_path / "workspace").resolve())


def test_resolve_openclaw_runtime_image_uses_legacy_and_custom_fallbacks():
    with patch("armorer.openclaw_config._openclaw_local_image_exists", return_value=False):
        assert resolve_openclaw_runtime_image({"OPENCLAW_IMAGE": ""}) == OPENCLAW_RUNTIME_IMAGE_DEFAULT
        assert resolve_openclaw_runtime_image({}, fallback="registry.local/openclaw:dev") == "registry.local/openclaw:dev"
    assert resolve_openclaw_runtime_image({"OPENCLAW_IMAGE": "openclaw:local"}) == "openclaw:local"
    assert resolve_openclaw_runtime_image({"OPENCLAW_IMAGE": "ghcr.io/openclaw/openclaw:edge"}) == "ghcr.io/openclaw/openclaw:edge"
    with patch("armorer.openclaw_config._openclaw_local_image_exists", return_value=True):
        assert resolve_openclaw_runtime_image({"OPENCLAW_IMAGE": ""}) == "openclaw:local"


@patch("armorer.apps.openclaw.config_adapter.ensure_openclaw_instance_ports")
def test_apply_openclaw_instance_config_adds_tailscale_origin_for_remote_access(mock_ports, tmp_path):
    (tmp_path / ".env").write_text("OPENCLAW_CONFIG_DIR=./.openclaw\nOPENCLAW_WORKSPACE_DIR=./workspace\n")
    cfg = OpenClawInstanceConfig(
        access_mode="remote_tailscale",
        remote_host="raspberrypi.tailnet.ts.net",
        remote_magicdns_name="raspberrypi.tailnet.ts.net",
        primary_provider="openai",
        default_model="gpt-4o",
        enabled_channels=[],
        enabled_skills=[],
        trusted_proxies=[],
        skill_settings={},
        web_search_provider="disabled",
    )

    apply_openclaw_instance_config(
        tmp_path,
        cfg,
        secrets_map={"OPENAI_API_KEY": "sk-test"},
    )

    data = json.loads((tmp_path / ".openclaw" / "openclaw.json").read_text())
    assert "https://raspberrypi.tailnet.ts.net" in data["gateway"]["controlUi"]["allowedOrigins"]


def test_load_openclaw_instance_config_infers_remote_tailscale_from_allowed_origin(tmp_path):
    (tmp_path / ".env").write_text("")
    config_path = tmp_path / ".openclaw" / "openclaw.json"
    config_path.parent.mkdir(parents=True, exist_ok=True)
    config_path.write_text(
        json.dumps(
            {
                "gateway": {
                    "controlUi": {
                        "allowedOrigins": [
                            "http://127.0.0.1:18789",
                            "https://raspberrypi.tailnet.ts.net",
                        ]
                    }
                }
            }
        )
        + "\n"
    )

    config = load_openclaw_instance_config(tmp_path, {"access_mode": "local"})

    assert config.access_mode == "remote_tailscale"
    assert config.remote_magicdns_name == "raspberrypi.tailnet.ts.net"
    assert config.remote_host == "raspberrypi.tailnet.ts.net"


@patch("armorer.apps.openclaw.config_adapter.ensure_openclaw_instance_ports")
def test_apply_openclaw_instance_config_persists_telegram_proxy_contract(mock_ports, tmp_path):
    (tmp_path / ".env").write_text("")

    apply_openclaw_instance_config(
        tmp_path,
        OpenClawInstanceConfig(
            primary_provider="openrouter",
            default_model="qwen/qwen-2.5-coder-32b-instruct",
            enabled_channels=["telegram"],
            telegram_channel_mode="proxy-webhook",
            telegram_public_webhook_url="https://armorer.example.com/api/openclaw/telegram/openclaw/webhook",
            telegram_internal_webhook_url="http://127.0.0.1:8787/telegram-webhook",
            telegram_webhook_secret="proxy-secret",
        ),
        secrets_map={
            "OPENROUTER_API_KEY": "sk-or-v1-abcdef1234567890abcdef1234567890",
            "TELEGRAM_BOT_TOKEN": "123:abc",
        },
    )

    data = json.loads((tmp_path / ".openclaw" / "openclaw.json").read_text())
    assert data["channels"]["telegram"]["webhookUrl"] == "https://armorer.example.com/api/openclaw/telegram/openclaw/webhook"
    assert data["channels"]["telegram"]["webhookSecret"] == "proxy-secret"
    assert data["channels"]["telegram"]["webhookHost"] == "127.0.0.1"
    assert data["channels"]["telegram"]["webhookPort"] == 8787
    assert data["channels"]["telegram"]["webhookPath"] == "/telegram-webhook"


def test_load_openclaw_instance_config_reads_telegram_proxy_contract(tmp_path):
    (tmp_path / ".openclaw").mkdir(parents=True)
    (tmp_path / ".openclaw" / "openclaw.json").write_text(
        json.dumps(
            {
                "channels": {
                    "telegram": {
                        "enabled": True,
                        "webhookUrl": "https://armorer.example.com/api/openclaw/telegram/openclaw/webhook",
                        "webhookSecret": "proxy-secret",
                        "webhookHost": "127.0.0.1",
                        "webhookPort": 8787,
                        "webhookPath": "/telegram-webhook",
                    }
                }
            }
        )
    )

    cfg = load_openclaw_instance_config(tmp_path, {})

    assert cfg.telegram_channel_mode == "proxy-webhook"
    assert cfg.telegram_public_webhook_url == "https://armorer.example.com/api/openclaw/telegram/openclaw/webhook"
    assert cfg.telegram_internal_webhook_url == "http://127.0.0.1:8787/telegram-webhook"
    assert cfg.telegram_webhook_secret == "proxy-secret"
