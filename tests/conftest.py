import sys
import pytest
import unittest
from unittest.mock import MagicMock

@pytest.fixture(autouse=True)
def mock_agent_backend(monkeypatch):
    """Mocks the OpenAI Agents Agent class for tests that construct BaseAgent."""
    mock_agent_instance = MagicMock()

    try:
        import agents
        monkeypatch.setattr("agents.Agent", MagicMock(return_value=mock_agent_instance))
    except ImportError:
        pass

    return mock_agent_instance

@pytest.fixture
def mock_config_manager():
    """Mocks ConfigManager to prevent keyring/env access during tests."""
    with unittest.mock.patch("armorer.config.ConfigManager") as MockConfig:
        yield MockConfig
