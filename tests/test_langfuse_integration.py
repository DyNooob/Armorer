"""Tests for optional Langfuse/OTEL integration in BaseAgent."""

from unittest.mock import MagicMock, patch, PropertyMock
import os
import pytest

from armorer.agent import BaseAgent


# ── Helpers ───────────────────────────────────────────────────────────────────

def _make_agent() -> BaseAgent:
    """Build a BaseAgent with mocked dependencies."""
    with patch("armorer.knowledge.KnowledgeBase"):
        agent = BaseAgent.__new__(BaseAgent)
        agent.provider = "openai"
        agent.model_name = "gpt-4o"
        agent._persistent_agent = None
        agent._telemetry = None
        agent.kb = MagicMock()
        return agent


# ── _setup_langfuse ──────────────────────────────────────────────────────────


@patch("armorer.config.ConfigManager")
def test_langfuse_disabled_by_default(mock_cm_class):
    """When LANGFUSE_ENABLED is not set, no OTEL env vars should be created."""
    mock_cm = MagicMock()
    mock_cm.get_key.return_value = None
    mock_cm_class.return_value = mock_cm

    agent = _make_agent()
    agent._setup_langfuse()

    assert agent._telemetry is False


@patch("armorer.config.ConfigManager")
def test_langfuse_skips_without_keys(mock_cm_class):
    """When enabled but keys are missing, should skip silently."""
    mock_cm = MagicMock()
    mock_cm.get_key.side_effect = lambda k: "true" if k == "LANGFUSE_ENABLED" else None
    mock_cm.find_vault_key.return_value = None
    mock_cm_class.return_value = mock_cm

    agent = _make_agent()
    agent._setup_langfuse()

    assert agent._telemetry is False


@patch("armorer.config.ConfigManager")
def test_langfuse_setup_with_keys(mock_cm_class):
    """Langfuse config should not break runtime in OpenAI Agents backend."""
    mock_cm = MagicMock()

    def get_key_side_effect(k):
        return {
            "LANGFUSE_ENABLED": "true",
            "LANGFUSE_BASE_URL": "https://test.langfuse.com",
        }.get(k)

    mock_cm.get_key.side_effect = get_key_side_effect
    mock_cm.find_vault_key.side_effect = lambda k: {
        "LANGFUSE_PUBLIC_KEY": "pk-test-123",
        "LANGFUSE_SECRET_KEY": "sk-test-456",
    }.get(k)
    mock_cm_class.return_value = mock_cm

    agent = _make_agent()

    with patch("agents.tracing.set_tracing_export_api_key") as mock_set_key:
        agent._setup_langfuse()
        assert agent._telemetry is False
        mock_set_key.assert_not_called()

    # Clean up env
    os.environ.pop("OTEL_EXPORTER_OTLP_ENDPOINT", None)
    os.environ.pop("OTEL_EXPORTER_OTLP_HEADERS", None)


def test_langfuse_idempotent():
    """Calling _setup_langfuse twice should not re-initialize."""
    agent = _make_agent()
    agent._telemetry = False

    agent._setup_langfuse()  # Should return immediately

    assert agent._telemetry is False


# ── get_agent with trace_attributes ──────────────────────────────────────────


@patch("armorer.agent.BaseAgent._create_model")
@patch("armorer.agent.BaseAgent._setup_langfuse")
@patch("armorer.agent.Agent")
def test_get_agent_no_trace_attrs_when_disabled(mock_agent_cls, mock_setup, mock_model):
    """get_agent returns a managed agent config without constructing runtime Agent."""
    mock_model.return_value = MagicMock()
    agent = _make_agent()

    managed = agent.get_agent("You are helpful.", trace_tags=["test"])

    assert managed is not None
    assert managed.system_prompt == "You are helpful."
    mock_agent_cls.assert_not_called()


@patch("armorer.agent.BaseAgent._create_model")
@patch("armorer.agent.BaseAgent._setup_langfuse")
@patch("armorer.agent.Agent")
def test_get_agent_trace_attrs_when_enabled(mock_agent_cls, mock_setup, mock_model):
    """Telemetry state should not affect managed-agent construction."""
    mock_model.return_value = MagicMock()
    agent = _make_agent()
    agent._telemetry = MagicMock()  # Simulate active telemetry

    managed = agent.get_agent("You are helpful.", trace_tags=["armorer-install"])

    assert managed is not None
    assert managed.name == "armorer-agent"
    mock_agent_cls.assert_not_called()
