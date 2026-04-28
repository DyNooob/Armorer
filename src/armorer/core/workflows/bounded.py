from __future__ import annotations

import json
import re
from typing import Any

from armorer.agent import BaseAgent
from armorer.core.eval_models import VerificationResult, WorkflowPlan
from armorer.core.evaluators import run_verifier
from armorer.core.response import _normalize_core_response


def _is_max_turns_error(exc: Exception) -> bool:
    return "max turns" in str(exc).lower()


def _max_turns_payload(stage: str) -> dict[str, Any]:
    return {
        "message": (
            "I hit Armorer's workflow turn budget while trying to handle this safely, "
            f"so I stopped during {stage} instead of continuing to loop. "
            "I did not make any changes. Please retry the request as one concrete Armorer action, "
            "for example: install Chromium in the OpenClaw runtime."
        ),
        "status": "needs_rephrase",
    }


def _deterministic_workflow_plan(prompt: str) -> WorkflowPlan:
    text = str(prompt or "").strip()
    lowered = text.lower()
    execution_mode = "async" if re.search(r"\b(install|uninstall|rebuild|restart|run|start|stop|update|upgrade)\b", lowered) else "sync"
    return WorkflowPlan(
        route="execute",
        task_brief=(
            f"Handle exactly this Armorer workflow request: {text}\n"
            "Use Armorer-owned runtime/configuration tools. Do not start unrelated setup flows. "
            "If the request references another app's conversation or runtime, inspect only the minimum relevant state needed to act safely."
        ),
        execution_mode=execution_mode,
        acceptance_criteria=[
            "The response states the concrete action taken or the precise blocker.",
            "The response includes observed evidence from Armorer state, logs, jobs, or runtime checks.",
            "No upstream app repository is modified unless it is explicitly Armorer-owned.",
        ],
    )


def execute_bounded_workflow(
    *,
    task_id: str,
    prompt: str,
    verification_ledger: list[dict[str, Any]],
    tools: list[Any],
) -> dict[str, Any]:
    plan = _deterministic_workflow_plan(prompt)

    executor = BaseAgent()
    executor.init_agent(
        system_prompt=(
            "You are Armorer's workflow executor. "
            "Carry out the bounded task using Armorer-managed tools first. "
            "Complete one concrete action only; do not split the request into setup wizards or unrelated installs. "
            "Use at most four tool calls before returning a concrete result, a tracked background job, or a precise blocker. "
            "For installing a dependency into an existing app runtime, do not call install_agent; inspect or use Armorer runtime/app tools instead. "
            "Never modify an upstream app repository that Armorer does not own. "
            "If you start a background job, include a track_job ui_action and a non-empty message."
        ),
        session_id=f"armorer-core-{task_id}-workflow-executor",
        agent_name="armorer:core:workflow-executor",
        tools=tools,
        max_turns=10,
    )
    try:
        executor_response = _normalize_core_response(
            executor.run(user_input=plan.task_brief or prompt)
        )
    except Exception as exc:
        if _is_max_turns_error(exc):
            return _max_turns_payload("workflow execution")
        raise

    try:
        verification = run_verifier(
            task_id=task_id,
            user_prompt=prompt,
            task_brief=plan.task_brief or prompt,
            acceptance_criteria=list(plan.acceptance_criteria or []),
            executor_response=executor_response,
            verification_ledger=verification_ledger,
        )
    except Exception:
        if (
            plan.execution_mode == "async"
            and isinstance(executor_response.get("ui_action"), dict)
            and str(executor_response["ui_action"].get("type") or "").strip().lower() == "track_job"
        ):
            return executor_response
        raise

    if verification.passed:
        payload = dict(executor_response)
        if str(verification.user_message or "").strip():
            payload["message"] = str(verification.user_message).strip()
        return payload

    if verification.retryable:
        retry_feedback = (
            f"Your previous response did not satisfy the task.\n"
            f"Failed criteria: {json.dumps(verification.failed_criteria)}\n"
            f"Evidence: {json.dumps(verification.evidence)}\n"
            "Fix the gaps and provide a concrete result."
        )
        try:
            executor_response = _normalize_core_response(
                executor.run(user_input=f"{plan.task_brief or prompt}\n\n{retry_feedback}")
            )
        except Exception as exc:
            if _is_max_turns_error(exc):
                return _max_turns_payload("workflow retry")
            raise
        verification = run_verifier(
            task_id=task_id,
            user_prompt=prompt,
            task_brief=plan.task_brief or prompt,
            acceptance_criteria=list(plan.acceptance_criteria or []),
            executor_response=executor_response,
            verification_ledger=verification_ledger,
        )
        if verification.passed:
            payload = dict(executor_response)
            if str(verification.user_message or "").strip():
                payload["message"] = str(verification.user_message).strip()
            return payload

    payload = dict(executor_response)
    if str(verification.user_message or "").strip():
        payload["message"] = str(verification.user_message).strip()
    return payload
