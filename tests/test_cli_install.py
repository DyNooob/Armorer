import pytest
from typer.testing import CliRunner
from armorer.main import app
from unittest.mock import patch, MagicMock

runner = CliRunner()

@patch("armorer.main.subprocess.run")
@patch("armorer.installers.dynamic.DynamicInstaller")
@patch("armorer.scanner.VulnerabilityScanner")
@patch("armorer.main.ConfigManager", create=True)
@patch("armorer.main.AppRegistry", create=True)
@patch("questionary.confirm")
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
@patch("questionary.confirm")
def test_install_interactive_no_scan(mock_confirm, mock_registry, mock_config, mock_scanner, mock_installer, mock_run):
    """Test that answering 'No' to scan prompt works without NameError."""
    # Setup mocks
    mock_installer_instance = MagicMock()
    mock_installer.return_value = mock_installer_instance
    mock_installer_instance.install_dir = "/tmp/test"
    mock_installer_instance.app_name = "test-agent"
    
    # Mock confirm to say 'No' to scan
    mock_confirm.return_value.ask.return_value = False
    
    # Run command (interactive mode)
    result = runner.invoke(app, ["install", "https://github.com/user/repo.git"])
    
    # Verify success
    assert result.exit_code == 0
    
    # Verify scanner was NOT called
    mock_scanner.assert_not_called()
    # Verify installer WAS called
    mock_installer.assert_called()