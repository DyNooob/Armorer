import pytest
from unittest.mock import MagicMock, patch
from pydantic import BaseModel
from armorer.agent import BaseAgent as ArmorerAgent
from armorer.installers.dynamic import DeploymentPlan, AutoFix, RunCommand

class MockModel(BaseModel):
    test_field: str

def test_agent_structured_output_model():
    """Verify that ArmorerAgent.run returns a Pydantic object when structured_output_model is provided."""
    agent = ArmorerAgent()
    mock_agent = MagicMock()
    mock_result = MagicMock()
    mock_result.structured_output = MockModel(test_field="success")
    mock_agent.return_value = mock_result
    
    with patch.object(agent, "_persistent_agent", mock_agent):
        res = agent.run("test", structured_output_model=MockModel)
        assert isinstance(res, MockModel)
        assert res.test_field == "success"
        mock_agent.assert_called_once_with("test", structured_output_model=MockModel)

def test_deployment_plan_model():
    """Verify DeploymentPlan Pydantic model validation."""
    data = {
        "docker_compose": "version: '3'\nservices:\n  web: image: nginx",
        "run_commands": [
            {
                "label": "Test",
                "service": "web",
                "command": "echo hello",
                "description": "desc",
                "category": "setup"
            }
        ]
    }
    plan = DeploymentPlan(**data)
    assert plan.docker_compose == data["docker_compose"]
    assert len(plan.run_commands) == 1
    assert plan.run_commands[0].label == "Test"

def test_autofix_model():
    """Verify AutoFix Pydantic model validation."""
    data = {
        "diagnosis": "error found",
        "fix_type": "compose_edit",
        "compose_yml": "new yaml"
    }
    fix = AutoFix(**data)
    assert fix.diagnosis == "error found"
    assert fix.fix_type == "compose_edit"
    assert fix.compose_yml == "new yaml"
    assert fix.commands is None
