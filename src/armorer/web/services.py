"""Data/service helpers used by Armorer web API endpoints."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from armorer.catalog import all_known_agents
from armorer.cli import common as cli_common
from armorer.cli.core_lifecycle import list_running_host_core_pids, list_running_telegram_gateway_pids
from armorer.config import ConfigManager
from armorer.registry import AppRegistry


_SECRET_PATTERNS = (
    re.compile(r"(api[_-]?key\s*[=:]\s*)([^\s,;]+)", re.IGNORECASE),
    re.compile(r"(token\s*[=:]\s*)([^\s,;]+)", re.IGNORECASE),
    re.compile(r"(secret\s*[=:]\s*)([^\s,;]+)", re.IGNORECASE),
    re.compile(r"(password\s*[=:]\s*)([^\s,;]+)", re.IGNORECASE),
)


def _redact_text(text: str) -> str:
    out = str(text or "")
    for patt in _SECRET_PATTERNS:
        out = patt.sub(r"\1***REDACTED***", out)
    return out


def sanitize_job_payload(payload: dict[str, Any]) -> dict[str, Any]:
    safe = dict(payload)
    if isinstance(safe.get("message"), str):
        safe["message"] = _redact_text(safe["message"])
    if isinstance(safe.get("recent_output"), list):
        safe["recent_output"] = [_redact_text(str(line)) for line in safe["recent_output"][-80:]]
    result = safe.get("result")
    if isinstance(result, dict):
        result_copy = dict(result)
        if isinstance(result_copy.get("stdout_tail"), str):
            result_copy["stdout_tail"] = _redact_text(result_copy["stdout_tail"])
        safe["result"] = result_copy
    return safe


def read_recent_jobs(limit: int = 30) -> list[dict[str, Any]]:
    jobs_dir = Path.home() / ".armorer" / "jobs"
    if not jobs_dir.exists():
        return []
    out: list[dict[str, Any]] = []
    paths = sorted(jobs_dir.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
    for path in paths[: max(1, int(limit))]:
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        if not isinstance(raw, dict):
            continue
        out.append(
            sanitize_job_payload(
                {
                    "job_id": raw.get("job_id", path.stem),
                    "type": raw.get("type", ""),
                    "status": raw.get("status", ""),
                    "phase": raw.get("phase", ""),
                    "message": raw.get("message", ""),
                    "updated_at": raw.get("updated_at"),
                    "started_at": raw.get("started_at"),
                    "heartbeat_at": raw.get("heartbeat_at"),
                }
            )
        )
    return out


def status_summary() -> dict[str, Any]:
    cm = ConfigManager()
    provider = (cm.get_key("MODEL_PROVIDER") or "").strip().lower()
    model = (cm.get_key("Armorer_MODEL") or "").strip()

    key_map = {
        "openai": "OPENAI_API_KEY",
        "anthropic": "ANTHROPIC_API_KEY",
        "gemini": "GEMINI_API_KEY",
        "openrouter": "OPENROUTER_API_KEY",
        "bedrock": "BEDROCK_API_KEY",
    }
    needed = key_map.get(provider, "")
    has_key = True if not needed else bool((cm.get_key(needed) or "").strip())

    docker_enabled = cli_common.probe_docker_daemon(detail_limit=80) is None
    core_running = bool(list_running_host_core_pids())
    tg_running = bool(list_running_telegram_gateway_pids())

    return {
        "ok": True,
        "runtime_mode": "docker-enabled" if docker_enabled else "local-only",
        "llm": {
            "provider": provider,
            "model": model,
            "configured": bool(provider),
            "credential_present": has_key,
            "required_key": needed,
        },
        "core_running": core_running,
        "telegram_gateway_running": tg_running,
    }


def alerts_summary() -> dict[str, Any]:
    config_dir = cli_common.armorer_config_dir()
    settings_path = config_dir / "guard_settings.json"
    cache_path = config_dir / "guard_alert_cache.json"

    settings: dict[str, Any] = {}
    try:
        if settings_path.exists():
            parsed = json.loads(settings_path.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                settings = parsed
    except Exception:
        settings = {}

    recent_count = 0
    latest_at = None
    try:
        if cache_path.exists():
            parsed = json.loads(cache_path.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                for _k, ts in parsed.items():
                    try:
                        fts = float(ts)
                    except Exception:
                        continue
                    recent_count += 1
                    latest_at = fts if latest_at is None else max(latest_at, fts)
    except Exception:
        pass

    return {
        "ok": True,
        "alerting_enabled": bool(settings.get("alerting_enabled", True)),
        "proactive_security_enabled": bool(settings.get("proactive_security_enabled", False)),
        "telegram_alert_chat_id": str(settings.get("telegram_alert_chat_id") or "").strip(),
        "telegram_admin_chat_ids": list(settings.get("telegram_admin_chat_ids", []) or []),
        "telegram_admin_user_ids": list(settings.get("telegram_admin_user_ids", []) or []),
        "telegram_allow_unconfigured_admins": bool(settings.get("telegram_allow_unconfigured_admins", False)),
        "recent_alert_count": recent_count,
        "latest_alert_at": latest_at,
    }


def supported_agents_summary() -> dict[str, Any]:
    agents = all_known_agents()
    return {
        "ok": True,
        "count": len(agents),
        "agents": [
            {
                "id": a.id,
                "aliases": list(a.aliases or []),
                "repo_url": a.repo_url,
                "compose_subdir": a.compose_subdir,
                "startup_services": list(a.startup_services or []),
                "playbook": a.playbook,
            }
            for a in agents
        ],
    }


def installed_agents_summary() -> dict[str, Any]:
    reg = AppRegistry()
    apps = reg.list_apps()
    return {
        "ok": True,
        "count": len(apps),
        "agents": [
            {
                "alias": a.name,
                "agent_id": a.agent_id or a.name,
                "install_path": a.install_path,
                "description": a.description,
                "run_commands": list(a.run_commands or []),
                "channels_enabled": list(a.channels_enabled or []),
                "skills_enabled": list(a.skills_enabled or []),
            }
            for a in apps
        ],
    }

