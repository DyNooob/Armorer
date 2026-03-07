import pytest
import subprocess
from unittest.mock import MagicMock, patch
from pathlib import Path
from armorer.installers.dynamic import DynamicInstaller
from armorer.registry import AppMetadata
from armorer.profiles import RiskProfile, NetworkPolicy, FilesystemPolicy

@pytest.fixture
def mock_profile():
    return RiskProfile(
        name="TEST_PROFILE",
        description="Test",
        network_policy=NetworkPolicy.OPEN,
        filesystem_policy=FilesystemPolicy.SCOPED
    )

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
    mock_run.return_value = MagicMock(returncode=0)
    installer._ensure_docker_running()
    mock_run.assert_called_with(
        ["docker", "info"],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL
    )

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
