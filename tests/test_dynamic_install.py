from unittest.mock import MagicMock, patch
import pytest
from armorer.installers.dynamic import DynamicInstaller
from armorer.profiles import RiskProfile, NetworkPolicy, FilesystemPolicy
from armorer.registry import AppRegistry, AppMetadata

@patch("armorer.installers.dynamic.SearchTool")
@patch("armorer.installers.dynamic.LLMAgent")
@patch("subprocess.run")
def test_dynamic_install_flow(mock_subprocess, mock_llm_class, mock_search_class, tmp_path):
    # Setup Mocks
    mock_search = MagicMock()
    mock_search.search.return_value = "Run docker run redis"
    mock_search_class.return_value = mock_search

    mock_llm = MagicMock()
    mock_llm.run.side_effect = [
        "Use official redis image.", # Research summary
        "version: '3'\nservices:\n  redis:\n    image: redis:alpine\n", # Plan (YAML)
        '{"env": null, "main": null, "monitor_targets": []}', # Discovery
        '[]' # Run Commands (Empty list)
    ]
    mock_llm_class.return_value = mock_llm

    # Mock subprocess.run to return successful for docker commands
    def sub_run_side_effect(cmd, **kwargs):
        m = MagicMock()
        m.returncode = 0
        m.stdout = ""
        m.stderr = ""
        return m
    mock_subprocess.side_effect = sub_run_side_effect

    # Setup Installer
    profile = RiskProfile("TEST", "Test Profile", NetworkPolicy.OPEN, FilesystemPolicy.NONE, False)
    
    # Use a temporary registry location
    with patch("armorer.registry.AppRegistry.REGISTRY_FILE", tmp_path / "registry.json"):
        installer = DynamicInstaller("test-redis", profile, [], options={"confirm": False})
        
        # Override install_dir to tmp_path
        installer.install_dir = tmp_path / "test-redis"
        
        # Execute
        installer.install()

        # Verify Search
        mock_search.search.assert_called_with("how to install test-redis using docker compose")
        
        # Verify LLM was utilized (at least once)
        assert mock_llm.run.called
        
        # Verify File Creation
        assert (tmp_path / "test-redis" / "docker-compose.yml").exists()
        
        # Verify Subprocess Execution (docker compose up)
        mock_subprocess.assert_called()
        
        # Verify Registry
        registry = AppRegistry()
        # Since we mocked the whole registry class behavior indirectly via file path, 
        # let's verify if the file was written to or if the method was called.
        # However, `AppRegistry` in `dynamic.py` is instantiated.
        # Let's inspect the `registry.json` content in tmp_path
        import json
        with open(tmp_path / "registry.json", "r") as f:
            data = json.load(f)
            assert "test-redis" in data
