import pytest
import subprocess
import typer
from unittest.mock import MagicMock, patch
from pathlib import Path
from armorer.installers.dynamic import DynamicInstaller
from armorer.config import ConfigManager
from armorer.registry import AppMetadata
from armorer.registry import AppRegistry
from armorer.profiles import RiskProfile, NetworkPolicy, FilesystemPolicy

@pytest.fixture
def mock_profile():
    return RiskProfile(
        name="TEST_PROFILE",
        description="Test",
        network_policy=NetworkPolicy.OPEN,
        filesystem_policy=FilesystemPolicy.SCOPED
    )


@pytest.fixture(autouse=True)
def isolate_armorer_state(tmp_path, monkeypatch):
    armorer_home = tmp_path / ".armorer"
    monkeypatch.setattr(ConfigManager, "CONFIG_DIR", armorer_home)
    monkeypatch.setattr(ConfigManager, "VAULT_FILE", armorer_home / "vault.json")
    monkeypatch.setattr(AppRegistry, "REGISTRY_FILE", armorer_home / "registry.json")

def test_dynamic_installer_init(mock_profile):
    installer = DynamicInstaller(
        app_name="test-app",
        profile=mock_profile,
        mount_paths=["/tmp"],
        options={"confirm": False}
    )
    assert installer.app_name == "test-app"
    assert "test-app" in str(installer.install_dir)

@patch("armorer.installers.dynamic.subprocess.run")
def test_ensure_docker_running(mock_run, mock_profile):
    installer = DynamicInstaller("test", mock_profile, [])
    mock_run.side_effect = [
        MagicMock(returncode=0),  # docker info
        MagicMock(returncode=0),  # docker compose version
    ]
    installer._ensure_docker_running()
    assert any(call.args[0] == ["docker", "info"] for call in mock_run.call_args_list)
    assert any(call.args[0] == ["docker", "compose", "version"] for call in mock_run.call_args_list)


def test_ensure_docker_running_fails_when_docker_missing(monkeypatch, mock_profile):
    installer = DynamicInstaller("test", mock_profile, [], options={"confirm": False})
    monkeypatch.setattr(installer, "_docker_info_reachable", lambda: False)
    monkeypatch.setattr(installer, "_docker_compose_available", lambda: False)
    monkeypatch.setattr("armorer.installers.dynamic.shutil.which", lambda name: None if name == "docker" else f"/usr/bin/{name}")

    with pytest.raises(typer.Exit):
        installer._ensure_docker_running()


def test_ensure_docker_running_fails_when_compose_missing(monkeypatch, mock_profile):
    installer = DynamicInstaller("test", mock_profile, [], options={"confirm": False})

    monkeypatch.setattr(installer, "_docker_info_reachable", lambda: False)
    monkeypatch.setattr(installer, "_docker_compose_available", lambda: False)
    monkeypatch.setattr("armorer.installers.dynamic.shutil.which", lambda name: "/usr/bin/docker" if name == "docker" else f"/usr/bin/{name}")

    with pytest.raises(typer.Exit):
        installer._ensure_docker_running()


def test_is_git_url(mock_profile):
    installer = DynamicInstaller("test", mock_profile, [])
    assert installer._is_git_url("https://github.com/user/repo.git") is True
    assert installer._is_git_url("my-app") is False


def test_register_persists_host_path_when_running_in_docker(mock_profile, tmp_path, monkeypatch):
    installer = DynamicInstaller("openclaw", mock_profile, [], options={"confirm": False})
    installer.instance_name = "openclaw"
    installer.install_dir = Path("/app/installed/openclaw")
    installer.registry = MagicMock()

    host_root = tmp_path / "project"
    host_install = host_root / "installed" / "openclaw"

    monkeypatch.setenv("HOST_PROJECT_ROOT", str(host_root))
    monkeypatch.setattr("armorer.installers.dynamic.os.path.exists", lambda p: p == "/.dockerenv")
    monkeypatch.setattr(installer, "_discover_config_structure", lambda: {"env": ".env", "main": None, "monitor_targets": []})

    installer._register(run_commands=[{"label": "Status", "service": "openclaw-cli", "command": "status"}])

    metadata = installer.registry.add_app.call_args.args[0]
    assert isinstance(metadata, AppMetadata)
    assert metadata.install_path == str(host_install)
    assert (host_install / ".armorer_monitor.json").exists()


def test_detect_post_config_sequence_uses_playbook_post_commands(mock_profile):
    installer = DynamicInstaller("openclaw", mock_profile, [], options={"confirm": False})

    steps = installer._detect_post_config_sequence()

    assert any(step["label"] == "Lock down OpenClaw permissions" for step in steps)
    step = next(step for step in steps if step["label"] == "Lock down OpenClaw permissions")
    assert "chmod 700 .openclaw" in step["command"]
    assert "chmod 600 .openclaw/openclaw.json" in step["command"]


def test_docker_compose_env_translates_container_paths_back_to_host(mock_profile, tmp_path, monkeypatch):
    installer = DynamicInstaller("openclaw", mock_profile, [], options={"confirm": False})
    installer.install_dir = Path("/app/installed/openclaw")

    host_root = tmp_path / "project"
    monkeypatch.setenv("HOST_PROJECT_ROOT", str(host_root))
    monkeypatch.setattr("armorer.installers.dynamic.os.path.exists", lambda p: p == "/.dockerenv")
    monkeypatch.setattr(
        "armorer.installers.dynamic.dotenv_values",
        lambda path: {
            "OPENCLAW_CONFIG_DIR": "./.openclaw",
            "OPENCLAW_WORKSPACE_DIR": "./workspace",
        },
    )

    env = installer._docker_compose_env()

    assert env["OPENCLAW_CONFIG_DIR"] == str(host_root / "installed" / "openclaw" / ".openclaw")
    assert env["OPENCLAW_WORKSPACE_DIR"] == str(host_root / "installed" / "openclaw" / "workspace")


@patch("armorer.installers.dynamic.subprocess.run")
def test_compose_run_uses_translated_env(mock_run, mock_profile, tmp_path, monkeypatch):
    installer = DynamicInstaller("openclaw", mock_profile, [], options={"confirm": False})
    installer.install_dir = Path("/app/installed/openclaw")

    host_root = tmp_path / "project"
    monkeypatch.setenv("HOST_PROJECT_ROOT", str(host_root))
    monkeypatch.setattr("armorer.installers.dynamic.os.path.exists", lambda p: p == "/.dockerenv")
    monkeypatch.setattr(
        "armorer.installers.dynamic.dotenv_values",
        lambda path: {"OPENCLAW_WORKSPACE_DIR": "./workspace"},
    )
    mock_run.return_value = MagicMock(returncode=0, stdout="", stderr="")

    installer._compose_run(["config"], capture_output=True, text=True)

    called_env = mock_run.call_args.kwargs["env"]
    assert called_env["OPENCLAW_WORKSPACE_DIR"] == str(host_root / "installed" / "openclaw" / "workspace")


def test_verify_run_commands_skips_execution_probe_for_interactive_shortcuts(mock_profile):
    installer = DynamicInstaller("openclaw", mock_profile, [], options={"confirm": False})
    installer._compose_run = MagicMock()

    commands = [
        {
            "label": "Setup (configure)",
            "service": "openclaw-cli",
            "command": "configure",
        }
    ]

    verified = installer._verify_run_commands(commands)

    assert verified == commands
    installer._compose_run.assert_not_called()


def test_verify_run_commands_keeps_command_when_help_probe_times_out(mock_profile):
    installer = DynamicInstaller("openclaw", mock_profile, [], options={"confirm": False})
    installer._compose_run = MagicMock(
        side_effect=[
            MagicMock(returncode=1, stdout="", stderr=""),
            subprocess.TimeoutExpired(cmd=["docker", "compose"], timeout=20),
        ]
    )

    commands = [
        {
            "label": "Status",
            "service": "openclaw-cli",
            "command": "status",
        }
    ]

    verified = installer._verify_run_commands(commands)

    assert verified == commands
    assert installer._compose_run.call_count == 2
