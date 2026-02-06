import sys
import pytest
import sys
import pytest
import unittest
from unittest.mock import MagicMock

# Mock strands dependencies BEFORE importing armorer modules
# This is critical because 'strands' might not be installed in the test env or we want to isolate it.
sys.modules["strands"] = MagicMock()
sys.modules["strands.models"] = MagicMock()
sys.modules["strands.handlers"] = MagicMock()

@pytest.fixture(autouse=True)
def mock_strands_agent():
    """Mocks the Strands Agent class for all tests."""
    mock_agent_instance = MagicMock()
    # Default behavior for chat, can be overridden in specific tests
    mock_agent_instance.chat.return_value = '{"profile": "SCOPED_WRITE", "reasoning": "Default mock response", "network_needed": true}'
    
    # Assign to the mocked module
    sys.modules["strands"].Agent.return_value = mock_agent_instance
    return mock_agent_instance

@pytest.fixture
def mock_config_manager():
    """Mocks ConfigManager to prevent keyring/env access during tests."""
    with unittest.mock.patch("armorer.config.ConfigManager") as MockConfig:
        yield MockConfig
