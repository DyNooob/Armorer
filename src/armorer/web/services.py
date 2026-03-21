"""Data/service helpers used by Armorer web API endpoints."""

from __future__ import annotations

import json
import os
import re
import subprocess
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
    # region agent log
    try:
        _logp = Path(__file__).resolve().parents[3] / ".cursor" / "debug-047d00.log"
        _line = json.dumps(
            {
                "sessionId": "047d00",
                "runId": "ui-setup-gate",
                "hypothesisId": "H3",
                "location": "services.py:status_summary",
                "message": "status computed",
                "data": {
                    "provider": provider,
                    "model_present": bool(model),
                },
                "timestamp": int(__import__("time").time() * 1000),
            },
            ensure_ascii=False,
        )
        with open(_logp, "a", encoding="utf-8") as _f:
            _f.write(_line + "\n")
    except Exception:
        pass
    # endregion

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


def _load_guard_settings(config_dir: Path) -> dict[str, Any]:
    settings_path = config_dir / "guard_settings.json"
    try:
        if settings_path.exists():
            parsed = json.loads(settings_path.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                return parsed
    except Exception:
        pass
    return {}


def _setting_value(value: Any) -> Any:
    if value is None:
        return ""
    if isinstance(value, (str, int, float, bool, list, dict)):
        return value
    return str(value)


def settings_summary() -> dict[str, Any]:
    cm = ConfigManager()
    env_file_settings = cm.load_env()
    vault = cm._load_vault()

    non_secret_keys = set(env_file_settings.keys())
    non_secret_keys.update(
        key
        for key, value in os.environ.items()
        if value
        and not cm.is_secret(key)
        and (
            key.startswith("ARMORER_")
            or key in {"MODEL_PROVIDER", "Armorer_MODEL", "LANGFUSE_ENABLED", "LANGFUSE_BASE_URL", "OLLAMA_BASE_URL"}
        )
    )

    non_secret = []
    for key in sorted(non_secret_keys):
        value = cm.get_key(key)
        source = "env_file" if key in env_file_settings else "environment"
        non_secret.append(
            {
                "key": key,
                "value": _setting_value(value),
                "source": source,
            }
        )

    secret_keys = set(vault.get("secrets", {}).keys())
    secret_keys.update(
        key
        for key, value in os.environ.items()
        if value
        and cm.is_secret(key)
        and (
            key.startswith("ARMORER_")
            or key.endswith("_API_KEY")
            or key in {"TELEGRAM_BOT_TOKEN", "LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY"}
        )
    )

    secrets = []
    for key in sorted(secret_keys):
        meta = vault.get("keys", {}).get(key, {})
        source = "vault" if key in vault.get("secrets", {}) else "environment"
        configured = bool(cm.get_key(key))
        secrets.append(
            {
                "key": key,
                "configured": configured,
                "source": source,
                "description": str(meta.get("description") or "").strip(),
                "aliases": [str(alias or "").strip() for alias in meta.get("aliases", []) if str(alias or "").strip()],
            }
        )

    return {
        "ok": True,
        "config_dir": str(cm.CONFIG_DIR),
        "env_path": str(cm.env_path),
        "vault_path": str(cm.VAULT_FILE),
        "non_secret_settings": non_secret,
        "secret_settings": secrets,
        "guard_settings": _load_guard_settings(Path(cm.CONFIG_DIR)),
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


def _openclaw_dashboard_url(install_path: str) -> str:
    env_path = Path(str(install_path or "").strip()) / ".env"
    if not env_path.exists():
        return ""
    try:
        raw = env_path.read_text(encoding="utf-8")
    except Exception:
        return ""
    values: dict[str, str] = {}
    for line in raw.splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip()
    port = str(values.get("OPENCLAW_GATEWAY_PORT") or "").strip()
    if not port.isdigit():
        return ""
    return f"http://127.0.0.1:{port}/"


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
                "dashboard_url": _openclaw_dashboard_url(a.install_path) if str(a.agent_id or a.name).strip().lower() == "openclaw" else "",
            }
            for a in apps
        ],
    }


def _openclaw_install_dir() -> Path:
    install_dir = Path.cwd() / "installed" / "openclaw"
    if not install_dir.exists():
        raise FileNotFoundError("OpenClaw install directory not found.")
    return install_dir


def _openclaw_sessions_dir() -> Path:
    return _openclaw_install_dir() / ".openclaw" / "agents" / "main" / "sessions"


def _strip_final_tags(text: str) -> str:
    return re.sub(r"</?final>", "", text, flags=re.IGNORECASE).strip()


def _extract_openclaw_message_text(entry: dict[str, Any]) -> str:
    message = entry.get("message")
    if not isinstance(message, dict):
        return ""
    content = message.get("content")
    if not isinstance(content, list):
        return ""
    parts: list[str] = []
    for item in content:
        if not isinstance(item, dict):
            continue
        if str(item.get("type") or "").strip().lower() != "text":
            continue
        text = str(item.get("text") or "").strip()
        if text:
            parts.append(text)
    return _strip_final_tags("\n".join(parts).strip())


def openclaw_chat_history(session_id: str, limit: int = 60) -> dict[str, Any]:
    normalized_session = str(session_id or "").strip()
    if not normalized_session:
        raise ValueError("session_id is required")
    transcript_path = _openclaw_sessions_dir() / f"{normalized_session}.jsonl"
    if not transcript_path.exists():
        return {"ok": True, "session_id": normalized_session, "messages": []}

    messages: list[dict[str, Any]] = []
    for raw_line in transcript_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        try:
            entry = json.loads(line)
        except Exception:
            continue
        if not isinstance(entry, dict):
            continue
        if str(entry.get("type") or "").strip().lower() != "message":
            continue
        text = _extract_openclaw_message_text(entry)
        if not text:
            continue
        message = entry.get("message")
        role = str(message.get("role") or "").strip().lower() if isinstance(message, dict) else ""
        messages.append(
            {
                "role": role if role in {"user", "assistant", "system"} else "assistant",
                "text": text,
                "timestamp": entry.get("timestamp"),
            }
        )
    trimmed = messages[-max(1, min(int(limit), 500)) :]
    return {"ok": True, "session_id": normalized_session, "messages": trimmed}


def run_openclaw_chat_turn(prompt: str, session_id: str) -> dict[str, Any]:
    normalized_prompt = str(prompt or "").strip()
    normalized_session = str(session_id or "").strip()
    if not normalized_prompt:
        raise ValueError("prompt is required")
    if not normalized_session:
        raise ValueError("session_id is required")

    completed = subprocess.run(
        [
            "docker",
            "compose",
            "-f",
            "docker-compose.yml",
            "exec",
            "-T",
            "openclaw-gateway",
            "node",
            "dist/index.js",
            "agent",
            "--message",
            normalized_prompt,
            "--session-id",
            normalized_session,
            "--json",
        ],
        cwd=str(_openclaw_install_dir()),
        capture_output=True,
        text=True,
        timeout=180,
        check=False,
    )
    if completed.returncode != 0:
        detail = (completed.stderr or completed.stdout or "OpenClaw chat command failed.").strip()
        raise RuntimeError(detail)

    stdout = str(completed.stdout or "").strip()
    json_start = stdout.find("{")
    if json_start < 0:
        raise RuntimeError("OpenClaw chat command returned non-JSON output.")
    payload = json.loads(stdout[json_start:])
    result = payload.get("result") if isinstance(payload, dict) else {}
    payloads = result.get("payloads") if isinstance(result, dict) else []
    reply_text = ""
    if isinstance(payloads, list):
        for item in payloads:
            if not isinstance(item, dict):
                continue
            text = str(item.get("text") or "").strip()
            if text:
                reply_text = text
                break

    history = openclaw_chat_history(normalized_session, limit=60)
    return {
        "ok": True,
        "session_id": normalized_session,
        "message": reply_text,
        "raw": payload,
        "history": history.get("messages", []),
    }
