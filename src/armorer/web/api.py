"""FastAPI app for Armorer self-hosted UI."""

from __future__ import annotations

from fastapi import Depends, FastAPI, HTTPException

from armorer.tools import orchestrator
from armorer.web.auth import require_ui_token
from armorer.web.schemas import InstallActionRequest, RunActionRequest, UninstallActionRequest
from armorer.web.services import (
    alerts_summary,
    installed_agents_summary,
    read_recent_jobs,
    sanitize_job_payload,
    status_summary,
    supported_agents_summary,
)


app = FastAPI(title="Armorer UI API", version="0.1.0")


@app.get("/api/status")
def get_status() -> dict:
    return status_summary()


@app.get("/api/alerts")
def get_alerts() -> dict:
    return alerts_summary()


@app.get("/api/agents/supported")
def get_supported_agents() -> dict:
    return supported_agents_summary()


@app.get("/api/agents/installed")
def get_installed_agents() -> dict:
    return installed_agents_summary()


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

