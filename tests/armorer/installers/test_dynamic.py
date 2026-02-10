import pytest
import subprocess
from unittest.mock import MagicMock, patch
from pathlib import Path
from armorer.installers.dynamic import DynamicInstaller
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
