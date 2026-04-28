from armorer.core.execution_policy import deterministic_route
from armorer.core.router_models import ExecutionMode


def test_runtime_url_question_routes_to_retrieval():
    decision = deterministic_route("give me the url for openclaw dashboard")
    assert decision is not None
    assert decision.mode == ExecutionMode.RETRIEVAL
    assert "runtime_state" in decision.required_tool_groups


def test_setup_state_question_routes_to_retrieval():
    decision = deterministic_route("what is missing for openclaw setup")
    assert decision is not None
    assert decision.mode == ExecutionMode.RETRIEVAL
    assert "setup_state" in decision.required_tool_groups


def test_install_request_routes_to_workflow():
    decision = deterministic_route("install openclaw and configure telegram")
    assert decision is not None
    assert decision.mode == ExecutionMode.WORKFLOW


def test_setup_mutation_request_routes_to_workflow():
    decision = deterministic_route("add github skills to openclaw and use this GH_TOKEN")
    assert decision is not None
    assert decision.mode == ExecutionMode.WORKFLOW
    assert "setup" in decision.required_tool_groups


def test_debug_request_routes_to_agent():
    decision = deterministic_route("debug why openclaw keeps failing to start")
    assert decision is not None
    assert decision.mode == ExecutionMode.AGENT
