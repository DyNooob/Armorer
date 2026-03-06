import pytest
import subprocess
from unittest.mock import MagicMock, patch
from pathlib import Path
from armorer.installers.dynamic import (
    DynamicInstaller,
    _looks_like_docker_storage_io_error,
    _looks_like_docker_desktop_mount_denied,
)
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


def test_harden_compose_yaml_dedupes_security_opts_and_caps(mock_profile):
    installer = DynamicInstaller("test", mock_profile, [])
    src = """
services:
  frontend:
    image: nginx:latest
    security_opt:
      - no-new-privileges:true
      - no-new-privileges:true
    cap_drop:
      - ALL
      - all
"""
    out = installer._harden_compose_yaml(src)
    assert out.count("no-new-privileges:true") == 1
    assert out.count("- ALL") == 1


def test_harden_compose_yaml_skips_security_on_extends_wrapper(mock_profile):
    installer = DynamicInstaller("test", mock_profile, [])
    src = """
services:
  wrapper:
    extends:
      file: ./docker-compose.base.yml
      service: wrapper
"""
    out = installer._harden_compose_yaml(src)
    assert "security_opt" not in out
    assert "cap_drop" not in out


def test_detects_docker_storage_io_errors():
    err = "failed to solve: Internal: error committing ... metadata_v2.db: input/output error"
    assert _looks_like_docker_storage_io_error(err) is True


def test_detects_docker_desktop_mount_denied_errors():
    err = (
        "Error response from daemon: Mounts denied: "
        "The path /app/installed/openclaw/.openclaw is not shared from the host and is not known to Docker."
    )
    assert _looks_like_docker_desktop_mount_denied(err) is True


def test_harden_compose_yaml_keeps_db_without_forced_non_root_user(mock_profile):
    installer = DynamicInstaller("test", mock_profile, [])
    src = """
services:
  db:
    image: supabase/postgres:15.1.1.78
"""
    out = installer._harden_compose_yaml(src)
    assert "user: 1000:1000" not in out
    assert "cap_drop" not in out
    assert "security_opt" not in out


def test_harden_compose_yaml_keeps_migrate_writable(mock_profile):
    installer = DynamicInstaller("test", mock_profile, [])
    src = """
services:
  migrate:
    image: ghcr.io/example/migrator:latest
"""
    out = installer._harden_compose_yaml(src)
    assert "read_only: true" not in out
    assert "user: 1000:1000" not in out


def test_harden_compose_yaml_keeps_clamav_without_runtime_restrictions(mock_profile):
    installer = DynamicInstaller("test", mock_profile, [])
    src = """
services:
  clamav:
    image: clamav/clamav:latest
"""
    out = installer._harden_compose_yaml(src)
    assert "user: 1000:1000" not in out
    assert "cap_drop" not in out


def test_harden_compose_yaml_keeps_bind_mount_service_without_forced_user(mock_profile):
    installer = DynamicInstaller("test", mock_profile, [])
    src = """
services:
  worker:
    image: python:3.12-slim
    volumes:
      - ./:/app
"""
    out = installer._harden_compose_yaml(src)
    assert "user: 1000:1000" not in out


def test_harden_compose_yaml_removes_stale_forced_user_for_bind_mount(mock_profile):
    installer = DynamicInstaller("test", mock_profile, [])
    src = """
services:
  worker:
    image: python:3.12-slim
    user: 1000:1000
    volumes:
      - ./:/app
"""
    out = installer._harden_compose_yaml(src)
    assert "user: 1000:1000" not in out
