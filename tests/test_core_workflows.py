import json
from unittest.mock import MagicMock, patch

from armorer.core import ArmorerCoreHandler
from armorer.core.router_models import ExecutionMode, RouteDecision


def test_new_chat_request_does_not_start_parser_confirmation_preflights(tmp_path):
    config_dir = tmp_path / ".armorer"
    config_dir.mkdir(exist_ok=True)
    for name in ("inbox", "outbox", "status"):
        (config_dir / name).mkdir()

    prompt = "can you install chromium on my openclaw. look at its conversation to understand what i want to do"
    handler = ArmorerCoreHandler(config_dir)
    with patch.object(handler, "_focus_mode_preflight", return_value=(prompt, None)), patch.object(
        handler, "_handle_telegram_setup_flow", return_value=(prompt, None)
    ), patch.object(handler, "_handle_openclaw_setup_flow", return_value=(prompt, None)), patch.object(
        handler, "_setup_security_preflight", side_effect=AssertionError("setup security preflight should not initiate")
    ), patch.object(
        handler, "_secure_decision_preflight", side_effect=AssertionError("secure decision preflight should not initiate")
    ), patch.object(handler, "_route_execution_mode", side_effect=RuntimeError("routed")) as route:
        task_path = config_dir / "inbox" / "task.json"
        task_path.write_text(json.dumps({"id": "task-1", "prompt": prompt, "source": "cli"}))
        handler._process_inbox_task(str(task_path))

    route.assert_called_once()
    result = json.loads((config_dir / "outbox" / "task-1.json").read_text())
    payload = json.loads(result["response"])
    assert "routed" in payload["message"]


def test_workflow_mode_uses_deterministic_plan_executor_and_verifier(tmp_path):
    config_dir = tmp_path / ".armorer"
    config_dir.mkdir(exist_ok=True)
    for name in ("inbox", "outbox", "status"):
        (config_dir / name).mkdir()

    executor = MagicMock()
    verifier = MagicMock()
    agent_side_effect = [executor]

    executor.run.return_value = {
        "message": "Installing openclaw...",
        "ui_action": {
            "type": "track_job",
            "job_id": "job-123",
            "message": "Installing openclaw...",
        },
    }
    verifier.run.return_value = {
        "passed": True,
        "user_message": "Installing openclaw... Started in the background.",
        "evidence": ["Job job-123 exists and is trackable."],
        "retryable": False,
    }

    with patch("armorer.core.workflows.bounded.BaseAgent", side_effect=agent_side_effect), patch(
        "armorer.core.evaluators.BaseAgent", side_effect=[verifier]
    ):
        handler = ArmorerCoreHandler(config_dir)
        with patch.object(handler, "_focus_mode_preflight", return_value=("install openclaw", None)), patch.object(
            handler, "_handle_telegram_setup_flow", return_value=("install openclaw", None)
        ), patch.object(
            handler, "_handle_openclaw_setup_flow", return_value=("install openclaw", None)
        ), patch.object(
            handler, "_setup_security_preflight", return_value=("install openclaw", None)
        ), patch.object(
            handler, "_secure_decision_preflight", return_value=("install openclaw", None)
        ), patch.object(handler, "_route_execution_mode") as route:
            route.return_value = RouteDecision(
                mode=ExecutionMode.WORKFLOW,
                reason="Bounded install task.",
                confidence=0.91,
                required_tool_groups=["runtime_state", "lifecycle", "setup"],
            )

            task_path = config_dir / "inbox" / "task.json"
            task_path.write_text(json.dumps({"id": "task-1", "prompt": "install openclaw", "source": "cli"}))
            handler._process_inbox_task(str(task_path))

    assert "install openclaw" in executor.run.call_args.kwargs["user_input"].lower()
    assert "handle exactly this armorer workflow request" in executor.run.call_args.kwargs["user_input"].lower()
    assert executor.init_agent.call_args.kwargs["max_turns"] == 10
    assert "track_job" in executor.init_agent.call_args.kwargs["system_prompt"]
    assert "at most four tool calls" in executor.init_agent.call_args.kwargs["system_prompt"]
    assert "Do not trust executor claims" in verifier.init_agent.call_args.kwargs["system_prompt"]
    assert verifier.run.call_args.kwargs["structured_output_model"].__name__ == "VerificationResult"

    result = json.loads((config_dir / "outbox" / "task-1.json").read_text())
    payload = json.loads(result["response"])
    assert "background" in payload["message"].lower()
    assert payload["ui_action"]["type"] == "track_job"


def test_workflow_mode_retries_executor_once_when_verifier_rejects(tmp_path):
    config_dir = tmp_path / ".armorer"
    config_dir.mkdir(exist_ok=True)
    for name in ("inbox", "outbox", "status"):
        (config_dir / name).mkdir()

    executor = MagicMock()
    verifier = MagicMock()
    agent_side_effect = [executor]

    executor.run.side_effect = [
        {"message": "I'll take a closer look:"},
        {"message": "OpenClaw is running."},
    ]
    verifier.run.side_effect = [
        {
            "passed": False,
            "user_message": "The previous reply did not answer the request.",
            "failed_criteria": ["No concrete result was provided."],
            "evidence": ["Observed executor reply was only a lead-in and did not include a status result."],
            "retryable": True,
        },
        {
            "passed": True,
            "user_message": "OpenClaw is running.",
            "evidence": ["Observed a running status check."],
            "retryable": False,
        },
    ]

    with patch("armorer.core.workflows.bounded.BaseAgent", side_effect=agent_side_effect), patch(
        "armorer.core.evaluators.BaseAgent", side_effect=[verifier, verifier]
    ):
        handler = ArmorerCoreHandler(config_dir)
        with patch.object(handler, "_focus_mode_preflight", return_value=("is openclaw running?", None)), patch.object(
            handler, "_handle_telegram_setup_flow", return_value=("is openclaw running?", None)
        ), patch.object(
            handler, "_handle_openclaw_setup_flow", return_value=("is openclaw running?", None)
        ), patch.object(
            handler, "_setup_security_preflight", return_value=("is openclaw running?", None)
        ), patch.object(
            handler, "_secure_decision_preflight", return_value=("is openclaw running?", None)
        ), patch.object(handler, "_route_execution_mode") as route:
            route.return_value = RouteDecision(
                mode=ExecutionMode.WORKFLOW,
                reason="Bounded status task.",
                confidence=0.91,
                required_tool_groups=["runtime_state"],
            )

            task_path = config_dir / "inbox" / "task.json"
            task_path.write_text(json.dumps({"id": "task-1", "prompt": "is openclaw running?", "source": "cli"}))
            handler._process_inbox_task(str(task_path))

    assert executor.run.call_count == 2
    retry_input = executor.run.call_args_list[1].kwargs["user_input"]
    assert "no concrete result was provided" in retry_input.lower()

    result = json.loads((config_dir / "outbox" / "task-1.json").read_text())
    payload = json.loads(result["response"])
    assert payload["message"] == "OpenClaw is running."


def test_workflow_mode_returns_controlled_message_when_executor_hits_turn_budget(tmp_path):
    config_dir = tmp_path / ".armorer"
    config_dir.mkdir(exist_ok=True)
    for name in ("inbox", "outbox", "status"):
        (config_dir / name).mkdir()

    prompt = "can you install chromium on my openclaw. look at its conversation to understand what i want to do"
    executor = MagicMock()
    agent_side_effect = [executor]
    executor.run.side_effect = RuntimeError("Max turns (10) exceeded")

    with patch("armorer.core.workflows.bounded.BaseAgent", side_effect=agent_side_effect):
        handler = ArmorerCoreHandler(config_dir)
        with patch.object(handler, "_focus_mode_preflight", return_value=(prompt, None)), patch.object(
            handler, "_handle_telegram_setup_flow", return_value=(prompt, None)
        ), patch.object(
            handler, "_handle_openclaw_setup_flow", return_value=(prompt, None)
        ), patch.object(
            handler, "_setup_security_preflight", return_value=(prompt, None)
        ), patch.object(
            handler, "_secure_decision_preflight", return_value=(prompt, None)
        ), patch.object(handler, "_route_execution_mode") as route:
            route.return_value = RouteDecision(
                mode=ExecutionMode.WORKFLOW,
                reason="Bounded install task.",
                confidence=0.91,
                required_tool_groups=["runtime_state", "lifecycle", "setup"],
            )

            task_path = config_dir / "inbox" / "task.json"
            task_path.write_text(json.dumps({"id": "task-1", "prompt": prompt, "source": "cli"}))
            handler._process_inbox_task(str(task_path))

    assert executor.run.call_count == 1
    result = json.loads((config_dir / "outbox" / "task-1.json").read_text())
    payload = json.loads(result["response"])
    assert payload["status"] == "needs_rephrase"
    assert "workflow turn budget" in payload["message"].lower()
    assert "did not make any changes" in payload["message"].lower()
