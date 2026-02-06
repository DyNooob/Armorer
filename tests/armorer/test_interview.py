from unittest.mock import patch, MagicMock
from armorer.interview import assess_risk
from armorer.profiles import NetworkPolicy

def test_agent_interview_logic(mock_strands_agent):
    # Setup Mock Agent response
    mock_strands_agent.chat.side_effect = [
        "What is the primary use case?", 
        '{"profile": "SCOPED_WRITE", "reasoning": "Coding tasks.", "network_needed": true}'
    ]
    
    # Mock User Input
    with patch('armorer.interview.Prompt.ask') as mock_ask:
        mock_ask.return_value = "I need it for coding tasks."
        
        profile = assess_risk("openclaw")
        
        assert profile.name == "SCOPED_WRITE"
        assert profile.network_policy == NetworkPolicy.OPEN
        # Verify prompts were asked
        assert mock_ask.call_count > 0
