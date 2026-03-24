"""FastAPI app for Armorer self-hosted UI."""

from __future__ import annotations

from fastapi import Depends, FastAPI, HTTPException, Query

from armorer.cli.core_lifecycle import ensure_armorer_core
from armorer.config import ConfigManager, resolve_armorer_config_dir
from armorer.core.response import _normalize_core_response
from armorer.messaging import InboxOutboxRelay
from armorer.messaging.bridge import build_local_cli_task_metadata
from armorer.tools import orchestrator
from armorer.web.auth import require_ui_token
from armorer.web.schemas import (
    ChatRequest,
    InstallActionRequest,
    OpenClawSetupApplyRequest,
    OpenClawChatRequest,
    RunActionRequest,
    SettingsUpdateRequest,
    UninstallActionRequest,
)
from armorer.web.services import (
    alerts_summary,
    apply_openclaw_setup,
    installed_agents_summary,
    openclaw_setup_summary,
    openclaw_chat_history,
    read_recent_jobs,
    reveal_secret_value,
    runtime_events_summary,
    run_openclaw_chat_turn,
    sanitize_job_payload,
    settings_summary,
    sync_telegram_setup,
    update_settings,
    status_summary,
    supported_agents_summary,
)


app = FastAPI(title="Armorer UI API", version="0.1.0")


@app.get("/api/status")
def get_status() -> dict:
    return status_summary()


@app.get("/api/alerts")
def get_alerts(
    limit: int = Query(default=50, ge=1, le=200),
    sort: str = Query(default="criticality"),
    status: str = Query(default=""),
    agent: str = Query(default=""),
) -> dict:
    return alerts_summary(limit=limit, sort=sort, status=status, agent=agent)


@app.get("/api/runtime-events")
def get_runtime_events(
    limit: int = Query(default=100, ge=1, le=500),
    agent: str = Query(default=""),
    event_type: str = Query(default=""),
) -> dict:
    return runtime_events_summary(limit=limit, agent=agent, event_type=event_type)


@app.get("/api/settings")
def get_settings() -> dict:
    return settings_summary()


@app.post("/api/settings", dependencies=[Depends(require_ui_token)])
def post_settings(req: SettingsUpdateRequest) -> dict:
    return update_settings(req.model_dump(exclude_none=True))


@app.get("/api/settings/secret", dependencies=[Depends(require_ui_token)])
def get_settings_secret(key: str = Query(min_length=1)) -> dict:
    return reveal_secret_value(key)


@app.post("/api/settings/telegram/sync", dependencies=[Depends(require_ui_token)])
def post_settings_telegram_sync() -> dict:
    payload = sync_telegram_setup()
    if payload.get("ok") is False:
        raise HTTPException(status_code=400, detail=payload.get("message", "Failed to sync Telegram setup."))
    return payload


@app.get("/api/agents/supported")
def get_supported_agents() -> dict:
    return supported_agents_summary()


@app.get("/api/agents/installed")
def get_installed_agents() -> dict:
    return installed_agents_summary()


@app.get("/api/openclaw/setup", dependencies=[Depends(require_ui_token)])
def get_openclaw_setup(agent: str = Query(min_length=1)) -> dict:
    payload = openclaw_setup_summary(agent)
    if not payload.get("ok"):
        raise HTTPException(status_code=404, detail=payload.get("message", "OpenClaw setup context not found"))
    return payload


@app.post("/api/openclaw/setup", dependencies=[Depends(require_ui_token)])
def post_openclaw_setup(req: OpenClawSetupApplyRequest, agent: str = Query(min_length=1)) -> dict:
    payload = apply_openclaw_setup(agent, req.model_dump(exclude_none=True))
    if payload.get("ok") is False:
        raise HTTPException(status_code=400, detail=payload.get("message", "Failed to apply OpenClaw setup"))
    return payload


@app.get("/api/jobs")
def get_jobs(limit: int = 30) -> dict:
    return {"ok": True, "jobs": read_recent_jobs(limit=limit)}


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str) -> dict:
    payload = orchestrator.get_job_status(job_id)
    if not payload.get("ok"):
        raise HTTPException(status_code=404, detail=payload.get("message", "Job not found"))
    return sanitize_job_payload(payload)


@app.post("/api/actions/install", dependencies=[Depends(require_ui_token)])
def post_install(req: InstallActionRequest) -> dict:
    return orchestrator.start_install_agent_job(
        agent=req.agent,
        alias=req.alias,
        skip_scan=bool(req.skipScan),
    )


@app.post("/api/actions/run", dependencies=[Depends(require_ui_token)])
def post_run(req: RunActionRequest) -> dict:
    return orchestrator.start_run_agent_job(
        agent=req.agent,
        mode=req.mode,
        command=req.command,
    )


@app.post("/api/actions/uninstall", dependencies=[Depends(require_ui_token)])
def post_uninstall(req: UninstallActionRequest) -> dict:
    return orchestrator.start_uninstall_agent_job(
        agent=req.agent,
        force=bool(req.force),
    )


@app.post("/api/chat", dependencies=[Depends(require_ui_token)])
def post_chat(req: ChatRequest) -> dict:
    ensure_armorer_core()
    config_dir = resolve_armorer_config_dir()
    cm = ConfigManager()
    relay = InboxOutboxRelay(
        config_dir=config_dir,
        signing_key=cm.get_key("ARMORER_TASK_SIGNING_KEY"),
    )
    metadata = build_local_cli_task_metadata()
    session_id = str(req.sessionId or "").strip()
    if session_id:
        metadata["channel_id"] = f"web:{session_id}"
    task_id = relay.submit_task(prompt=req.prompt, source="cli", metadata=metadata)
    result = relay.wait_for_response(task_id, timeout=300, poll_interval=0.5, include_ui_hints=False)
    raw_payload = result.get("raw", {}).get("response") if isinstance(result.get("raw"), dict) else {"message": result.get("message", "")}
    payload = _normalize_core_response(raw_payload)
    payload["ok"] = True
    payload["task_id"] = task_id
    if result.get("timed_out"):
        payload["timed_out"] = True
    return payload


@app.get("/api/openclaw/chat/history", dependencies=[Depends(require_ui_token)])
def get_openclaw_chat_history(
    session_id: str = Query(alias="sessionId", min_length=1),
    limit: int = Query(default=60, ge=1, le=200),
) -> dict:
    return openclaw_chat_history(session_id=session_id, limit=limit)


@app.post("/api/openclaw/chat", dependencies=[Depends(require_ui_token)])
def post_openclaw_chat(req: OpenClawChatRequest) -> dict:
    return run_openclaw_chat_turn(prompt=req.prompt, session_id=req.sessionId)
