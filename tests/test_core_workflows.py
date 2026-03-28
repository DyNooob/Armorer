import json
from unittest.mock import MagicMock, patch

from armorer.core import ArmorerCoreHandler
from armorer.core.router_models import ExecutionMode, RouteDecision


def test_workflow_mode_uses_orchestrator_executor_and_verifier(tmp_path):
    config_dir = tmp_path / ".armorer"
    config_dir.mkdir(exist_ok=True)
    for name in ("inbox", "outbox", "status"):
        (config_dir / name).mkdir()

    orchestrator = MagicMock()
    executor = MagicMock()
    verifier = MagicMock()
    agent_side_effect = [orchestrator, executor, verifier]

    orchestrator.run.return_value = {
        "route": "execute",
        "task_brief": "Install openclaw",
        "execution_mode": "async",
        "acceptance_criteria": ["A background install job is started and trackable."],
    }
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

    assert orchestrator.run.call_args.kwargs["user_input"] == [{"role": "user", "content": "install openclaw"}]
    assert "install openclaw" in executor.run.call_args.kwargs["user_input"].lower()
    assert "track_job" in executor.init_agent.call_args.kwargs["system_prompt"]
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

    orchestrator = MagicMock()
    executor = MagicMock()
    verifier = MagicMock()
    agent_side_effect = [orchestrator, executor]

    orchestrator.run.return_value = {
        "route": "execute",
        "task_brief": "Check whether openclaw is running",
        "execution_mode": "sync",
        "acceptance_criteria": ["Return a concrete verified status for openclaw."],
    }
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
