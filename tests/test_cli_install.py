import pytest
from typer.testing import CliRunner
from armorer.main import app
from unittest.mock import patch, MagicMock
from armorer.registry import AppMetadata

runner = CliRunner()

@patch("armorer.main.subprocess.run")
@patch("armorer.installers.dynamic.DynamicInstaller")
@patch("armorer.scanner.VulnerabilityScanner")
@patch("armorer.main.ConfigManager", create=True)
@patch("armorer.main.AppRegistry", create=True)
@patch("armorer.main._ui_confirm")
def test_install_skip_scan(mock_confirm, mock_registry, mock_config, mock_scanner, mock_installer, mock_run):
    """Test that 'armorer install --skip-scan' works without NameError."""
    # Setup mocks
    mock_installer_instance = MagicMock()
    mock_installer.return_value = mock_installer_instance
    mock_installer_instance.install_dir = "/tmp/test"
    mock_installer_instance.app_name = "test-agent"
    
    # Run command with --skip-scan
    # We use --yes to avoid other interactive prompts
    result = runner.invoke(app, ["install", "https://github.com/user/repo.git", "--skip-scan", "--yes"])
    
    # Verify success
    assert result.exit_code == 0
    assert "installed successfully" in result.stdout
    
    # Verify scanner was NOT called
    mock_scanner.assert_not_called()
    # Verify installer WAS called
    mock_installer.assert_called()

@patch("armorer.main.subprocess.run")
@patch("armorer.installers.dynamic.DynamicInstaller")
@patch("armorer.scanner.VulnerabilityScanner")
@patch("armorer.main.ConfigManager", create=True)
@patch("armorer.main.AppRegistry", create=True)
@patch("armorer.main._ui_confirm")
def test_install_interactive_no_scan(mock_confirm, mock_registry, mock_config, mock_scanner, mock_installer, mock_run):
    """Test that answering 'No' to scan prompt works without NameError."""
    # Setup mocks
    mock_installer_instance = MagicMock()
    mock_installer.return_value = mock_installer_instance
    mock_installer_instance.install_dir = "/tmp/test"
    mock_installer_instance.app_name = "test-agent"
    
    # Mock confirm to say 'No' to scan
    mock_confirm.return_value = False
    
    # Run command (interactive mode)
    result = runner.invoke(app, ["install", "https://github.com/user/repo.git"])
    
    # Verify success
    assert result.exit_code == 0
    
    # Verify scanner was NOT called
    mock_scanner.assert_not_called()
    # Verify installer WAS called
    mock_installer.assert_called()


@patch("armorer.main._ensure_runtime_security_approvals")
@patch("armorer.main.AppRegistry", create=True)
@patch("armorer.main.ConfigManager", create=True)
@patch("armorer.main.subprocess.run")
def test_run_noninteractive_defaults_to_background(mock_run, mock_config, mock_registry, mock_approvals, tmp_path):
    install_dir = tmp_path / "installed" / "openclaw"
    install_dir.mkdir(parents=True)
    (install_dir / "docker-compose.yml").write_text(
        "services:\n  app:\n    image: alpine:3.20\n"
    )

    app_meta = AppMetadata(
        name="openclaw",
        agent_id="openclaw",
        install_path=str(install_dir),
    )
    mock_registry.return_value.get_app.return_value = app_meta
    mock_run.return_value = MagicMock(returncode=0, stdout="", stderr="")

    result = runner.invoke(app, ["run", "openclaw"])

    assert result.exit_code == 0
    assert "Non-interactive run detected; starting openclaw in background mode." in result.stdout
    assert "active in background" in result.stdout
    mock_run.assert_called_with(
        ["docker", "compose", "up", "-d"],
        cwd=install_dir,
        env=mock_run.call_args.kwargs["env"],
        capture_output=True,
        text=True,
        timeout=120,
    )
