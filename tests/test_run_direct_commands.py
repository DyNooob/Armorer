from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from typer.testing import CliRunner

from armorer.main import app, _ensure_armorer_core, _inspect_named_container, _resolve_install_path, _resolve_openclaw_gateway_action


runner = CliRunner()


def test_inspect_named_container_parses_exact_running_container():
    with patch("armorer.main.subprocess.run") as mock_run:
        mock_run.return_value = SimpleNamespace(returncode=0, stdout="armorer-core\tUp 12 seconds\n", stderr="")
        state = _inspect_named_container("armorer-core")

    assert state == {"exists": True, "running": True, "status": "Up 12 seconds"}


@patch("armorer.main.console.print")
@patch("armorer.main.os.path.exists", return_value=False)
@patch("armorer.main.subprocess.run")
def test_ensure_armorer_core_fails_fast_when_stale_container_cannot_be_removed(
    mock_run,
    mock_exists,
    mock_print,
):
    mock_run.side_effect = [
        SimpleNamespace(returncode=0, stdout="armorer-core\tExited (137) 2 minutes ago\n", stderr=""),
        SimpleNamespace(returncode=1, stdout="", stderr="permission denied"),
    ]

    try:
        _ensure_armorer_core()
        assert False, "expected SystemExit"
    except SystemExit as exc:
        assert exc.code == 1

    assert mock_run.call_args_list[1].args[0] == ["docker", "rm", "-f", "armorer-core"]


@patch("armorer.main._chat_command_impl")
def test_slash_chat_alias_invokes_chat(mock_chat_impl):
    result = runner.invoke(app, ["/chat"])

    assert result.exit_code == 0
    mock_chat_impl.assert_called_once()


def _make_app_meta(install_path: str):
    return SimpleNamespace(
        name="openclaw",
        install_path=install_path,
        agent_id="openclaw",
        run_commands=[
            {
                "label": "OpenClaw connection",
                "service": "openclaw-cli",
                "command": "gateway",
                "category": "run",
                "description": "Use this OpenClaw now or create another one.",
            }
        ],
        run_preference=None,
        installed_at=0,
    )


def test_resolve_install_path_keeps_host_path_when_mounted_in_docker(tmp_path, monkeypatch):
    project_root = tmp_path / "project"
    install_dir = project_root / "installed" / "openclaw"
    install_dir.mkdir(parents=True)

    monkeypatch.setenv("HOST_PROJECT_ROOT", str(project_root))
    monkeypatch.setattr("armorer.main.os.path.exists", lambda p: p == "/.dockerenv")

    resolved = _resolve_install_path(str(install_dir))

    assert resolved == install_dir


@patch("armorer.main._prefill_from_vault_checklist")
@patch("armorer.main._build_runtime_env", return_value={})
@patch("armorer.main._ensure_runtime_local_images")
@patch("armorer.main._ensure_runtime_path_env_defaults")
@patch("armorer.main.verify_openclaw_channels")
@patch("armorer.main.bind_openclaw_channels")
@patch("armorer.main._check_notifications")
@patch("armorer.main.load_dotenv")
@patch("armorer.main.ConfigManager", create=True)
@patch("armorer.main.AppRegistry", create=True)
@patch("armorer.main.subprocess.run")
def test_run_direct_shortcut_bypasses_menu(
    mock_run,
    mock_registry_cls,
    mock_config,
    mock_load_dotenv,
    mock_check_notifications,
    mock_bind_channels,
    mock_verify_channels,
    mock_runtime_defaults,
    mock_runtime_images,
    mock_build_env,
    mock_prefill,
    tmp_path,
):
    compose_path = tmp_path / "docker-compose.yml"
    compose_path.write_text(
        """
services:
  openclaw-gateway:
    image: openclaw:local
  openclaw-cli:
    image: openclaw:local
    entrypoint:
      - node
      - dist/index.js
    tty: true
"""
    )
    app_meta = _make_app_meta(str(tmp_path))
    app_meta.channels_enabled = ["telegram"]
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry
    mock_run.return_value = MagicMock(returncode=0, stdout="", stderr="")
    mock_bind_channels.return_value = {"bound_channels": ["telegram"], "warnings": []}
    mock_verify_channels.return_value = {"statuses": {"telegram": {"verified": True}}, "warnings": []}
    cfg = MagicMock()
    cfg.find_vault_key.return_value = "123:abc"
    cfg.get_key.return_value = "123:abc"
    mock_config.return_value = cfg

    result = runner.invoke(app, ["run", "openclaw", "gateway"])

    assert result.exit_code == 0
    assert "Bypassing interactive menu" in result.stdout
    mock_bind_channels.assert_called_once()
    mock_verify_channels.assert_called_once()
    assert mock_run.call_count == 2
    args, kwargs = mock_run.call_args
    assert args[0] == ["docker", "compose", "run", "--rm", "--service-ports", "openclaw-cli", "gateway"]
    assert kwargs["cwd"] == tmp_path


@patch("armorer.main._ui_select")
@patch("armorer.main._prefill_from_vault_checklist")
@patch("armorer.main._build_runtime_env", return_value={})
@patch("armorer.main._ensure_runtime_local_images")
@patch("armorer.main._ensure_runtime_path_env_defaults")
@patch("armorer.main._is_repo_behind_upstream")
@patch("armorer.main._ensure_armorer_core")
@patch("armorer.main._check_notifications")
@patch("armorer.main.load_dotenv")
@patch("armorer.main.ConfigManager", create=True)
@patch("armorer.main.AppRegistry", create=True)
@patch("armorer.main.subprocess.run")
def test_run_direct_custom_command_bypasses_menu_and_autoselects_cli(
    mock_run,
    mock_registry_cls,
    mock_config,
    mock_load_dotenv,
    mock_check_notifications,
    mock_ensure_core,
    mock_repo_behind,
    mock_runtime_defaults,
    mock_runtime_images,
    mock_build_env,
    mock_prefill,
    mock_ui_select,
    tmp_path,
):
    compose_path = tmp_path / "docker-compose.yml"
    compose_path.write_text(
        """
services:
  openclaw-gateway:
    image: openclaw:local
    ports:
      - "18789:18789"
  openclaw-cli:
    image: openclaw:local
    network_mode: service:openclaw-gateway
    entrypoint:
      - node
      - dist/index.js
    tty: true
"""
    )
    app_meta = _make_app_meta(str(tmp_path))
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry
    mock_run.side_effect = [
        MagicMock(returncode=0, stdout="gateway-container\n", stderr=""),
        MagicMock(returncode=0, stdout="", stderr=""),
    ]

    result = runner.invoke(app, ["run", "openclaw", "--", "doctor"])

    assert result.exit_code == 0
    assert "Bypassing interactive menu" in result.stdout
    args, kwargs = mock_run.call_args
    assert args[0] == ["docker", "compose", "exec", "-T", "openclaw-gateway", "node", "dist/index.js", "doctor"]
    assert kwargs["cwd"] == tmp_path
    mock_ui_select.assert_not_called()


@patch("armorer.main._ui_select")
@patch("armorer.main.resolve_playbook")
@patch("armorer.main._ensure_runtime_local_images")
@patch("armorer.main._ensure_runtime_path_env_defaults")
@patch("armorer.main._check_notifications")
@patch("armorer.main.load_dotenv")
@patch("armorer.main.ConfigManager", create=True)
@patch("armorer.main.AppRegistry", create=True)
def test_run_refreshes_cached_playbook_commands(
    mock_registry_cls,
    mock_config,
    mock_load_dotenv,
    mock_check_notifications,
    mock_runtime_defaults,
    mock_runtime_images,
    mock_resolve_playbook,
    mock_ui_select,
    tmp_path,
):
    (tmp_path / "docker-compose.yml").write_text(
        """
services:
  openclaw-cli:
    image: openclaw:local
    entrypoint:
      - node
      - dist/index.js
    tty: true
"""
    )
    app_meta = _make_app_meta(str(tmp_path))
    app_meta.run_commands = [
        {
            "label": "Gateway status",
            "service": "openclaw-cli",
            "command": "status",
            "category": "run",
            "description": "Check gateway status quickly.",
        }
    ]
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry
    mock_resolve_playbook.return_value = SimpleNamespace(
        run_commands=[
            SimpleNamespace(
                label="Config",
                service="openclaw-cli",
                command="configure",
                category="setup",
                description="Configure OpenClaw inside its own CLI.",
            ),
            SimpleNamespace(
                label="Gateway",
                service="openclaw-cli",
                command="gateway",
                category="run",
                description="Use this OpenClaw now or create another one.",
            ),
            SimpleNamespace(
                label="TUI",
                service="openclaw-cli",
                command="tui",
                category="run",
                description="Open the text-based OpenClaw screen.",
            ),
        ]
    )
    mock_ui_select.return_value = None

    result = runner.invoke(app, ["run", "openclaw"])

    assert result.exit_code == 0
    registry.add_app.assert_called_once()
    assert app_meta.run_commands == [
        {
            "label": "Config",
            "service": "openclaw-cli",
            "command": "configure",
            "category": "setup",
            "description": "Configure OpenClaw inside its own CLI.",
        },
        {
            "label": "Gateway",
            "service": "openclaw-cli",
            "command": "gateway",
            "category": "run",
            "description": "Use this OpenClaw now or create another one.",
        },
        {
            "label": "TUI",
            "service": "openclaw-cli",
            "command": "tui",
            "category": "run",
            "description": "Open the text-based OpenClaw screen.",
        },
    ]


@patch("armorer.main._prefill_from_vault_checklist")
@patch("armorer.main._build_runtime_env", return_value={})
@patch("armorer.main._ensure_runtime_local_images")
@patch("armorer.main._ensure_runtime_path_env_defaults")
@patch("armorer.main._check_notifications")
@patch("armorer.main.load_dotenv")
@patch("armorer.main.ConfigManager", create=True)
@patch("armorer.main.AppRegistry", create=True)
@patch("armorer.main._ui_select")
@patch("armorer.main.verify_openclaw_channels")
@patch("armorer.main.bind_openclaw_channels")
@patch("armorer.main.subprocess.run")
def test_gateway_shortcut_uses_existing_gateway_when_running(
    mock_run,
    mock_bind_channels,
    mock_verify_channels,
    mock_ui_select,
    mock_registry_cls,
    mock_config,
    mock_load_dotenv,
    mock_check_notifications,
    mock_runtime_defaults,
    mock_runtime_images,
    mock_build_env,
    mock_prefill,
    tmp_path,
):
    (tmp_path / "docker-compose.yml").write_text(
        """
services:
  openclaw-gateway:
    image: openclaw:local
  openclaw-cli:
    image: openclaw:local
    network_mode: service:openclaw-gateway
    entrypoint:
      - node
      - dist/index.js
    tty: true
"""
    )
    app_meta = _make_app_meta(str(tmp_path))
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry
    mock_ui_select.return_value = "use_existing"
    mock_run.side_effect = [
        MagicMock(returncode=0, stdout="container-id\n", stderr=""),
        MagicMock(returncode=0, stdout="container-id\n", stderr=""),
        MagicMock(returncode=0, stdout="", stderr=""),
    ]

    result = runner.invoke(app, ["run", "openclaw", "gateway"])

    assert result.exit_code == 0
    args, kwargs = mock_run.call_args
    assert args[0] == ["docker", "compose", "exec", "-T", "openclaw-gateway", "node", "dist/index.js", "status"]
    assert kwargs["cwd"] == tmp_path
    mock_bind_channels.assert_not_called()
    mock_verify_channels.assert_not_called()


@patch("armorer.main._ui_select")
@patch("armorer.main._prefill_from_vault_checklist")
@patch("armorer.main._build_runtime_env", return_value={})
@patch("armorer.main._ensure_runtime_local_images")
@patch("armorer.main._ensure_runtime_path_env_defaults")
@patch("armorer.main._is_repo_behind_upstream")
@patch("armorer.main._ensure_armorer_core")
@patch("armorer.main._check_notifications")
@patch("armorer.main.load_dotenv")
@patch("armorer.main.ConfigManager", create=True)
@patch("armorer.main.AppRegistry", create=True)
@patch("armorer.main.subprocess.run")
def test_run_direct_status_falls_back_to_run_when_delegate_not_running(
    mock_run,
    mock_registry_cls,
    mock_config,
    mock_load_dotenv,
    mock_check_notifications,
    mock_ensure_core,
    mock_repo_behind,
    mock_runtime_defaults,
    mock_runtime_images,
    mock_build_env,
    mock_prefill,
    mock_ui_select,
    tmp_path,
):
    compose_path = tmp_path / "docker-compose.yml"
    compose_path.write_text(
        """
services:
  openclaw-gateway:
    image: openclaw:local
  openclaw-cli:
    image: openclaw:local
    network_mode: service:openclaw-gateway
    entrypoint:
      - node
      - dist/index.js
    tty: true
"""
    )
    app_meta = _make_app_meta(str(tmp_path))
    registry = MagicMock()
    registry.get_app.return_value = app_meta
    mock_registry_cls.return_value = registry
    mock_run.side_effect = [
        MagicMock(returncode=0, stdout="", stderr=""),
        MagicMock(returncode=0, stdout="", stderr=""),
    ]
    (tmp_path / ".git").mkdir()

    result = runner.invoke(app, ["run", "openclaw", "--", "status"])

    assert result.exit_code == 0
    args, kwargs = mock_run.call_args
    assert args[0] == ["docker", "compose", "run", "--rm", "--service-ports", "openclaw-cli", "status"]
    assert kwargs["cwd"] == tmp_path
    mock_ensure_core.assert_not_called()
    mock_repo_behind.assert_not_called()
    mock_runtime_images.assert_not_called()
    mock_prefill.assert_not_called()
    mock_ui_select.assert_not_called()


@patch("armorer.main.install")
@patch("armorer.main._ui_text")
@patch("armorer.main.sys.stdin.isatty", return_value=True)
@patch("armorer.main._ui_select")
@patch("armorer.main.subprocess.run")
def test_gateway_shortcut_can_create_new_instance_when_running(
    mock_run,
    mock_ui_select,
    mock_stdin_tty,
    mock_ui_text,
    mock_install,
    tmp_path,
):
    (tmp_path / "docker-compose.yml").write_text(
        """
services:
  openclaw-gateway:
    image: openclaw:local
  openclaw-cli:
    image: openclaw:local
    entrypoint:
      - node
      - dist/index.js
    tty: true
"""
    )
    app_meta = _make_app_meta(str(tmp_path))
    registry = MagicMock()
    registry.list_apps.return_value = [app_meta]
    mock_ui_select.return_value = "create_new"
    mock_ui_text.return_value = "openclaw_2"
    mock_run.return_value = MagicMock(returncode=0, stdout="container-id\n", stderr="")
    ctx = MagicMock()

    result = _resolve_openclaw_gateway_action(
        ctx, registry, app_meta, "openclaw", tmp_path, "OpenClaw connection", ["gateway"]
    )

    assert result == {"handled": True}
    mock_install.assert_called_once()
    _, kwargs = mock_install.call_args
    assert kwargs["alias"] == "openclaw_2"
    assert kwargs["yes"] is True
    assert kwargs["skip_scan"] is True
