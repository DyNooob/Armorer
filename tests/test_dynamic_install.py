from unittest.mock import MagicMock, patch, ANY
import pytest
from armorer.installers.dynamic import DynamicInstaller
from armorer.profiles import RiskProfile, NetworkPolicy, FilesystemPolicy
from armorer.registry import AppRegistry, AppMetadata
from armorer.installers.schemas import DeploymentPlan, ExecutionResult
from armorer.agent_sdk import Status

from armorer.installers.schemas import DeploymentPlan, ExecutionResult, AppStructure

@patch("armorer.knowledge.KnowledgeBase")
@patch("armorer.installers.dynamic.SearchTool")
@patch("armorer.installers.dynamic.ArmorerAgent")
@patch("armorer.installers.graph.BaseAgent")
@patch("subprocess.run")
def test_dynamic_install_flow(mock_subprocess, mock_graph_agent, mock_dynamic_agent, mock_search_class, mock_kb_class, tmp_path):
    mock_kb = MagicMock()
    mock_kb.get.return_value = ""
    mock_kb_class.return_value = mock_kb
    # Setup Mocks
    mock_search = MagicMock()
    mock_search.search.return_value = "Run docker run redis"
    mock_search_class.return_value = mock_search

    mock_agent_instance = MagicMock()
    
    # DeploymentPlan for the planner
    plan = DeploymentPlan(
        docker_compose="version: '3'\nservices:\n  redis:\n    image: redis:alpine\n",
        intent_checklist=["Setup redis"]
    )
    
    # AppStructure for discovery
    app_struct = AppStructure(
        env=".env",
        main=None,
        monitor_targets=[]
    )
    
    # ExecutionResult for the triage/stabilizer
    exec_res = ExecutionResult(success=True, message="Installed successfully")
    
    # Mock execute calls for the graph nodes
    mock_agent_instance.execute.side_effect = [
        "Repository map", # 1. repo_mapper
        plan,             # 2. compose_planner
        plan,             # 3. hardening_reviewer
        exec_res,         # 5. triage (first attempt success)
    ]
    
    # Mock run calls for DynamicInstaller methods (like discovery)
    mock_agent_instance.run.side_effect = [
        app_struct,       # 4. discovery (inside _register)
    ]
    
    # Both patches should return the same mock instance
    mock_graph_agent.return_value = mock_agent_instance
    mock_dynamic_agent.return_value = mock_agent_instance




    # Mock subprocess.run to return successful for docker commands
    def sub_run_side_effect(cmd, **kwargs):
        m = MagicMock()
        m.returncode = 0
        m.stdout = ""
        m.stderr = ""
        # Simulate successful config and pull
        return m
    mock_subprocess.side_effect = sub_run_side_effect

    # Setup Installer
    profile = RiskProfile("TEST", "Test Profile", NetworkPolicy.OPEN, FilesystemPolicy.NONE, False)
    
    # Use a temporary registry location
    with patch("armorer.registry.AppRegistry.REGISTRY_FILE", tmp_path / "registry.json"):
        installer = DynamicInstaller("test-redis", profile, [], options={"confirm": False})
        
        # Override install_dir to tmp_path
        installer.install_dir = tmp_path / "test-redis"
        installer.install_dir.mkdir(parents=True, exist_ok=True) # Ensure it exists for markers
        
        # Execute
        installer.install()

        # Verify Armorer was utilized
        assert mock_agent_instance.execute.called
        
        # Verify File Creation
        assert (tmp_path / "test-redis" / "docker-compose.yml").exists()
        
        # Verify Subprocess Execution
        mock_subprocess.assert_called()
        
        # Verify Registry
        import json
        with open(tmp_path / "registry.json", "r") as f:
            data = json.load(f)
            assert "test-redis" in data

