import sys
import pytest
import unittest
from unittest.mock import MagicMock

@pytest.fixture(autouse=True)
def mock_strands_agent(monkeypatch):
    """Mocks the Strands Agent class for all tests."""
    mock_agent_instance = MagicMock()
    # Default behavior for chat
    mock_agent_instance.return_value = '{"profile": "SCOPED_WRITE", "reasoning": "Default mock response", "network_needed": true}'
    
    # Use monkeypatch to mock the class in the strands module
    # We only do this if strands is actually imported
    try:
        import strands
        monkeypatch.setattr("strands.Agent", MagicMock(return_value=mock_agent_instance))
    except ImportError:
        pass
    
    return mock_agent_instance

@pytest.fixture
def mock_config_manager():
    """Mocks ConfigManager to prevent keyring/env access during tests."""
    with unittest.mock.patch("armorer.config.ConfigManager") as MockConfig:
        yield MockConfig
