from armorer.agent import BaseAgent, file_read
from armorer.agent_sdk import filter_tools_by_category, get_tool_metadata, group_tools_by_category, tool_name
from armorer.tools.memory_tools import list_durable_memory
from armorer.tools.interaction import redact_secret, update_app_metadata
from armorer.tools.runtime_state_tools import get_dashboard_urls, get_runtime_access_snapshot


def test_tool_metadata_is_attached():
    meta = get_tool_metadata(get_runtime_access_snapshot)
    assert meta is not None
    assert meta.category == "runtime_state"
    assert meta.safe_for_retrieval is True


def test_filter_tools_by_category_selects_expected_tools():
    tools = [get_runtime_access_snapshot, get_dashboard_urls, list_durable_memory, file_read]
    filtered = filter_tools_by_category(tools, "runtime_state", "memory")
    names = {tool_name(tool) for tool in filtered}
    assert "get_runtime_access_snapshot" in names
    assert "get_dashboard_urls" in names
    assert "list_durable_memory" in names
    assert "file_read" not in names


def test_group_tools_by_category_groups_tools():
    grouped = group_tools_by_category([get_runtime_access_snapshot, list_durable_memory, file_read])
    assert "runtime_state" in grouped
    assert "memory" in grouped
    assert "system_io" in grouped


def test_interaction_tools_are_metadata_tagged():
    assert get_tool_metadata(update_app_metadata).category == "interaction"
    assert get_tool_metadata(redact_secret).category == "interaction"


def test_specialist_agent_tool_is_metadata_tagged():
    agent = BaseAgent(provider="openai", model_name="gpt-4o-mini")
    tool_obj = agent.create_agent_tool(
        system_prompt="Answer runtime access questions from live state.",
        tool_name="runtime_access_specialist",
        tool_description="Resolve runtime access questions.",
        tools=[get_runtime_access_snapshot],
    )
    meta = get_tool_metadata(tool_obj)
    assert meta is not None
    assert meta.category == "specialist"
