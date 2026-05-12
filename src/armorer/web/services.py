"""Data/service helpers used by Armorer web API endpoints."""

from __future__ import annotations

import json
import os
import re
import shlex
import sqlite3
import subprocess as _subprocess
import sys
import time
import uuid
from copy import deepcopy
from pathlib import Path
from threading import Event, Lock, Thread
from typing import Any
from urllib.parse import quote, urlparse
from urllib.error import HTTPError
from urllib.request import urlopen


class _SubprocessProxy:
    run = staticmethod(_subprocess.run)
    check_output = staticmethod(_subprocess.check_output)
    TimeoutExpired = _subprocess.TimeoutExpired


subprocess = _SubprocessProxy()

from armorer import db as armorer_db
from armorer.catalog import all_known_agents
from armorer.cli import common as cli_common
from armorer.cli.core_lifecycle import (
    list_running_host_core_pids,
    list_running_telegram_gateway_pids,
    restart_telegram_gateway_process,
)
from armorer.cli.model_catalog import CURATED_MODELS, DEFAULT_MODELS, get_latest_models, verify_provider_connection
from armorer.cli.telegram_admin import load_recent_telegram_targets_cache
from armorer.config import ConfigManager
from armorer.core.telegram_setup import _discover_targets_from_updates, _recommended_ids_from_targets
from armorer.messaging.telegram import TelegramGateway
from armorer.messaging.telegram import escape_markdown_v2
from armorer.registry import AppRegistry
from armorer.security.conversation_guard import ConversationGuard
from armorer.tools.app_setup import apply_openclaw_config, get_openclaw_setup_context, set_openclaw_secret
from armorer.apps.openclaw import (
    approve_openclaw_browser_device_pairing,
    cancel_provider_auth_session,
    discover_openclaw_pairing_requests,
    load_openclaw_instance_config,
    provider_auth_session_status,
    seed_openclaw_telegram_allowlist,
    start_provider_auth_session,
    submit_provider_auth_input,
    verify_openclaw_channels,
)
from armorer.apps.openclaw.config_adapter import OPENCLAW_PROVIDER_ENV_KEYS
from armorer.apps.openclaw.telegram_proxy import (
    TELEGRAM_CHANNEL_MODE_PROXY_WEBHOOK,
    build_openclaw_telegram_proxy_contract,
    build_openclaw_public_webhook_url,
    default_openclaw_internal_webhook_url,
    ensure_openclaw_telegram_webhook_secret,
    load_openclaw_telegram_proxy_contract,
    normalize_openclaw_telegram_channel_mode,
)

DEFAULT_OPENCLAW_TELEGRAM_INTERNAL_HOST = "openclaw-gateway"
DEFAULT_OPENCLAW_TELEGRAM_INTERNAL_PORT = 3000
DEFAULT_OPENCLAW_TELEGRAM_INTERNAL_PATH = "/api/telegram/webhook"
_OPENCLAW_WEB_GUARD: ConversationGuard | None = None
_OPENCLAW_WEB_GUARD_LOCK = Lock()
_OPENCLAW_GATEWAY_OPERATOR_SCOPES = [
    "operator.admin",
    "operator.read",
    "operator.write",
    "operator.approvals",
    "operator.pairing",
    "operator.talk.secrets",
]

from armorer.openclaw_config import resolve_openclaw_registered_install_path
try:
    from armorer.security.credential_capture import intercept_gateway_credential_submission
except ModuleNotFoundError:
    class _CredentialInterception:
        handled = False
        should_submit = True
        app_scope = ""
        key_name = ""
        credential_type = ""
        confidence = 0.0

    def intercept_gateway_credential_submission(*args: Any, **kwargs: Any) -> _CredentialInterception:
        return _CredentialInterception()
from armorer.tailscale import tailscale_host_is_local_machine, tailscale_serve_status_summary, tailscale_status_summary
from armorer.tools.orchestrator import list_agents_structured
from armorer.tools.orchestrator import reconcile_job_state
from armorer.tools.orchestrator import start_run_agent_job
from armorer.apps import host_process


_SECRET_PATTERNS = (
    re.compile(r"(api[_-]?key\s*[=:]\s*)([^\s,;]+)", re.IGNORECASE),
    re.compile(r"(token\s*[=:]\s*)([^\s,;]+)", re.IGNORECASE),
    re.compile(r"(secret\s*[=:]\s*)([^\s,;]+)", re.IGNORECASE),
    re.compile(r"(password\s*[=:]\s*)([^\s,;]+)", re.IGNORECASE),
)


def build_guard_notifier(config_manager: ConfigManager):
    def _notify(chat_id: str, text: str, reply_markup: dict[str, Any] | None = None) -> None:
        token = str(config_manager.get_armorer_telegram_bot_token() or "").strip()
        if not token or not chat_id:
            return
        gateway = TelegramGateway(bot_token=token)
        gateway.send_message(
            str(chat_id),
            escape_markdown_v2(text),
            reply_markup=reply_markup,
            parse_mode="MarkdownV2",
        )

    return _notify


def _openclaw_web_guard(config_dir: Path) -> ConversationGuard:
    """Reuse scanner state across Telegram turns instead of rewarming per request."""
    global _OPENCLAW_WEB_GUARD
    with _OPENCLAW_WEB_GUARD_LOCK:
        if _OPENCLAW_WEB_GUARD is None or _OPENCLAW_WEB_GUARD.config_dir != config_dir:
            _OPENCLAW_WEB_GUARD = ConversationGuard(config_dir=config_dir)
        return _OPENCLAW_WEB_GUARD


def _redact_text(text: str) -> str:
    out = str(text or "")
    for patt in _SECRET_PATTERNS:
        out = patt.sub(r"\1***REDACTED***", out)
    return out


def _read_env_file_values(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.exists():
        return values
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except Exception:
        return values
    for raw_line in lines:
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key:
            values[key] = value
    return values


def _openclaw_gateway_runtime(install_dir: Path) -> dict[str, str]:
    env_values = _read_env_file_values(install_dir / ".env")
    port = env_values.get("OPENCLAW_GATEWAY_PORT") or "18789"
    token = env_values.get("OPENCLAW_GATEWAY_TOKEN") or ""
    config_path = install_dir / ".openclaw" / "openclaw.json"
    try:
        cfg = json.loads(config_path.read_text(encoding="utf-8"))
    except Exception:
        cfg = {}
    if isinstance(cfg, dict):
        gateway = cfg.get("gateway")
        if isinstance(gateway, dict):
            auth = gateway.get("auth")
            if isinstance(auth, dict):
                token = str(auth.get("token") or token or "").strip()
            remote = gateway.get("remote")
            if isinstance(remote, dict):
                token = str(token or remote.get("token") or "").strip()
    return {
        "url": f"ws://127.0.0.1:{port}",
        "token": token,
    }


def _openclaw_explicit_session_key(session_id: str) -> str:
    normalized = str(session_id or "").strip()
    if normalized.startswith("agent:"):
        return normalized
    return f"agent:main:explicit:{normalized}"


def _base64_url(data: bytes) -> str:
    import base64

    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def _openclaw_gateway_device_auth(install_dir: Path, *, nonce: str, token: str) -> dict[str, Any] | None:
    identity_path = install_dir / ".openclaw" / "identity" / "device.json"
    try:
        identity = json.loads(identity_path.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(identity, dict):
        return None
    device_id = str(identity.get("deviceId") or "").strip()
    public_key_pem = str(identity.get("publicKeyPem") or "").strip()
    private_key_pem = str(identity.get("privateKeyPem") or "").strip()
    if not device_id or not public_key_pem or not private_key_pem:
        return None
    try:
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

        private_key = serialization.load_pem_private_key(private_key_pem.encode("utf-8"), password=None)
        public_key = serialization.load_pem_public_key(public_key_pem.encode("utf-8"))
        if not isinstance(private_key, Ed25519PrivateKey) or not isinstance(public_key, Ed25519PublicKey):
            return None
        public_raw = public_key.public_bytes(
            encoding=serialization.Encoding.Raw,
            format=serialization.PublicFormat.Raw,
        )
        signed_at_ms = int(time.time() * 1000)
        platform = sys.platform.lower()
        scopes_text = ",".join(_OPENCLAW_GATEWAY_OPERATOR_SCOPES)
        client_id = "gateway-client"
        client_mode = "backend"
        payload = "|".join(
            [
                "v3",
                device_id,
                client_id,
                client_mode,
                "operator",
                scopes_text,
                str(signed_at_ms),
                token,
                nonce,
                platform,
                "",
            ]
        )
        signature = private_key.sign(payload.encode("utf-8"))
        return {
            "id": device_id,
            "publicKey": _base64_url(public_raw),
            "signature": _base64_url(signature),
            "signedAt": signed_at_ms,
            "nonce": nonce,
        }
    except Exception:
        return None


def _openclaw_gateway_request(
    *,
    method: str,
    params: dict[str, Any] | None,
    timeout: float,
    expect_final: bool = False,
    install_dir: Path | None = None,
) -> dict[str, Any]:
    try:
        from websockets.sync.client import connect
    except Exception as exc:  # pragma: no cover - exercised by fallback path in minimal envs.
        raise RuntimeError(f"OpenClaw gateway client unavailable: {exc}") from exc

    install_dir = install_dir or _openclaw_install_dir()
    runtime = _openclaw_gateway_runtime(install_dir)
    token = runtime.get("token", "").strip()
    if not token:
        raise RuntimeError("OpenClaw gateway token is not configured.")
    url = runtime.get("url", "ws://127.0.0.1:18789")
    if not url.startswith("ws://127.0.0.1:") and not url.startswith("ws://localhost:"):
        raise RuntimeError("Refusing plaintext OpenClaw gateway access outside loopback.")

    deadline = time.monotonic() + max(1.0, float(timeout))

    def _remaining() -> float:
        return max(0.1, deadline - time.monotonic())

    def _recv_json(ws: Any) -> dict[str, Any]:
        raw = ws.recv(timeout=_remaining())
        if not isinstance(raw, str):
            raw = raw.decode("utf-8", errors="replace")
        parsed = json.loads(raw)
        if not isinstance(parsed, dict):
            raise RuntimeError("OpenClaw gateway returned an invalid frame.")
        return parsed

    with connect(
        url,
        open_timeout=min(10.0, _remaining()),
        max_size=25 * 1024 * 1024,
        ping_interval=None,
    ) as ws:
        nonce = ""
        while _remaining() > 0:
            frame = _recv_json(ws)
            if frame.get("type") == "event" and frame.get("event") == "connect.challenge":
                payload = frame.get("payload")
                if isinstance(payload, dict):
                    nonce = str(payload.get("nonce") or "").strip()
                break
        if not nonce:
            raise RuntimeError("OpenClaw gateway did not send a connect challenge.")

        connect_id = str(uuid.uuid4())
        # Armorer is the local control plane, not a user-facing OpenClaw device.
        # Use OpenClaw's trusted backend client path so Armorer-internal RPCs do
        # not require browser/CLI device pairing.
        connect_params: dict[str, Any] = {
            "minProtocol": 3,
            "maxProtocol": 3,
            "client": {
                "id": "gateway-client",
                "version": "armorer",
                "platform": sys.platform,
                "mode": "backend",
                "instanceId": str(uuid.uuid4()),
            },
            "caps": [],
            "role": "operator",
            "scopes": _OPENCLAW_GATEWAY_OPERATOR_SCOPES,
            "auth": {"token": token},
        }
        device_auth = _openclaw_gateway_device_auth(install_dir, nonce=nonce, token=token)
        if device_auth:
            connect_params["device"] = device_auth
        ws.send(
            json.dumps(
                {
                    "type": "req",
                    "id": connect_id,
                    "method": "connect",
                    "params": connect_params,
                }
            )
        )
        while _remaining() > 0:
            frame = _recv_json(ws)
            if frame.get("type") != "res" or frame.get("id") != connect_id:
                continue
            if not frame.get("ok"):
                err = frame.get("error") if isinstance(frame.get("error"), dict) else {}
                raise RuntimeError(str(err.get("message") or "OpenClaw gateway connect failed."))
            break
        else:
            raise RuntimeError("OpenClaw gateway connect timed out.")

        request_id = str(uuid.uuid4())
        ws.send(
            json.dumps(
                {
                    "type": "req",
                    "id": request_id,
                    "method": method,
                    "params": params or {},
                }
            )
        )
        while _remaining() > 0:
            frame = _recv_json(ws)
            if frame.get("type") != "res" or frame.get("id") != request_id:
                continue
            payload = frame.get("payload")
            if expect_final and isinstance(payload, dict) and payload.get("status") == "accepted":
                continue
            if frame.get("ok"):
                return payload if isinstance(payload, dict) else {"result": payload}
            err = frame.get("error") if isinstance(frame.get("error"), dict) else {}
            raise RuntimeError(str(err.get("message") or "OpenClaw gateway request failed."))
    raise RuntimeError("OpenClaw gateway request timed out.")


def _is_transient_openclaw_gateway_error(exc: Exception) -> bool:
    text = str(exc).strip().lower()
    return any(
        marker in text
        for marker in (
            "connection refused",
            "connection reset",
            "connection closed",
            "did not send a connect challenge",
            "connect timed out",
            "request timed out",
            "gateway request timed out",
            "timed out",
            "pairing required",
            "device is not approved",
        )
    )


def _run_openclaw_agent_via_gateway(
    prompt: str,
    session_id: str,
    *,
    install_dir: Path | None = None,
    timeout_seconds: int = 180,
) -> dict[str, Any]:
    deadline = time.monotonic() + max(1.0, float(timeout_seconds))
    last_exc: Exception | None = None
    idempotency_key = str(uuid.uuid4())
    while time.monotonic() < deadline:
        remaining = max(1, int(deadline - time.monotonic()))
        try:
            return _openclaw_gateway_request(
                method="agent",
                params={
                    "message": prompt,
                    "sessionId": session_id,
                    "sessionKey": _openclaw_explicit_session_key(session_id),
                    "thinking": "off",
                    "idempotencyKey": idempotency_key,
                    "timeout": remaining,
                },
                timeout=min(remaining, 60),
                expect_final=True,
                install_dir=install_dir,
            )
        except Exception as exc:
            last_exc = exc
            if not _is_transient_openclaw_gateway_error(exc):
                raise
            if time.monotonic() >= deadline:
                break
            time.sleep(2.0)
    raise RuntimeError(str(last_exc or "OpenClaw gateway request timed out."))


def sanitize_job_payload(payload: dict[str, Any]) -> dict[str, Any]:
    safe = dict(payload)
    if isinstance(safe.get("message"), str):
        safe["message"] = _redact_text(safe["message"])
    if isinstance(safe.get("command"), str):
        safe["command"] = _redact_text(safe["command"])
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
    primary = Path.home() / ".armorer" / "jobs"
    fallback = Path.home() / ".armorer" / "jobs-local"
    jobs_dir = primary if primary.exists() and os.access(primary, os.R_OK | os.X_OK) else fallback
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


def runtime_events_summary(*, limit: int = 100, agent: str = "", event_type: str = "") -> dict[str, Any]:
    config_dir = cli_common.armorer_config_dir()
    items = armorer_db.list_runtime_events(
        config_dir,
        limit=limit,
        agent=agent,
        event_type=event_type,
    )
    return {
        "ok": True,
        "items": items,
    }


def status_summary() -> dict[str, Any]:
    cm = ConfigManager()
    provider = (cm.get_key("MODEL_PROVIDER") or "").strip().lower()
    model = (cm.get_key("Armorer_MODEL") or "").strip()
    guard_settings = _load_guard_settings(Path(cm.CONFIG_DIR))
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
    core_running = core_service_running()
    tg_running = bool(list_running_telegram_gateway_pids())
    telegram_enabled = _bool_setting(cm.get_key("ARMORER_GATEWAY_TELEGRAM_ENABLED"), default=True)
    armorer_telegram_token = str(cm.get_armorer_telegram_bot_token() or "").strip()
    telegram_bot_token = bool(armorer_telegram_token)
    telegram_bot_identity = _telegram_bot_identity(armorer_telegram_token)
    telegram_alert_chat_id = str(guard_settings.get("telegram_alert_chat_id") or cm.get_key("TELEGRAM_ALERT_CHAT_ID") or "").strip()
    telegram_admin_chat_ids = list(guard_settings.get("telegram_admin_chat_ids", []) or _split_list(cm.get_key("ARMORER_TELEGRAM_ADMIN_CHAT_IDS")))
    telegram_admin_user_ids = list(guard_settings.get("telegram_admin_user_ids", []) or _split_list(cm.get_key("ARMORER_TELEGRAM_ADMIN_USER_IDS")))
    telegram_has_routing = bool(telegram_alert_chat_id or telegram_admin_chat_ids or telegram_admin_user_ids)
    telegram_setup_complete = bool(telegram_enabled and telegram_bot_token and telegram_has_routing)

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
        "telegram": {
            "enabled": telegram_enabled,
            "bot_token_configured": telegram_bot_token,
            "bot_handle": telegram_bot_identity.get("handle", ""),
            "bot_username": telegram_bot_identity.get("username", ""),
            "bot_name": telegram_bot_identity.get("name", ""),
            "routing_configured": telegram_has_routing,
            "setup_complete": telegram_setup_complete,
        },
    }


def core_service_running() -> bool:
    if list_running_host_core_pids():
        return True
    try:
        result = subprocess.run(
            [
                "docker",
                "ps",
                "--filter",
                "name=armorer-core",
                "--filter",
                "status=running",
                "--format",
                "{{.Names}}",
            ],
            capture_output=True,
            text=True,
            timeout=8,
        )
    except subprocess.TimeoutExpired:
        return False
    except Exception:
        return False
    if result.returncode != 0:
        return False
    names = [str(line or "").strip() for line in (result.stdout or "").splitlines()]
    return "armorer-core" in names


def _autoconfigure_telegram_from_recent_updates(
    *,
    cm: ConfigManager,
    guard_settings: dict[str, Any],
    token: str,
) -> bool:
    token = str(token or "").strip()
    if not token:
        return False

    existing_alert_chat_id = str(guard_settings.get("telegram_alert_chat_id") or cm.get_key("TELEGRAM_ALERT_CHAT_ID") or "").strip()
    existing_admin_chat_ids = list(guard_settings.get("telegram_admin_chat_ids", []) or _split_list(cm.get_key("ARMORER_TELEGRAM_ADMIN_CHAT_IDS")))
    existing_admin_user_ids = list(guard_settings.get("telegram_admin_user_ids", []) or _split_list(cm.get_key("ARMORER_TELEGRAM_ADMIN_USER_IDS")))
    if existing_alert_chat_id or existing_admin_chat_ids or existing_admin_user_ids:
        return True

    try:
        gateway = TelegramGateway(bot_token=token)
        targets = _discover_targets_from_updates(gateway)
    except Exception:
        targets = []
    if not targets:
        try:
            targets = load_recent_telegram_targets_cache()
        except Exception:
            targets = []

    admin_ids, alert_chat = _recommended_ids_from_targets(targets)
    if not admin_ids:
        return False

    csv = ",".join(admin_ids)
    cm.set_key("ARMORER_TELEGRAM_ADMIN_USER_IDS", csv)
    cm.set_key("ARMORER_TELEGRAM_ADMIN_CHAT_IDS", csv)
    cm.set_key("ARMORER_TELEGRAM_ALLOW_UNCONFIGURED_ADMINS", "false")
    guard_settings["telegram_admin_user_ids"] = list(admin_ids)
    guard_settings["telegram_admin_chat_ids"] = list(admin_ids)
    guard_settings["telegram_allow_unconfigured_admins"] = False
    if alert_chat:
        cm.set_key("TELEGRAM_ALERT_CHAT_ID", alert_chat)
        guard_settings["telegram_alert_chat_id"] = alert_chat
    return True


def _validate_telegram_bot_token(token: str) -> tuple[bool, str, dict[str, Any]]:
    token = str(token or "").strip()
    if not token:
        return False, "Telegram bot token is missing.", {}
    try:
        bot = TelegramGateway(bot_token=token).get_me()
    except Exception as exc:
        return False, f"Armorer could not verify that Telegram bot token. {exc}", {}


def _telegram_bot_identity(token: str) -> dict[str, str]:
    raw_token = str(token or "").strip()
    if not raw_token:
        return {}
    try:
        gateway = TelegramGateway(bot_token=raw_token)
        bot = gateway.get_me() or {}
        username = str(bot.get("username") or "").strip()
        first_name = str(bot.get("first_name") or "").strip()
        try:
            gateway.close()
        except Exception:
            pass
        payload: dict[str, str] = {}
        if username:
            payload["username"] = username
            payload["handle"] = f"@{username}"
        if first_name:
            payload["name"] = first_name
        return payload
    except Exception:
        return {}
    if not isinstance(bot, dict) or not bot.get("id"):
        return False, "Telegram accepted the request, but did not return valid bot details.", {}
    username = str(bot.get("username") or "").strip()
    display_name = str(bot.get("first_name") or username or "Telegram bot").strip()
    message = f"Connected to Telegram bot {display_name}."
    if username:
        message = f"Connected to Telegram bot @{username}."
    return True, message, bot


def alerts_summary(*, limit: int = 50, sort: str = "criticality", status: str = "", agent: str = "") -> dict[str, Any]:
    config_dir = cli_common.armorer_config_dir()
    settings_path = config_dir / "guard_settings.json"

    settings: dict[str, Any] = {}
    try:
        if settings_path.exists():
            parsed = json.loads(settings_path.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                settings = parsed
    except Exception:
        settings = {}

    db_summary = armorer_db.security_alerts_summary(config_dir)
    items = armorer_db.list_security_alerts(
        config_dir,
        limit=limit,
        sort=sort,
        status=status,
        agent=agent,
    )

    return {
        "ok": True,
        "alerting_enabled": bool(settings.get("alerting_enabled", True)),
        "proactive_security_enabled": bool(settings.get("proactive_security_enabled", False)),
        "telegram_alert_chat_id": str(settings.get("telegram_alert_chat_id") or "").strip(),
        "telegram_admin_chat_ids": list(settings.get("telegram_admin_chat_ids", []) or []),
        "telegram_admin_user_ids": list(settings.get("telegram_admin_user_ids", []) or []),
        "telegram_allow_unconfigured_admins": bool(settings.get("telegram_allow_unconfigured_admins", False)),
        "recent_alert_count": int(db_summary.get("open_alert_count", 0)),
        "latest_alert_at": db_summary.get("latest_alert_at"),
        "items": items,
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


def _bool_setting(value: Any, *, default: bool = False) -> bool:
    if value is None or value == "":
        return default
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() not in {"0", "false", "off", "no", ""}


def _split_list(value: Any) -> list[str]:
    if isinstance(value, list):
        raw = value
    else:
        raw = re.split(r"[\n,]+", str(value or ""))
    out: list[str] = []
    for item in raw:
        text = str(item or "").strip()
        if text and text not in out:
            out.append(text)
    return out


def _structured_settings_payload(cm: ConfigManager, non_secret: list[dict[str, Any]], secrets: list[dict[str, Any]], guard_settings: dict[str, Any]) -> dict[str, Any]:
    provider = str(cm.get_key("MODEL_PROVIDER") or "").strip().lower()
    model = str(cm.get_key("Armorer_MODEL") or "").strip()
    provider_key_map = {
        "openai": "OPENAI_API_KEY",
        "openai-codex": "OPENAI_API_KEY",
        "anthropic": "ANTHROPIC_API_KEY",
        "gemini": "GEMINI_API_KEY",
        "google": "GEMINI_API_KEY",
        "openrouter": "OPENROUTER_API_KEY",
        "bedrock": "BEDROCK_API_KEY",
        "groq": "GROQ_API_KEY",
        "xai": "XAI_API_KEY",
        "mistral": "MISTRAL_API_KEY",
        "together": "TOGETHER_API_KEY",
        "cerebras": "CEREBRAS_API_KEY",
        "minimax": "MINIMAX_API_KEY",
        "xiaomi": "XIAOMI_API_KEY",
        "custom": "CUSTOM_LLM_API_KEY",
    }
    required_key = provider_key_map.get(provider, "")
    model_choices = list(CURATED_MODELS.get(provider, []))
    default_model = str(DEFAULT_MODELS.get(provider) or "").strip()
    if model and model not in model_choices:
        model_choices.insert(0, model)
    if default_model and default_model not in model_choices:
        model_choices.append(default_model)
    provider_model_choices = {
        provider_name: list(CURATED_MODELS.get(provider_name, []))
        for provider_name in provider_key_map
    }
    provider_model_choices["ollama"] = list(CURATED_MODELS.get("ollama", []))
    provider_default_models = {
        provider_name: str(DEFAULT_MODELS.get(provider_name) or "").strip()
        for provider_name in {**provider_key_map, "ollama": None}
    }
    telegram_alert_chat_id = str(guard_settings.get("telegram_alert_chat_id") or cm.get_key("TELEGRAM_ALERT_CHAT_ID") or "").strip()
    telegram_admin_chat_ids = list(guard_settings.get("telegram_admin_chat_ids", []) or _split_list(cm.get_key("ARMORER_TELEGRAM_ADMIN_CHAT_IDS")))
    telegram_admin_user_ids = list(guard_settings.get("telegram_admin_user_ids", []) or _split_list(cm.get_key("ARMORER_TELEGRAM_ADMIN_USER_IDS")))
    telegram_allow_unconfigured_admins = bool(
        guard_settings.get(
            "telegram_allow_unconfigured_admins",
            _bool_setting(cm.get_key("ARMORER_TELEGRAM_ALLOW_UNCONFIGURED_ADMINS"), default=False),
        )
    )
    telegram_bot_identity = _telegram_bot_identity(str(cm.get_armorer_telegram_bot_token() or "").strip())
    telegram_shortcuts = _telegram_shortcuts_state(str(cm.get_armorer_telegram_bot_token() or "").strip())
    openclaw_apps = [
        app
        for app in AppRegistry().list_apps()
        if str(app.agent_id or app.name or "").strip().lower() == "openclaw"
    ]
    tailscale_section = None
    for app in openclaw_apps:
        install_dir = resolve_openclaw_registered_install_path(str(app.install_path or ""))
        current = load_openclaw_instance_config(
            install_dir,
            app.app_config_state if isinstance(app.app_config_state, dict) else {},
        )
        if str(current.access_mode or "local").strip().lower() == "remote_tailscale":
            tailscale_section = {
                "visible": True,
                **_openclaw_tailscale_state(current),
            }
            break

    return {
        "llm": {
            "provider": provider,
            "model": model,
            "ollama_base_url": cm.get_key("OLLAMA_BASE_URL") or "",
            "custom_base_url": cm.get_key("CUSTOM_LLM_BASE_URL") or "",
            "custom_api_format": cm.get_key("CUSTOM_LLM_API_FORMAT") or "openai",
            "required_key": required_key,
            "credential_present": bool(cm.get_key(required_key)) if required_key else True,
            "model_choices": model_choices,
            "provider_model_choices": provider_model_choices,
            "provider_default_models": provider_default_models,
            "credentials": {
                "OPENAI_API_KEY": bool(cm.get_key("OPENAI_API_KEY")),
                "ANTHROPIC_API_KEY": bool(cm.get_key("ANTHROPIC_API_KEY")),
                "GEMINI_API_KEY": bool(cm.get_key("GEMINI_API_KEY")),
                "OPENROUTER_API_KEY": bool(cm.get_key("OPENROUTER_API_KEY")),
                "BEDROCK_API_KEY": bool(cm.get_key("BEDROCK_API_KEY")),
                "GROQ_API_KEY": bool(cm.get_key("GROQ_API_KEY")),
                "XAI_API_KEY": bool(cm.get_key("XAI_API_KEY")),
                "MISTRAL_API_KEY": bool(cm.get_key("MISTRAL_API_KEY")),
                "TOGETHER_API_KEY": bool(cm.get_key("TOGETHER_API_KEY")),
                "CEREBRAS_API_KEY": bool(cm.get_key("CEREBRAS_API_KEY")),
                "MINIMAX_API_KEY": bool(cm.get_key("MINIMAX_API_KEY")),
                "XIAOMI_API_KEY": bool(cm.get_key("XIAOMI_API_KEY")),
                "CUSTOM_LLM_API_KEY": bool(cm.get_key("CUSTOM_LLM_API_KEY")),
            },
        },
        "daily_reports": {
            "enabled": _bool_setting(cm.get_key("ARMORER_DAILY_REPORT_ENABLED"), default=True),
            "time": cm.get_key("ARMORER_DAILY_REPORT_TIME") or "09:00",
            "window_hours": cm.get_key("ARMORER_DAILY_REPORT_WINDOW_HOURS") or "24",
        },
        "telemetry": {
            "collector_enabled": _bool_setting(cm.get_key("ARMORER_OTEL_COLLECTOR_ENABLED"), default=True),
            "collector_port": cm.get_key("ARMORER_OTEL_COLLECTOR_PORT") or "4318",
            "collector_image": cm.get_key("ARMORER_OTEL_COLLECTOR_IMAGE") or "otel/opentelemetry-collector-contrib:0.120.0",
            "endpoint": cm.get_key("ARMORER_OTEL_ENDPOINT") or "",
        },
        "telegram": {
            "gateway_enabled": _bool_setting(cm.get_key("ARMORER_GATEWAY_TELEGRAM_ENABLED"), default=True),
            "bot_token_configured": bool(cm.get_armorer_telegram_bot_token()),
            "bot_handle": telegram_bot_identity.get("handle", ""),
            "bot_username": telegram_bot_identity.get("username", ""),
            "bot_name": telegram_bot_identity.get("name", ""),
            "alert_chat_id": telegram_alert_chat_id,
            "admin_chat_ids": telegram_admin_chat_ids,
            "admin_user_ids": telegram_admin_user_ids,
            "allow_unconfigured_admins": telegram_allow_unconfigured_admins,
            "shortcut_commands": list(telegram_shortcuts.get("commands") or []),
            "shortcuts_synced": bool(telegram_shortcuts.get("synced")),
            "shortcuts_error": str(telegram_shortcuts.get("last_error") or "").strip(),
        },
        "security": {
            "guard_enabled": bool(guard_settings.get("guard_enabled", guard_settings.get("alerting_enabled", True))),
            "alerting_enabled": bool(guard_settings.get("alerting_enabled", True)),
            "proactive_security_enabled": bool(guard_settings.get("proactive_security_enabled", False)),
            "alert_confidence_threshold": guard_settings.get("alert_confidence_threshold", 0.0),
            "input_block_enabled": bool(guard_settings.get("input_block_enabled", True)),
            "input_block_confidence_threshold": guard_settings.get("input_block_confidence_threshold", 0.85),
            "block_on_flags": list(guard_settings.get("block_on_flags", []) or []),
            "disabled_alert_flags": list(guard_settings.get("disabled_alert_flags", []) or []),
            "input_scanners": dict(guard_settings.get("input_scanners", {}) or {}),
            "output_scanners": dict(guard_settings.get("output_scanners", {}) or {}),
        },
        "advanced": {
            "non_secret_settings": non_secret,
            "secret_settings": secrets,
        },
        "tailscale": tailscale_section,
    }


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
            or key in {"MODEL_PROVIDER", "Armorer_MODEL", "OLLAMA_BASE_URL", "CUSTOM_LLM_BASE_URL", "CUSTOM_LLM_API_FORMAT"}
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
            or key in {"TELEGRAM_BOT_TOKEN"}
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

    guard_settings = _load_guard_settings(Path(cm.CONFIG_DIR))
    return {
        "ok": True,
        "config_dir": str(cm.CONFIG_DIR),
        "env_path": str(cm.env_path),
        "vault_path": str(cm.VAULT_FILE),
        "non_secret_settings": non_secret,
        "secret_settings": secrets,
        "guard_settings": guard_settings,
        "sections": _structured_settings_payload(cm, non_secret, secrets, guard_settings),
    }


def reveal_secret_value(key: str) -> dict[str, Any]:
    cm = ConfigManager()
    normalized = str(key or "").strip()
    if not normalized:
        return {"ok": False, "message": "Secret key is required."}
    if not cm.is_secret(normalized):
        return {"ok": False, "message": f"{normalized} is not a secret setting."}
    value = str(cm.get_key(normalized) or "")
    return {
        "ok": True,
        "key": normalized,
        "configured": bool(value.strip()),
        "value": value,
    }


def verify_llm_connection(
    provider: str,
    model: str,
    api_key: str = "",
    base_url: str = "",
    api_format: str = "",
) -> dict[str, Any]:
    cm = ConfigManager()
    result = verify_provider_connection(
        str(provider or "").strip(),
        str(model or "").strip(),
        cm,
        api_key=str(api_key or "").strip(),
        base_url=str(base_url or "").strip(),
        api_format=str(api_format or "").strip(),
    )
    return {"ok": result["ok"] == "true", "message": result["message"]}


def fetch_provider_models(provider: str) -> dict[str, Any]:
    normalized = str(provider or "").strip().lower()
    cm = ConfigManager()
    return {"ok": True, "provider": normalized, "models": get_latest_models(normalized, cm)}


def update_settings(payload: dict[str, Any]) -> dict[str, Any]:
    cm = ConfigManager()
    config_dir = Path(cm.CONFIG_DIR)
    guard = ConversationGuard(config_dir)
    guard_settings = guard.get_guard_settings()

    llm = payload.get("llm")
    if isinstance(llm, dict):
        if "provider" in llm:
            cm.set_key("MODEL_PROVIDER", str(llm.get("provider") or "").strip().lower())
        if "model" in llm:
            cm.set_key("Armorer_MODEL", str(llm.get("model") or "").strip())
        if "ollama_base_url" in llm:
            cm.set_key("OLLAMA_BASE_URL", str(llm.get("ollama_base_url") or "").strip())
        if "custom_base_url" in llm:
            cm.set_key("CUSTOM_LLM_BASE_URL", str(llm.get("custom_base_url") or "").strip())
        if "custom_api_format" in llm:
            api_format = str(llm.get("custom_api_format") or "openai").strip().lower()
            cm.set_key("CUSTOM_LLM_API_FORMAT", api_format if api_format in {"openai", "anthropic"} else "openai")
        for key_name in (
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
            "GEMINI_API_KEY",
            "OPENROUTER_API_KEY",
            "BEDROCK_API_KEY",
            "GROQ_API_KEY",
            "XAI_API_KEY",
            "MISTRAL_API_KEY",
            "TOGETHER_API_KEY",
            "CEREBRAS_API_KEY",
            "MINIMAX_API_KEY",
            "XIAOMI_API_KEY",
            "CUSTOM_LLM_API_KEY",
        ):
            if key_name in llm:
                cm.set_key(key_name, str(llm.get(key_name) or "").strip())

    daily_reports = payload.get("daily_reports")
    if isinstance(daily_reports, dict):
        if "enabled" in daily_reports:
            cm.set_key("ARMORER_DAILY_REPORT_ENABLED", "true" if bool(daily_reports.get("enabled")) else "false")
        if "time" in daily_reports:
            cm.set_key("ARMORER_DAILY_REPORT_TIME", str(daily_reports.get("time") or "").strip())
        if "window_hours" in daily_reports:
            cm.set_key("ARMORER_DAILY_REPORT_WINDOW_HOURS", str(daily_reports.get("window_hours") or "").strip())

    telemetry = payload.get("telemetry")
    if isinstance(telemetry, dict):
        if "collector_enabled" in telemetry:
            cm.set_key("ARMORER_OTEL_COLLECTOR_ENABLED", "true" if bool(telemetry.get("collector_enabled")) else "false")
        if "collector_port" in telemetry:
            cm.set_key("ARMORER_OTEL_COLLECTOR_PORT", str(telemetry.get("collector_port") or "").strip())
        if "collector_image" in telemetry:
            cm.set_key("ARMORER_OTEL_COLLECTOR_IMAGE", str(telemetry.get("collector_image") or "").strip())
        if "endpoint" in telemetry:
            cm.set_key("ARMORER_OTEL_ENDPOINT", str(telemetry.get("endpoint") or "").strip())

    restart_gateway_requested = bool(payload.get("restartTelegramGateway"))
    telegram_restart_required = False
    validated_telegram_message = ""
    previous_telegram_enabled = _bool_setting(cm.get_key("ARMORER_GATEWAY_TELEGRAM_ENABLED"), default=True)
    previous_telegram_token = str(cm.get_armorer_telegram_bot_token() or "").strip()
    telegram = payload.get("telegram")
    if isinstance(telegram, dict):
        bot_token = ""
        if "gateway_enabled" in telegram:
            next_enabled = bool(telegram.get("gateway_enabled"))
            if next_enabled != previous_telegram_enabled:
                telegram_restart_required = True
            cm.set_key("ARMORER_GATEWAY_TELEGRAM_ENABLED", "true" if next_enabled else "false")
        if "bot_token" in telegram:
            bot_token = str(telegram.get("bot_token") or "").strip()
            if bot_token and bot_token != previous_telegram_token:
                valid_token, validated_telegram_message, _bot = _validate_telegram_bot_token(bot_token)
                if not valid_token:
                    return {"ok": False, "message": validated_telegram_message}
                telegram_restart_required = True
            cm.set_armorer_telegram_bot_token(bot_token)
        if "alert_chat_id" in telegram:
            alert_chat_id = str(telegram.get("alert_chat_id") or "").strip()
            cm.set_key("TELEGRAM_ALERT_CHAT_ID", alert_chat_id)
            guard_settings["telegram_alert_chat_id"] = alert_chat_id
        if "admin_chat_ids" in telegram:
            chat_ids = _split_list(telegram.get("admin_chat_ids"))
            cm.set_key("ARMORER_TELEGRAM_ADMIN_CHAT_IDS", ",".join(chat_ids))
            guard_settings["telegram_admin_chat_ids"] = chat_ids
        if "admin_user_ids" in telegram:
            user_ids = _split_list(telegram.get("admin_user_ids"))
            cm.set_key("ARMORER_TELEGRAM_ADMIN_USER_IDS", ",".join(user_ids))
            guard_settings["telegram_admin_user_ids"] = user_ids
        if "allow_unconfigured_admins" in telegram:
            allow = bool(telegram.get("allow_unconfigured_admins"))
            cm.set_key("ARMORER_TELEGRAM_ALLOW_UNCONFIGURED_ADMINS", "true" if allow else "false")
            guard_settings["telegram_allow_unconfigured_admins"] = allow
        if bot_token:
            _autoconfigure_telegram_from_recent_updates(cm=cm, guard_settings=guard_settings, token=bot_token)

    security = payload.get("security")
    if isinstance(security, dict):
        for key_name in (
            "guard_enabled",
            "alerting_enabled",
            "proactive_security_enabled",
            "alert_confidence_threshold",
            "input_block_enabled",
            "input_block_confidence_threshold",
            "block_on_flags",
            "disabled_alert_flags",
            "input_scanners",
            "output_scanners",
        ):
            if key_name in security:
                guard_settings[key_name] = security.get(key_name)

    guard.save_guard_settings(guard_settings)
    payload_out = settings_summary()
    if restart_gateway_requested and telegram_restart_required:
        restarted, message = restart_telegram_gateway_process()
        refreshed = settings_summary()
        if validated_telegram_message:
            refreshed["message"] = f"{validated_telegram_message} {message}"
        else:
            refreshed["message"] = message
        if not restarted:
            refreshed["ok"] = False
        return refreshed
    if telegram_restart_required:
        if validated_telegram_message:
            payload_out["message"] = f"{validated_telegram_message} Restart the Telegram gateway for the change to take effect."
        else:
            payload_out["message"] = "Telegram settings were saved. Restart the Telegram gateway for the change to take effect."
    return payload_out


def sync_telegram_setup() -> dict[str, Any]:
    cm = ConfigManager()
    guard = ConversationGuard(Path(cm.CONFIG_DIR))
    guard_settings = guard.get_guard_settings()
    token = str(cm.get_armorer_telegram_bot_token() or "").strip()
    if not token:
        return {
            "ok": False,
            "message": "Telegram bot token is not configured yet.",
        }
    configured = _autoconfigure_telegram_from_recent_updates(cm=cm, guard_settings=guard_settings, token=token)
    guard.save_guard_settings(guard_settings)
    payload = settings_summary()
    if configured:
        return payload
    try:
        bot_username = str(TelegramGateway(bot_token=token).get_me().get("username") or "").strip()
    except Exception:
        bot_username = ""
    message = "No recent Telegram messages were found for this bot yet."
    if bot_username:
        message = f"No recent Telegram messages were found for @{bot_username} yet."
    payload["message"] = message + " Send a direct message to that exact bot, then press Sync now again."
    return payload


def _telegram_shortcut_commands() -> list[dict[str, str]]:
    return [
        {"command": "urls", "description": "Show Armorer and agent URLs"},
        {"command": "status", "description": "Show Armorer and agent health"},
        {"command": "help", "description": "Show supported Telegram commands"},
    ]


def _telegram_shortcuts_state(token: str) -> dict[str, Any]:
    commands = _telegram_shortcut_commands()
    token = str(token or "").strip()
    if not token:
        return {
            "supported": True,
            "synced": False,
            "commands": commands,
            "last_error": "",
        }
    gateway = None
    try:
        gateway = TelegramGateway(bot_token=token)
        configured = gateway.get_my_commands()
        normalized = sorted(
            (
                {
                    "command": str(item.get("command") or "").strip(),
                    "description": str(item.get("description") or "").strip(),
                }
                for item in configured
            ),
            key=lambda item: item["command"],
        )
        expected = sorted(commands, key=lambda item: item["command"])
        return {
            "supported": True,
            "synced": normalized == expected,
            "commands": commands,
            "last_error": "",
        }
    except Exception as exc:
        return {
            "supported": True,
            "synced": False,
            "commands": commands,
            "last_error": f"Armorer could not check Telegram command shortcuts. {exc}",
        }
    finally:
        try:
            if gateway:
                gateway.close()
        except Exception:
            pass


def sync_telegram_shortcuts() -> dict[str, Any]:
    cm = ConfigManager()
    token = str(cm.get_armorer_telegram_bot_token() or "").strip()
    if not token:
        return {
            "ok": False,
            "message": "Telegram bot token is not configured yet.",
        }

    gateway = None
    try:
        gateway = TelegramGateway(bot_token=token)
        result = gateway.set_my_commands(_telegram_shortcut_commands())
        if not result.get("ok"):
            return {
                "ok": False,
                "message": "Armorer could not sync Telegram command shortcuts.",
            }
    except Exception as exc:
        return {
            "ok": False,
            "message": f"Armorer could not sync Telegram command shortcuts. {exc}",
        }
    finally:
        try:
            if gateway:
                gateway.close()
        except Exception:
            pass

    payload = settings_summary()
    payload["message"] = "Telegram command shortcuts synced."
    return payload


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
    root = Path(str(install_path or "").strip())
    env_path = root / ".env"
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
    base_url = f"http://127.0.0.1:{port}/"

    config_path = root / ".openclaw" / "openclaw.json"
    if not config_path.exists():
        return base_url
    try:
        config = json.loads(config_path.read_text(encoding="utf-8"))
    except Exception:
        return base_url
    gateway = config.get("gateway") if isinstance(config, dict) else {}
    if not isinstance(gateway, dict):
        return base_url
    auth = gateway.get("auth")
    if not isinstance(auth, dict):
        return base_url
    mode = str(auth.get("mode") or "").strip().lower()
    token = str(auth.get("token") or "").strip()
    if mode == "token" and token:
        return f"{base_url}#token={token}"
    return base_url


def _openclaw_tailscale_state(current: Any) -> dict[str, Any]:
    local_status = tailscale_status_summary()
    local_serve_status = tailscale_serve_status_summary()
    remote_target = (
        str(getattr(current, "remote_host", "") or "").strip()
        if str(getattr(current, "access_mode", "local") or "local").strip().lower() == "remote_tailscale"
        else ""
    )
    if tailscale_host_is_local_machine(remote_target, str(local_status.get("magicdns_name") or "").strip()):
        remote_target = ""
    remote_status = tailscale_status_summary(remote_target) if remote_target else local_status
    remote_serve_status = tailscale_serve_status_summary(remote_target) if remote_target else local_serve_status
    magicdns_name = str(getattr(current, "remote_magicdns_name", "") or remote_status.get("magicdns_name") or "").strip()
    access_mode = str(getattr(current, "access_mode", "local") or "local").strip().lower()
    configured = bool(
        access_mode == "remote_tailscale"
        and remote_status.get("available")
        and remote_status.get("logged_in")
        and magicdns_name
        and remote_serve_status.get("enabled")
    )
    last_check_error = str(remote_status.get("last_check_error") or remote_serve_status.get("last_check_error") or "").strip()
    if access_mode == "remote_tailscale" and not magicdns_name and not last_check_error:
        last_check_error = "Tailscale is signed in, but no MagicDNS name is available on the selected host."
    return {
        "configured": configured,
        "local_available": bool(local_status.get("available")),
        "local_logged_in": bool(local_status.get("logged_in")),
        "remote_available": bool(remote_status.get("available")),
        "remote_logged_in": bool(remote_status.get("logged_in")),
        "remote_magicdns_name": magicdns_name,
        "tailnet_name": str(remote_status.get("tailnet_name") or local_status.get("tailnet_name") or "").strip(),
        "reachable": bool(remote_status.get("reachable") and magicdns_name and remote_serve_status.get("enabled")),
        "serve_enabled": bool(remote_serve_status.get("enabled")),
        "serve_configured": bool(remote_serve_status.get("configured")),
        "serve_enable_url": str(remote_serve_status.get("enable_url") or "").strip(),
        "last_check_error": last_check_error,
    }


def _openclaw_dashboard_state(app: Any) -> dict[str, Any]:
    install_dir = resolve_openclaw_registered_install_path(str(app.install_path or ""))
    current = load_openclaw_instance_config(
        install_dir,
        app.app_config_state if isinstance(app.app_config_state, dict) else {},
    )
    tailscale = _openclaw_tailscale_state(current)
    access_mode = str(current.access_mode or "local").strip().lower()
    local_dashboard_url = _openclaw_dashboard_url(str(install_dir))
    remote_magicdns_name = str(current.remote_magicdns_name or tailscale.get("remote_magicdns_name") or "").strip()
    remote_host = str(current.remote_host or remote_magicdns_name or "").strip()

    if access_mode == "remote_tailscale":
        secure_dashboard_url = ""
        if remote_magicdns_name:
            parsed = urlparse(local_dashboard_url)
            token = parsed.fragment if parsed.scheme else ""
            alias = quote(str(getattr(app, "alias", "") or "openclaw").strip() or "openclaw")
            secure_dashboard_url = f"https://{remote_magicdns_name}/native/openclaw/{alias}/"
            if token:
                secure_dashboard_url = f"{secure_dashboard_url}#{token}"
        dashboard_ready = bool(tailscale.get("configured") and secure_dashboard_url)
        return {
            "dashboard_url": secure_dashboard_url,
            "dashboard_ready": dashboard_ready,
            "dashboard_secure": dashboard_ready,
            "dashboard_requires_secure_context": True,
            "dashboard_block_reason": "" if dashboard_ready else "tailscale_not_configured",
            "access_mode": "remote_tailscale",
            "remote_host": remote_host,
            "remote_magicdns_name": remote_magicdns_name,
            "tailscale": tailscale,
        }

    return {
        "dashboard_url": local_dashboard_url,
        "dashboard_ready": bool(local_dashboard_url),
        "dashboard_secure": True,
        "dashboard_requires_secure_context": False,
        "dashboard_block_reason": "",
        "access_mode": "local",
        "remote_host": "",
        "remote_magicdns_name": "",
        "tailscale": {
            "configured": False,
            "local_available": bool(tailscale.get("local_available")),
            "local_logged_in": bool(tailscale.get("local_logged_in")),
            "remote_available": False,
            "remote_logged_in": False,
            "remote_magicdns_name": "",
            "tailnet_name": str(tailscale.get("tailnet_name") or "").strip(),
            "reachable": False,
            "serve_enabled": bool(tailscale.get("serve_enabled")),
            "serve_configured": bool(tailscale.get("serve_configured")),
            "serve_enable_url": str(tailscale.get("serve_enable_url") or "").strip(),
            "last_check_error": "",
        },
    }


def _read_key_value_file(path: Path) -> dict[str, str]:
    if not path.exists():
        return {}
    try:
        raw = path.read_text(encoding="utf-8")
    except Exception:
        return {}
    values: dict[str, str] = {}
    for line in raw.splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip()
    return values



def _influencerpy_dashboard_url(install_path: str) -> str:
    root = Path(str(install_path or "").strip())
    values = _read_key_value_file(root / '.influencerpy' / '.env')
    port = str(values.get('INFLUENCERPY_FRONTEND_PORT') or '3080').strip().strip("'").strip('"')
    if not port.isdigit():
        return ''
    return f'http://127.0.0.1:{port}/'


def _mounted_dashboard_url(agent_id: str, alias: str, *, secure: bool) -> str:
    bases = _armorer_base_urls()
    base = str(bases.get("secure_url" if secure else "local_url") or "").strip().rstrip("/")
    if not base:
        return ""
    safe_agent = quote(str(agent_id or "").strip() or "agent")
    safe_alias = quote(str(alias or "").strip() or safe_agent)
    return f"{base}/native/{safe_agent}/{safe_alias}/"


def _mounted_dashboard_ready(agent_id: str, alias: str) -> bool:
    mounted_url = _mounted_dashboard_url(agent_id, alias, secure=False)
    if not mounted_url:
        return False
    try:
        with urlopen(mounted_url, timeout=3.0) as response:
            return 200 <= getattr(response, "status", 0) < 500
    except HTTPError as exc:
        return 200 <= exc.code < 500
    except Exception:
        return False



def _influencerpy_tailscale_state(app: Any) -> dict[str, Any]:
    state = app.app_config_state if isinstance(app.app_config_state, dict) else {}
    local_status = tailscale_status_summary()
    local_serve_status = tailscale_serve_status_summary()
    access_mode = str(state.get('access_mode') or 'local').strip().lower()
    remote_target = str(state.get('remote_host') or '').strip() if access_mode == 'remote_tailscale' else ''
    if tailscale_host_is_local_machine(remote_target, str(local_status.get("magicdns_name") or "").strip()):
        remote_target = ''
    remote_status = tailscale_status_summary(remote_target) if remote_target else local_status
    remote_serve_status = tailscale_serve_status_summary(remote_target) if remote_target else local_serve_status
    magicdns_name = str(state.get('remote_magicdns_name') or remote_status.get('magicdns_name') or '').strip()
    configured = bool(
        access_mode == 'remote_tailscale'
        and remote_status.get('available')
        and remote_status.get('logged_in')
        and magicdns_name
        and remote_serve_status.get('enabled')
    )
    last_check_error = str(remote_status.get('last_check_error') or remote_serve_status.get('last_check_error') or '').strip()
    if access_mode == 'remote_tailscale' and not magicdns_name and not last_check_error:
        last_check_error = 'Tailscale is signed in, but no MagicDNS name is available on the selected host.'
    return {
        'configured': configured,
        'local_available': bool(local_status.get('available')),
        'local_logged_in': bool(local_status.get('logged_in')),
        'remote_available': bool(remote_status.get('available')),
        'remote_logged_in': bool(remote_status.get('logged_in')),
        'remote_magicdns_name': magicdns_name,
        'tailnet_name': str(remote_status.get('tailnet_name') or local_status.get('tailnet_name') or '').strip(),
        'reachable': bool(remote_status.get('reachable') and magicdns_name and remote_serve_status.get('enabled')),
        'serve_enabled': bool(remote_serve_status.get('enabled')),
        'serve_configured': bool(remote_serve_status.get('configured')),
        'serve_enable_url': str(remote_serve_status.get('enable_url') or '').strip(),
        'last_check_error': last_check_error,
    }



def _influencerpy_dashboard_state(app: Any) -> dict[str, Any]:
    install_dir = Path(str(app.install_path or '')).expanduser().resolve()
    state = app.app_config_state if isinstance(app.app_config_state, dict) else {}
    tailscale = _influencerpy_tailscale_state(app)
    access_mode = str(state.get('access_mode') or 'local').strip().lower()
    alias = str(getattr(app, 'alias', '') or getattr(app, 'name', '') or 'influencerpy').strip() or 'influencerpy'
    local_dashboard_url = _mounted_dashboard_url('influencerpy', alias, secure=False)
    mounted_ready = _mounted_dashboard_ready('influencerpy', alias)
    remote_magicdns_name = str(state.get('remote_magicdns_name') or tailscale.get('remote_magicdns_name') or '').strip()
    remote_host = str(state.get('remote_host') or remote_magicdns_name or '').strip()

    if access_mode == 'remote_tailscale':
        secure_dashboard_url = _mounted_dashboard_url('influencerpy', alias, secure=True)
        dashboard_ready = bool(tailscale.get('configured') and secure_dashboard_url and mounted_ready)
        return {
            'dashboard_url': secure_dashboard_url,
            'dashboard_ready': dashboard_ready,
            'dashboard_secure': dashboard_ready,
            'dashboard_requires_secure_context': True,
            'dashboard_block_reason': '' if dashboard_ready else ('tailscale_not_configured' if not tailscale.get('configured') else 'mounted_dashboard_unavailable'),
            'access_mode': 'remote_tailscale',
            'remote_host': remote_host,
            'remote_magicdns_name': remote_magicdns_name,
            'tailscale': tailscale,
        }

    return {
        'dashboard_url': local_dashboard_url,
        'dashboard_ready': bool(local_dashboard_url and mounted_ready),
        'dashboard_secure': False,
        'dashboard_requires_secure_context': False,
        'dashboard_block_reason': '' if mounted_ready else 'mounted_dashboard_unavailable',
        'access_mode': 'local',
        'remote_host': '',
        'remote_magicdns_name': '',
        'tailscale': {
            'configured': False,
            'local_available': bool(tailscale.get('local_available')),
            'local_logged_in': bool(tailscale.get('local_logged_in')),
            'remote_available': False,
            'remote_logged_in': False,
            'remote_magicdns_name': '',
            'tailnet_name': str(tailscale.get('tailnet_name') or '').strip(),
            'reachable': False,
            'serve_enabled': bool(tailscale.get('serve_enabled')),
            'serve_configured': bool(tailscale.get('serve_configured')),
            'serve_enable_url': str(tailscale.get('serve_enable_url') or '').strip(),
            'last_check_error': '',
        },
    }



def _dashboard_state_for_app(app: Any) -> dict[str, Any]:
    agent_key = str(app.agent_id or app.name or '').strip().lower()
    if agent_key == 'openclaw':
        return _openclaw_dashboard_state(app)
    if agent_key == 'influencerpy':
        return _influencerpy_dashboard_state(app)
    return {
        'dashboard_url': '',
        'dashboard_ready': False,
        'dashboard_secure': False,
        'dashboard_requires_secure_context': False,
        'dashboard_block_reason': '',
        'access_mode': 'local',
        'remote_host': '',
        'remote_magicdns_name': '',
        'tailscale': None,
    }



def influencerpy_dashboard_upstream(agent: str) -> dict[str, Any]:
    alias = str(agent or '').strip()
    if not alias:
        return {'ok': False, 'message': 'InfluencerPy agent alias is required.'}
    reg = AppRegistry()
    app = reg.get_app(alias)
    if not app:
        return {'ok': False, 'message': f"InfluencerPy agent '{alias}' is not installed."}
    agent_id = str(app.agent_id or app.name or '').strip().lower()
    if agent_id != 'influencerpy':
        return {'ok': False, 'message': f"Agent '{alias}' does not expose an InfluencerPy dashboard."}
    install_dir = Path(str(app.install_path or '')).expanduser().resolve()
    values = _read_key_value_file(install_dir / '.influencerpy' / '.env')
    frontend_port = str(values.get('INFLUENCERPY_FRONTEND_PORT') or '3080').strip().strip("'").strip('"')
    backend_port = str(values.get('INFLUENCERPY_BACKEND_PORT') or '8789').strip().strip("'").strip('"')
    if not frontend_port.isdigit():
        return {'ok': False, 'message': f"InfluencerPy dashboard port is unavailable for '{alias}'."}
    if not backend_port.isdigit():
        return {'ok': False, 'message': f"InfluencerPy API port is unavailable for '{alias}'."}
    return {
        'ok': True,
        'agent': alias,
        'http_base': f'http://127.0.0.1:{frontend_port}',
        'ws_base': f'ws://127.0.0.1:{frontend_port}',
        'api_base': f'http://127.0.0.1:{backend_port}/api',
        'mount_path': f'/native/influencerpy/{alias}',
    }


def _armorer_base_urls() -> dict[str, str]:
    local_url = "http://127.0.0.1:3000"
    local_status = tailscale_status_summary()
    local_serve_status = tailscale_serve_status_summary()
    magicdns_name = str(local_status.get("magicdns_name") or "").strip()
    secure_url = ""
    if magicdns_name and local_serve_status.get("enabled"):
        secure_url = f"https://{magicdns_name}"
    return {
        "local_url": local_url,
        "secure_url": secure_url,
    }


def urls_summary(agent: str = "") -> dict[str, Any]:
    requested = str(agent or "").strip().lower()
    installed = installed_agents_summary()
    if not installed.get("ok"):
        return {"ok": False, "message": "Armorer could not read installed agents."}

    base_urls = _armorer_base_urls()
    items: list[dict[str, Any]] = []
    notes: list[str] = []

    if not requested:
        items.append(
            {
                "label": "Armorer",
                "kind": "armorer",
                "url": str(base_urls.get("secure_url") or base_urls.get("local_url") or "").strip(),
                "access": "private_tailscale" if base_urls.get("secure_url") else "local",
                "ready": True,
                "note": "Private via Tailscale" if base_urls.get("secure_url") else "Local web UI",
            }
        )
        if base_urls.get("secure_url"):
            items.append(
                {
                    "label": "Armorer (local fallback)",
                    "kind": "armorer_local",
                    "url": str(base_urls.get("local_url") or "").strip(),
                    "access": "local",
                    "ready": True,
                    "note": "Works on the host machine",
                }
            )

    matched_any = False
    for entry in installed.get("agents", []) or []:
        if not isinstance(entry, dict):
            continue
        alias = str(entry.get("alias") or "").strip()
        if requested and requested not in {alias.lower(), str(entry.get("agent_id") or "").strip().lower()}:
            continue
        matched_any = True
        dashboard_url = str(entry.get("dashboard_url") or "").strip()
        dashboard_ready = bool(entry.get("dashboard_ready"))
        if dashboard_url:
            items.append(
                {
                    "label": f"{alias} dashboard",
                    "kind": "dashboard",
                    "url": dashboard_url,
                    "access": str(entry.get("access_mode") or "local").strip() or "local",
                    "ready": dashboard_ready,
                    "note": "Ready" if dashboard_ready else str(entry.get("dashboard_block_reason") or "").strip(),
                }
            )
        setup = entry.get("setup")
        if isinstance(setup, dict) and setup.get("requires_setup"):
            items.append(
                {
                    "label": f"{alias} setup",
                    "kind": "setup",
                    "url": f"{str(base_urls.get('secure_url') or base_urls.get('local_url') or '').rstrip('/')}/agents/installed/{quote(alias)}?setup=1",
                    "access": str(entry.get("access_mode") or "local").strip() or "local",
                    "ready": True,
                    "note": "Setup required",
                }
            )
        tailscale = entry.get("tailscale")
        if isinstance(tailscale, dict):
            enable_url = str(tailscale.get("serve_enable_url") or "").strip()
            if enable_url:
                notes.append(f"{alias}: enable Tailscale Serve at {enable_url}")

    if requested and not matched_any:
        return {"ok": False, "message": f"No installed agent matched '{requested}'."}

    return {
        "ok": True,
        "requested_agent": requested,
        "items": items,
        "notes": notes,
    }


def _sync_openclaw_control_ui_origin(install_dir: Path, ui_origin: str) -> bool:
    origin = str(ui_origin or "").strip()
    if not origin:
        return False
    parsed = urlparse(origin)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        return False

    config_path = install_dir / ".openclaw" / "openclaw.json"
    if not config_path.exists():
        return False
    try:
        data = json.loads(config_path.read_text(encoding="utf-8") or "{}")
    except Exception:
        return False
    if not isinstance(data, dict):
        return False

    gateway = data.setdefault("gateway", {})
    if not isinstance(gateway, dict):
        gateway = {}
        data["gateway"] = gateway
    control_ui = gateway.setdefault("controlUi", {})
    if not isinstance(control_ui, dict):
        control_ui = {}
        gateway["controlUi"] = control_ui

    existing = control_ui.get("allowedOrigins")
    merged: list[str] = []
    if isinstance(existing, list):
        for item in existing:
            if isinstance(item, str) and item not in merged:
                merged.append(item)
    if origin not in merged:
        merged.append(origin)
    control_ui["allowedOrigins"] = merged

    serialized = json.dumps(data, indent=2) + "\n"
    try:
        current = config_path.read_text(encoding="utf-8")
    except Exception:
        current = ""
    if current == serialized:
        return False
    config_path.write_text(serialized, encoding="utf-8")
    return True


def openclaw_native_ui_upstream(agent: str) -> dict[str, Any]:
    alias = str(agent or "").strip()
    if not alias:
        return {"ok": False, "message": "OpenClaw agent alias is required."}
    reg = AppRegistry()
    app = reg.get_app(alias)
    if not app:
        return {"ok": False, "message": f"OpenClaw agent '{alias}' is not installed."}
    agent_id = str(app.agent_id or app.name or "").strip().lower()
    if agent_id != "openclaw":
        return {"ok": False, "message": f"Agent '{alias}' does not expose an OpenClaw native UI."}
    install_dir = resolve_openclaw_registered_install_path(str(app.install_path or ""))
    dashboard_url = _openclaw_dashboard_url(str(install_dir))
    if not dashboard_url:
        return {"ok": False, "message": f"OpenClaw native UI is unavailable for '{alias}'."}
    parsed = urlparse(dashboard_url)
    port = parsed.port
    if not port:
        return {"ok": False, "message": f"OpenClaw native UI port is unavailable for '{alias}'."}
    return {
        "ok": True,
        "agent": alias,
        "http_base": f"http://127.0.0.1:{port}",
        "ws_base": f"ws://127.0.0.1:{port}",
    }


def installed_agents_summary() -> dict[str, Any]:
    reg = AppRegistry()
    apps = reg.list_apps()
    status_map: dict[str, dict[str, Any]] = {}
    try:
        structured = list_agents_structured()
        for item in structured.get("agents", []) or []:
            if not isinstance(item, dict):
                continue
            alias = str(item.get("alias") or "").strip()
            if alias:
                status_map[alias] = dict(item.get("status") or {})
    except Exception:
        status_map = {}
    return {
        "ok": True,
        "count": len(apps),
        "agents": [
            {
                "alias": a.name,
                "agent_id": a.agent_id or a.name,
                "install_type": getattr(a, "install_type", "docker-compose"),
                "install_path": a.install_path,
                "description": a.description,
                "run_commands": list(a.run_commands or []),
                "channels_enabled": list(a.channels_enabled or []),
                "skills_enabled": list(a.skills_enabled or []),
                "status": status_map.get(a.name, {}),
                **_dashboard_state_for_app(a),
                "setup": _openclaw_setup_snapshot(a.name)
                if str(a.agent_id or a.name).strip().lower() == "openclaw"
                else {},
            }
            for a in apps
        ],
    }


def _resolve_nanoclaw_app(agent: str) -> tuple[bool, str, Any | None, Path | None]:
    alias = str(agent or "").strip()
    if not alias:
        return False, "NanoClaw agent alias is required.", None, None
    reg = AppRegistry()
    app = reg.get_app(alias)
    if not app:
        return False, f"Armorer could not find an installed NanoClaw agent named {alias}.", None, None
    agent_id = str(app.agent_id or app.name or "").strip().lower()
    if agent_id != "nanoclaw":
        return False, f"Agent '{alias}' is not a NanoClaw install.", None, None
    install_dir = Path(str(app.install_path or "")).expanduser()
    if not install_dir.exists():
        return False, f"NanoClaw install path no longer exists: {install_dir}", app, install_dir
    return True, "", app, install_dir


def _read_nanoclaw_env(install_dir: Path) -> dict[str, str]:
    env_path = install_dir / ".env"
    out: dict[str, str] = {}
    try:
        lines = env_path.read_text(encoding="utf-8").splitlines()
    except Exception:
        return out
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            continue
        key, value = stripped.split("=", 1)
        out[key.strip()] = value.strip().strip('"').strip("'")
    return out


def _nanoclaw_db_counts(install_dir: Path) -> dict[str, Any]:
    db_path = install_dir / "data" / "v2.db"
    if not db_path.exists():
        return {
            "present": False,
            "users": 0,
            "agent_groups": 0,
            "messaging_group_agents": 0,
            "cli_display_name": "",
        }
    counts: dict[str, Any] = {"present": True}
    try:
        with sqlite3.connect(str(db_path), timeout=2.0) as conn:
            for table in ("users", "agent_groups", "messaging_group_agents"):
                try:
                    counts[table] = int(conn.execute(f"select count(*) from {table}").fetchone()[0] or 0)
                except Exception:
                    counts[table] = 0
            try:
                row = conn.execute(
                    "select display_name from users where id = 'cli:local' limit 1"
                ).fetchone()
                counts["cli_display_name"] = str(row[0] or "") if row else ""
            except Exception:
                counts["cli_display_name"] = ""
    except Exception as exc:
        counts.update({"present": True, "error": str(exc)})
    return counts


def _nanoclaw_groups_and_config(install_dir: Path) -> dict[str, Any]:
    db_path = install_dir / "data" / "v2.db"
    if not db_path.exists():
        return {"groups": [], "primary_group_id": "", "primary_config": {}}
    try:
        with sqlite3.connect(str(db_path), timeout=2.0) as conn:
            conn.row_factory = sqlite3.Row
            groups = [
                dict(row)
                for row in conn.execute(
                    "select id, name, folder from agent_groups order by created_at asc"
                ).fetchall()
            ]
            primary_group_id = str(groups[0]["id"]) if groups else ""
            config: dict[str, Any] = {}
            if primary_group_id:
                row = conn.execute(
                    "select * from container_configs where agent_group_id = ?",
                    (primary_group_id,),
                ).fetchone()
                if row:
                    config = dict(row)
            return {
                "groups": groups,
                "primary_group_id": primary_group_id,
                "primary_config": config,
            }
    except Exception as exc:
        return {"groups": [], "primary_group_id": "", "primary_config": {}, "error": str(exc)}


def _nanoclaw_telegram_pairing_state(install_dir: Path) -> dict[str, Any]:
    db_path = install_dir / "data" / "v2.db"
    if not db_path.exists():
        return {"paired": False, "paired_groups": 0}
    try:
        with sqlite3.connect(str(db_path), timeout=2.0) as conn:
            count = int(
                conn.execute(
                    """
                    select count(*)
                      from messaging_groups
                     where channel_type = 'telegram'
                       and coalesce(denied_at, '') = ''
                    """
                ).fetchone()[0]
                or 0
            )
        return {"paired": count > 0, "paired_groups": count}
    except Exception as exc:
        return {"paired": False, "paired_groups": 0, "error": str(exc)}


def _active_nanoclaw_telegram_pairing_job(install_dir: Path) -> dict[str, Any] | None:
    jobs_dir = Path.home() / ".armorer" / "jobs"
    if not jobs_dir.exists():
        return None
    install_dir_text = str(install_dir.expanduser().resolve())
    for path in sorted(jobs_dir.glob("*.json"), key=lambda item: item.stat().st_mtime, reverse=True):
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        if not isinstance(raw, dict):
            continue
        command = str(raw.get("command") or "")
        cwd = str(raw.get("cwd") or "")
        if "setup/index.ts --step pair-telegram" not in command:
            continue
        if cwd and cwd != install_dir_text:
            continue
        reconciled = reconcile_job_state(str(raw.get("job_id") or path.stem), raw)
        if str(reconciled.get("status") or "").lower() in {"queued", "running"}:
            return reconciled
    return None


def _update_nanoclaw_primary_group_config(
    install_dir: Path,
    *,
    provider: str,
    model: str,
    assistant_name: str,
) -> None:
    state = _nanoclaw_groups_and_config(install_dir)
    group_id = str(state.get("primary_group_id") or "").strip()
    if not group_id:
        return
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    with sqlite3.connect(str(install_dir / "data" / "v2.db"), timeout=4.0) as conn:
        conn.execute(
            """
            update container_configs
               set provider = ?,
                   model = ?,
                   assistant_name = ?,
                   updated_at = ?
             where agent_group_id = ?
            """,
            (provider or None, model or None, assistant_name or None, now, group_id),
        )
        conn.commit()


def _docker_status() -> dict[str, Any]:
    try:
        result = subprocess.run(
            ["docker", "info", "--format", "{{json .ServerVersion}}"],
            capture_output=True,
            text=True,
            timeout=8,
            check=False,
        )
    except FileNotFoundError:
        return {"available": False, "running": False, "message": "Docker CLI is not installed."}
    except Exception as exc:
        return {"available": True, "running": False, "message": str(exc)}
    if result.returncode != 0:
        return {
            "available": True,
            "running": False,
            "message": (result.stderr or result.stdout or "Docker is not running.").strip(),
        }
    return {"available": True, "running": True, "message": "Docker is running."}


def _nanoclaw_container_images() -> list[str]:
    try:
        result = subprocess.run(
            ["docker", "image", "ls", "--format", "{{.Repository}}:{{.Tag}}", "nanoclaw-agent-v2-*"],
            capture_output=True,
            text=True,
            timeout=8,
            check=False,
        )
    except Exception:
        return []
    if result.returncode != 0:
        return []
    return [line.strip() for line in (result.stdout or "").splitlines() if line.strip()]


_NANOCLAW_PROVIDER_MODELS: dict[str, list[str]] = {
    "claude": [
        "claude-sonnet-4-5-20250514",
        "claude-opus-4-5-20251101",
        "claude-haiku-4-5-20251001",
        "sonnet",
        "opus",
        "haiku",
    ],
    "codex": [
        "gpt-5.4",
        "gpt-5.4-mini",
        "gpt-5",
        "gpt-4.1",
    ],
    "opencode": [
        "opencode/default",
        "openai/gpt-5.4",
        "anthropic/claude-sonnet-4-6",
        "google/gemini-2.5-pro",
        "deepseek/deepseek-v3.2",
    ],
    "ollama": [
        "llama3.2",
        "qwen2.5-coder",
        "mistral",
    ],
    "mock": ["mock"],
}

_NANOCLAW_PROVIDER_DEFAULTS: dict[str, str] = {
    "claude": "claude-sonnet-4-5-20250514",
    "codex": "gpt-5.4",
    "opencode": "opencode/default",
    "ollama": "llama3.2",
    "mock": "mock",
}


def _nanoclaw_provider_file_installed(install_dir: Path, provider: str) -> bool:
    provider_name = provider.strip().lower()
    if provider_name in {"claude", "mock"}:
        return True
    required = [
        install_dir / "src" / "providers" / f"{provider_name}.ts",
        install_dir / "container" / "agent-runner" / "src" / "providers" / f"{provider_name}.ts",
    ]
    return all(path.exists() for path in required)


def _nanoclaw_provider_import_present(install_dir: Path, provider: str) -> bool:
    provider_name = provider.strip().lower()
    if provider_name in {"claude", "mock"}:
        return True
    expected = f"./{provider_name}.js"
    barrels = [
        install_dir / "src" / "providers" / "index.ts",
        install_dir / "container" / "agent-runner" / "src" / "providers" / "index.ts",
    ]
    for barrel in barrels:
        try:
            if expected not in barrel.read_text(encoding="utf-8"):
                return False
        except OSError:
            return False
    return True


def _nanoclaw_installed_providers(install_dir: Path) -> list[str]:
    providers = ["claude"]
    for provider in ("codex", "opencode"):
        if _nanoclaw_provider_file_installed(install_dir, provider) and _nanoclaw_provider_import_present(install_dir, provider):
            providers.append(provider)
    providers.append("mock")
    return providers


def _nanoclaw_provider_addons(install_dir: Path) -> list[dict[str, Any]]:
    addons = [
        {
            "key": "codex",
            "name": "Codex",
            "skill": "/add-codex",
            "summary": "OpenAI Codex provider with ChatGPT subscription or OPENAI_API_KEY auth.",
            "credential_hint": "Run Codex login on the host or provide OPENAI_API_KEY after the provider skill is installed.",
        },
        {
            "key": "opencode",
            "name": "OpenCode",
            "skill": "/add-opencode",
            "summary": "OpenRouter, OpenAI, Google, DeepSeek, and other backends through OpenCode.",
            "credential_hint": "Configure OpenCode credentials after the provider skill is installed.",
        },
        {
            "key": "ollama",
            "name": "Ollama",
            "skill": "/add-ollama-provider",
            "summary": "Local open-weight models through Ollama's Anthropic-compatible API path.",
            "credential_hint": "Requires a running Ollama server and a pulled local model.",
        },
    ]
    for addon in addons:
        provider = str(addon["key"])
        addon["installed"] = provider == "ollama" and bool(_read_nanoclaw_env(install_dir).get("ANTHROPIC_BASE_URL", "").startswith("http://localhost:11434")) or (
            provider != "ollama" and _nanoclaw_provider_file_installed(install_dir, provider) and _nanoclaw_provider_import_present(install_dir, provider)
        )
        addon["available"] = (install_dir / ".claude" / "skills" / str(addon["skill"]).lstrip("/") / "SKILL.md").exists()
    return addons


def _nanoclaw_provider_install_python(provider: str) -> str:
    if provider == "codex":
        files = [
            "src/providers/codex.ts",
            "container/agent-runner/src/providers/codex.ts",
            "container/agent-runner/src/providers/codex-app-server.ts",
            "container/agent-runner/src/providers/codex.factory.test.ts",
        ]
        docker_updates = r"""
ensure_after("container/Dockerfile", "ARG CLAUDE_CODE_VERSION=", "ARG CODEX_VERSION=0.124.0\n")
ensure_before(
    "container/Dockerfile",
    "# ---- ncl CLI wrapper",
    """ + repr(
            "\nRUN --mount=type=cache,target=/root/.cache/pnpm \\\n"
            "    pnpm install -g \"@openai/codex@${CODEX_VERSION}\"\n\n"
        ) + r""",
)
"""
    elif provider == "opencode":
        files = [
            "src/providers/opencode.ts",
            "container/agent-runner/src/providers/opencode.ts",
            "container/agent-runner/src/providers/mcp-to-opencode.ts",
            "container/agent-runner/src/providers/mcp-to-opencode.test.ts",
            "container/agent-runner/src/providers/opencode.factory.test.ts",
        ]
        docker_updates = r"""
ensure_after("container/Dockerfile", "ARG VERCEL_VERSION=", "ARG OPENCODE_VERSION=1.4.17\n")
ensure_before(
    "container/Dockerfile",
    "# ---- ncl CLI wrapper",
    """ + repr(
            "\nRUN --mount=type=cache,target=/root/.cache/pnpm \\\n"
            "    pnpm install -g \"opencode-ai@${OPENCODE_VERSION}\"\n\n"
        ) + r""",
)
update_json_dependency("container/agent-runner/package.json", "dependencies", "@opencode-ai/sdk", "1.4.17")
"""
    else:
        return ""

    file_list = repr(files)
    provider_import = repr(f"import './{provider}.js';\n")
    return f"""
import json
import pathlib
import subprocess
import sys

root = pathlib.Path.cwd()
provider = {provider!r}
files = {file_list}

def run(cmd):
    print("+", " ".join(cmd), flush=True)
    subprocess.run(cmd, check=True)

def ensure_after(path, marker, insertion):
    target = root / path
    text = target.read_text(encoding="utf-8")
    if insertion.strip() in text:
        return
    lines = text.splitlines(keepends=True)
    for index, line in enumerate(lines):
        if marker in line:
            lines.insert(index + 1, insertion)
            target.write_text("".join(lines), encoding="utf-8")
            return
    raise SystemExit(f"Could not find marker {{marker!r}} in {{path}}")

def ensure_before(path, marker, insertion):
    target = root / path
    text = target.read_text(encoding="utf-8")
    if insertion.strip() in text:
        return
    index = text.find(marker)
    if index < 0:
        raise SystemExit(f"Could not find marker {{marker!r}} in {{path}}")
    target.write_text(text[:index] + insertion + text[index:], encoding="utf-8")

def append_import(path, import_line):
    target = root / path
    text = target.read_text(encoding="utf-8")
    if import_line.strip() in text:
        return
    if not text.endswith("\\n"):
        text += "\\n"
    target.write_text(text + import_line, encoding="utf-8")

def update_json_dependency(path, section, name, version):
    target = root / path
    data = json.loads(target.read_text(encoding="utf-8"))
    data.setdefault(section, {{}})[name] = version
    target.write_text(json.dumps(data, indent=2) + "\\n", encoding="utf-8")

run(["git", "fetch", "origin", "+providers:refs/remotes/origin/providers"])
for file_path in files:
    content = subprocess.check_output(["git", "show", f"origin/providers:{{file_path}}"], text=True)
    target = root / file_path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
append_import("src/providers/index.ts", {provider_import})
append_import("container/agent-runner/src/providers/index.ts", {provider_import})
{docker_updates}
"""


def _nanoclaw_armorer_gateway_patch_python() -> str:
    return r'''
import pathlib

root = pathlib.Path.cwd()

def replace_once(path, old, new):
    target = root / path
    text = target.read_text(encoding="utf-8")
    if new in text:
        return
    if old not in text:
        raise SystemExit(f"Could not find expected text in {path}")
    target.write_text(text.replace(old, new, 1), encoding="utf-8")

replace_once(
    "src/config.ts",
    "const envConfig = readEnvFile(['ASSISTANT_NAME', 'ASSISTANT_HAS_OWN_NUMBER', 'ONECLI_URL', 'ONECLI_API_KEY', 'TZ']);",
    "const envConfig = readEnvFile(['ASSISTANT_NAME', 'ASSISTANT_HAS_OWN_NUMBER', 'ONECLI_URL', 'ONECLI_API_KEY', 'ONECLI_DISABLED', 'NANOCLAW_ONECLI_DISABLED', 'TZ']);",
)
replace_once(
    "src/config.ts",
    "export const ONECLI_API_KEY = process.env.ONECLI_API_KEY || envConfig.ONECLI_API_KEY;",
    "export const ONECLI_API_KEY = process.env.ONECLI_API_KEY || envConfig.ONECLI_API_KEY;\nexport const ONECLI_DISABLED = ['1', 'true', 'yes'].includes(String(process.env.ONECLI_DISABLED || process.env.NANOCLAW_ONECLI_DISABLED || envConfig.ONECLI_DISABLED || envConfig.NANOCLAW_ONECLI_DISABLED || '').toLowerCase());",
)
replace_once(
    "src/container-runner.ts",
    "  ONECLI_API_KEY,\n  ONECLI_URL,\n  TIMEZONE,",
    "  ONECLI_API_KEY,\n  ONECLI_DISABLED,\n  ONECLI_URL,\n  TIMEZONE,",
)
replace_once(
    "src/container-runner.ts",
    """  // OneCLI gateway — injects HTTPS_PROXY + certs so container API calls
  // are routed through the agent vault for credential injection. Treated as
  // a transient hard failure: if we can't wire the gateway, we don't spawn.
  // The caller (router or host-sweep) catches the throw, leaves the inbound
  // message pending, and the next sweep tick retries.
  if (agentIdentifier) {
    await onecli.ensureAgent({ name: agentGroup.name, identifier: agentIdentifier });
  }
  const onecliApplied = await onecli.applyContainerConfig(args, { addHostMapping: false, agent: agentIdentifier });
  if (!onecliApplied) {
    throw new Error('OneCLI gateway not applied — refusing to spawn container without credentials');
  }
  log.info('OneCLI gateway applied', { containerName });
""",
    """  // OneCLI gateway — recommended for managed credential injection. Armorer
  // can also run NanoClaw in local credential mode, where explicit provider
  // credentials from .env are passed directly to the container instead.
  if (ONECLI_DISABLED) {
    log.warn('OneCLI gateway disabled; using local provider credentials', { containerName });
  } else {
    if (agentIdentifier) {
      await onecli.ensureAgent({ name: agentGroup.name, identifier: agentIdentifier });
    }
    const onecliApplied = await onecli.applyContainerConfig(args, { addHostMapping: false, agent: agentIdentifier });
    if (!onecliApplied) {
      throw new Error('OneCLI gateway not applied — refusing to spawn container without credentials');
    }
    log.info('OneCLI gateway applied', { containerName });
  }
""",
)
replace_once(
    "src/providers/claude.ts",
    "  const dotenv = readEnvFile(['ANTHROPIC_BASE_URL']);",
    "  const dotenv = readEnvFile(['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ONECLI_DISABLED', 'NANOCLAW_ONECLI_DISABLED']);",
)
replace_once(
    "src/providers/claude.ts",
    """  if (dotenv.ANTHROPIC_BASE_URL) {
    env.ANTHROPIC_BASE_URL = dotenv.ANTHROPIC_BASE_URL;
    env.ANTHROPIC_AUTH_TOKEN = 'placeholder';
  }
""",
    """  if (dotenv.ANTHROPIC_BASE_URL) {
    env.ANTHROPIC_BASE_URL = dotenv.ANTHROPIC_BASE_URL;
  }
  const onecliDisabled = ['1', 'true', 'yes'].includes(String(dotenv.ONECLI_DISABLED || dotenv.NANOCLAW_ONECLI_DISABLED || process.env.ONECLI_DISABLED || process.env.NANOCLAW_ONECLI_DISABLED || '').toLowerCase());
  const localToken = dotenv.ANTHROPIC_API_KEY || dotenv.ANTHROPIC_AUTH_TOKEN;
  if (onecliDisabled && localToken) {
    env.ANTHROPIC_API_KEY = localToken;
    env.ANTHROPIC_AUTH_TOKEN = localToken;
  } else if (dotenv.ANTHROPIC_BASE_URL) {
    env.ANTHROPIC_AUTH_TOKEN = 'placeholder';
  }
""",
)
print("[armorer] NanoClaw local credential gateway compatibility is installed.")
'''


def install_nanoclaw_provider_addon(agent: str, provider: str) -> dict[str, Any]:
    ok, message, app, install_dir = _resolve_nanoclaw_app(agent)
    if not ok or app is None or install_dir is None:
        return {"ok": False, "message": message}
    provider_name = str(provider or "").strip().lower()
    valid = {"codex", "opencode", "ollama"}
    if provider_name not in valid:
        return {"ok": False, "message": f"NanoClaw provider add-on '{provider_name}' is not supported by Armorer yet."}
    if provider_name in {"codex", "opencode"} and provider_name in _nanoclaw_installed_providers(install_dir):
        return {"ok": False, "message": f"NanoClaw provider '{provider_name}' is already installed. Refresh setup to select it."}

    if provider_name == "ollama":
        steps = [
            "printf '%s\\n' '[armorer] Checking local Ollama server'",
            "if curl -fsS http://localhost:11434/api/tags >/tmp/armorer-ollama-tags.json; then cat /tmp/armorer-ollama-tags.json; else printf '%s\\n' '[armorer] Ollama is not reachable at http://localhost:11434. Install/start Ollama and pull a model before enabling this provider.'; exit 2; fi",
            "printf '%s\\n' '[armorer] Ollama is available. Refresh NanoClaw setup, then choose Claude with an Anthropic-compatible local base URL or complete /add-ollama-provider from NanoClaw for a specific agent group/model.'",
        ]
        command = "bash -c " + shlex.quote("set -e\n" + "\n".join(steps))
    else:
        script = _nanoclaw_provider_install_python(provider_name)
        steps = [
            f"printf '%s\\n' '[armorer] Installing NanoClaw {provider_name} provider add-on'",
            f"{shlex.quote(sys.executable)} - <<'PY'\n{script}\nPY",
            "printf '%s\\n' '[armorer] Building NanoClaw host code'",
            "corepack pnpm run build",
            "printf '%s\\n' '[armorer] Installing NanoClaw agent-runner dependencies'",
            "cd container/agent-runner && bun install && cd -",
            "printf '%s\\n' '[armorer] Typechecking NanoClaw agent runner'",
            "corepack pnpm exec tsc -p container/agent-runner/tsconfig.json --noEmit",
            "printf '%s\\n' '[armorer] Rebuilding NanoClaw agent container image'",
            "./container/build.sh",
            "printf '%s\\n' '[armorer] Provider add-on installed. Refresh the NanoClaw setup page to select the new provider.'",
        ]
        command = "bash -c " + shlex.quote("set -e\n" + "\n".join(steps))

    job = start_run_agent_job(str(app.name), mode="interactive", command=command)
    if job.get("ok") is False:
        return {"ok": False, "message": job.get("message", "Could not start NanoClaw provider add-on install.")}
    return {
        "ok": True,
        "message": f"NanoClaw {provider_name} provider add-on install started. Watch the job, then refresh setup when it completes.",
        "job_id": job.get("job_id"),
        "agent": str(app.name),
        "provider": provider_name,
        "refresh_required": True,
    }


def nanoclaw_setup_summary(agent: str) -> dict[str, Any]:
    ok, message, app, install_dir = _resolve_nanoclaw_app(agent)
    if not ok or app is None or install_dir is None:
        return {"ok": False, "message": message}
    env = _read_nanoclaw_env(install_dir)
    db = _nanoclaw_db_counts(install_dir)
    group_state = _nanoclaw_groups_and_config(install_dir)
    telegram_pairing = _nanoclaw_telegram_pairing_state(install_dir)
    primary_config = dict(group_state.get("primary_config") or {})
    runtime = host_process.host_process_status(str(app.name))
    child_containers = host_process.nanoclaw_child_containers(
        alias=str(app.name),
        agent_id=str(app.agent_id or "nanoclaw"),
        install_dir=install_dir,
        confident_only=False,
    )
    docker = _docker_status()
    images = _nanoclaw_container_images() if docker.get("running") else []
    default_tz = env.get("TZ") or os.environ.get("TZ") or time.tzname[0] if time.tzname else "UTC"
    cli_ready = bool(db.get("cli_display_name")) or int(db.get("agent_groups") or 0) > 0
    container_ready = bool(child_containers) or bool(images)
    onecli_disabled = str(env.get("ONECLI_DISABLED") or env.get("NANOCLAW_ONECLI_DISABLED") or "").strip().lower() in {"1", "true", "yes"}
    credential_gateway = "local" if onecli_disabled else "onecli"
    onecli_ready = bool(env.get("NANOCLAW_ONECLI_API_TOKEN") or env.get("ONECLI_API_TOKEN") or env.get("ONECLI_API_KEY"))
    provider = str(primary_config.get("provider") or "claude").strip() or "claude"
    model = str(primary_config.get("model") or "").strip()
    installed_providers = _nanoclaw_installed_providers(install_dir)
    visible_providers = ["claude", "codex", "opencode", "ollama"]
    provider_default_models = {
        key: value
        for key, value in _NANOCLAW_PROVIDER_DEFAULTS.items()
        if key in visible_providers
    }
    provider_models = {
        key: value
        for key, value in _NANOCLAW_PROVIDER_MODELS.items()
        if key in visible_providers
    }
    available_channels = [
        {
            "key": "telegram",
            "name": "Telegram",
            "description": "BotFather token plus pairing code. Armorer can install the adapter and then show the pairing job.",
            "configured": bool(env.get("TELEGRAM_BOT_TOKEN")),
            "paired": bool(telegram_pairing.get("paired")),
            "paired_groups": int(telegram_pairing.get("paired_groups") or 0),
            "setup_mode": "guided",
        },
        {
            "key": "slack",
            "name": "Slack",
            "description": "Slack bot token and signing secret. Adapter install remains NanoClaw-native after credentials are saved.",
            "configured": bool(env.get("SLACK_BOT_TOKEN") and env.get("SLACK_SIGNING_SECRET")),
            "setup_mode": "credentials",
        },
        {
            "key": "discord",
            "name": "Discord",
            "description": "Discord bot token, application id, and public key.",
            "configured": bool(env.get("DISCORD_BOT_TOKEN") and env.get("DISCORD_APPLICATION_ID") and env.get("DISCORD_PUBLIC_KEY")),
            "setup_mode": "credentials",
        },
        {
            "key": "whatsapp",
            "name": "WhatsApp",
            "description": "QR or pairing-code flow. Needs a live native pairing step.",
            "configured": bool(env.get("WHATSAPP_AUTH") or (install_dir / "store" / "auth").exists()),
            "setup_mode": "native_pairing",
        },
        {
            "key": "signal",
            "name": "Signal",
            "description": "signal-cli account pairing. Needs a live native pairing step.",
            "configured": bool(env.get("SIGNAL_ACCOUNT")),
            "setup_mode": "native_pairing",
        },
    ]
    configured_channels = [str(item["key"]) for item in available_channels if item.get("configured")]
    return {
        "ok": True,
        "agent": str(app.name),
        "install_path": str(install_dir),
        "runtime": runtime,
        "docker": docker,
        "database": db,
        "groups": group_state.get("groups") or [],
        "primary_group_id": str(group_state.get("primary_group_id") or ""),
        "model_config": {
            "provider": provider,
            "model": model,
            "assistant_name": str(primary_config.get("assistant_name") or ""),
            "provider_credential_present": bool(
                env.get("ANTHROPIC_API_KEY")
                or env.get("ANTHROPIC_AUTH_TOKEN")
                or env.get("CLAUDE_CODE_OAUTH_TOKEN")
                or env.get("ONECLI_API_KEY")
                or env.get("NANOCLAW_ONECLI_API_TOKEN")
            ),
        },
        "environment": {
            "env_file_present": (install_dir / ".env").exists(),
            "timezone": env.get("TZ") or "",
            "onecli_api_host": env.get("NANOCLAW_ONECLI_API_HOST") or env.get("ONECLI_URL") or "",
            "onecli_token_present": bool(env.get("NANOCLAW_ONECLI_API_TOKEN") or env.get("ONECLI_API_TOKEN") or env.get("ONECLI_API_KEY")),
            "credential_gateway": credential_gateway,
            "anthropic_token_present": bool(env.get("ANTHROPIC_AUTH_TOKEN") or env.get("ANTHROPIC_API_KEY")),
        },
        "channels": {
            "enabled": configured_channels,
            "options": available_channels,
        },
        "options": {
            "providers": visible_providers,
            "installed_providers": installed_providers,
            "provider_default_models": provider_default_models,
            "provider_models": provider_models,
            "provider_addons": _nanoclaw_provider_addons(install_dir),
        },
        "setup": {
            "requires_setup": bool((not cli_ready) or (credential_gateway == "onecli" and not onecli_ready)),
            "cli_agent_ready": cli_ready,
            "container_ready": container_ready,
            "container_images": images,
            "service_managed_by_armorer": True,
            "child_containers": child_containers,
        },
        "defaults": {
            "display_name": str(db.get("cli_display_name") or os.environ.get("USER") or "Operator"),
            "agent_name": "Terminal Agent",
            "provider": provider,
            "model": model or provider_default_models.get(provider) or "claude-sonnet-4-5-20250514",
            "credential_gateway": credential_gateway,
            "enabled_channels": configured_channels or ["telegram"],
            "timezone": default_tz or "UTC",
            "build_container": True,
            "init_cli_agent": not cli_ready,
            "setup_service": False,
        },
    }


def apply_nanoclaw_setup(agent: str, payload: dict[str, Any]) -> dict[str, Any]:
    ok, message, app, install_dir = _resolve_nanoclaw_app(agent)
    if not ok or app is None or install_dir is None:
        return {"ok": False, "message": message}
    display_name = str(payload.get("displayName") or "").strip()
    if not display_name:
        return {"ok": False, "message": "Tell NanoClaw what to call you before applying setup."}
    agent_name = str(payload.get("agentName") or "").strip() or "Terminal Agent"
    timezone_name = str(payload.get("timezone") or "").strip() or "UTC"
    provider = str(payload.get("provider") or "claude").strip().lower() or "claude"
    credential_gateway = str(payload.get("credentialGateway") or "local").strip().lower()
    if credential_gateway not in {"local", "onecli"}:
        credential_gateway = "local"
    model = str(payload.get("model") or "").strip()
    installed_providers = set(_nanoclaw_installed_providers(install_dir))
    if provider not in installed_providers:
        return {"ok": False, "message": f"NanoClaw provider '{provider}' is not available in this install yet."}
    if not model:
        model = _NANOCLAW_PROVIDER_DEFAULTS.get(provider) or "claude-sonnet-4-5-20250514"
    _update_nanoclaw_primary_group_config(
        install_dir,
        provider=provider,
        model=model,
        assistant_name=agent_name,
    )
    enabled_channels = {
        str(item or "").strip().lower()
        for item in (payload.get("enabledChannels") or [])
        if str(item or "").strip()
    }

    env_writes: list[tuple[str, str, bool]] = []

    def add_env(key: str, value: Any, *, sync_container: bool = True) -> None:
        text = str(value or "").strip()
        if text:
            env_writes.append((key, text, sync_container))

    add_env("ANTHROPIC_API_KEY", payload.get("anthropicApiKey"))
    add_env("ANTHROPIC_BASE_URL", payload.get("anthropicBaseUrl"))
    if credential_gateway == "onecli":
        add_env("ONECLI_DISABLED", "0")
        add_env("NANOCLAW_ONECLI_DISABLED", "0")
        add_env("NANOCLAW_ONECLI_API_HOST", payload.get("onecliApiHost"))
        add_env("ONECLI_URL", payload.get("onecliApiHost"))
        add_env("NANOCLAW_ONECLI_API_TOKEN", payload.get("onecliApiToken"))
        add_env("ONECLI_API_KEY", payload.get("onecliApiToken"))
    else:
        add_env("ONECLI_DISABLED", "1")
        add_env("NANOCLAW_ONECLI_DISABLED", "1")
    add_env("TELEGRAM_BOT_TOKEN", payload.get("telegramBotToken"))
    add_env("SLACK_BOT_TOKEN", payload.get("slackBotToken"))
    add_env("SLACK_SIGNING_SECRET", payload.get("slackSigningSecret"))
    add_env("DISCORD_BOT_TOKEN", payload.get("discordBotToken"))
    add_env("DISCORD_APPLICATION_ID", payload.get("discordApplicationId"))
    add_env("DISCORD_PUBLIC_KEY", payload.get("discordPublicKey"))

    steps: list[str] = [
        "printf '%s\\n' '[armorer] Checking NanoClaw environment'",
        "corepack pnpm exec tsx setup/index.ts --step environment",
        "printf '%s\\n' '[armorer] Installing Armorer NanoClaw gateway compatibility'",
        f"{shlex.quote(sys.executable)} - <<'PY'\n{_nanoclaw_armorer_gateway_patch_python()}\nPY",
        "printf '%s\\n' '[armorer] Rebuilding NanoClaw host process code'",
        "corepack pnpm run build",
        "printf '%s\\n' '[armorer] Applying NanoClaw model configuration'",
        f"printf '%s\\n' 'PROVIDER={shlex.quote(provider)} MODEL={shlex.quote(model)} GATEWAY={shlex.quote(credential_gateway)}'",
    ]
    for key, value, sync_container in env_writes:
        sync_arg = " --sync-container" if sync_container else ""
        steps.extend([
            f"printf '%s\\n' '[armorer] Saving {key}'",
            " ".join([
                "corepack",
                "pnpm",
                "exec",
                "tsx",
                "setup/index.ts",
                "--step",
                "set-env",
                "--key",
                shlex.quote(key),
                "--value",
                shlex.quote(value),
            ]) + sync_arg,
        ])
    if "telegram" in enabled_channels and str(payload.get("telegramBotToken") or "").strip():
        steps.extend([
            "printf '%s\\n' '[armorer] Installing Telegram adapter'",
            "git fetch origin +channels:refs/remotes/origin/channels",
            f"TELEGRAM_BOT_TOKEN={shlex.quote(str(payload.get('telegramBotToken') or '').strip())} bash setup/add-telegram.sh",
            "printf '%s\\n' '[armorer] Telegram adapter is installed. Pairing can be completed from the live job output or a follow-up pairing action.'",
        ])
    if bool(payload.get("buildContainer", True)):
        steps.extend([
            "printf '%s\\n' '[armorer] Building or verifying NanoClaw container image'",
            "corepack pnpm exec tsx setup/index.ts --step container",
        ])
    steps.extend([
        "printf '%s\\n' '[armorer] Writing timezone'",
        f"corepack pnpm exec tsx setup/index.ts --step timezone --tz {shlex.quote(timezone_name)}",
    ])
    if bool(payload.get("initCliAgent", True)):
        steps.extend([
            "printf '%s\\n' '[armorer] Creating local CLI agent wiring'",
            " ".join([
                "corepack",
                "pnpm",
                "exec",
                "tsx",
                "setup/index.ts",
                "--step",
                "cli-agent",
                "--display-name",
                shlex.quote(display_name),
                "--agent-name",
                shlex.quote(agent_name),
            ]),
        ])
    steps.extend([
        "printf '%s\\n' '[armorer] Persisting model settings to the NanoClaw agent group'",
        f"{shlex.quote(sys.executable)} - <<'PY'\n"
        "import sqlite3\n"
        "import time\n"
        "from pathlib import Path\n\n"
        f"provider = {provider!r}\n"
        f"model = {model!r}\n"
        f"assistant_name = {agent_name!r}\n"
        "db_path = Path('data/v2.db')\n"
        "now = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())\n"
        "with sqlite3.connect(db_path) as conn:\n"
        "    conn.row_factory = sqlite3.Row\n"
        "    group = conn.execute('select id from agent_groups order by created_at asc limit 1').fetchone()\n"
        "    if not group:\n"
        "        raise SystemExit('No NanoClaw agent group was found after setup.')\n"
        "    conn.execute('''update container_configs\n"
        "       set provider = ?, model = ?, assistant_name = ?, updated_at = ?\n"
        "     where agent_group_id = ?''', (provider, model, assistant_name, now, group['id']))\n"
        "    if conn.total_changes == 0:\n"
        "        conn.execute('''insert into container_configs\n"
        "          (agent_group_id, provider, model, assistant_name, skills, mcp_servers, packages_apt, packages_npm, additional_mounts, updated_at, cli_scope)\n"
        "          values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)''',\n"
        "          (group['id'], provider, model, assistant_name, '\"all\"', '{}', '[]', '[]', '[]', now, 'group'))\n"
        "    conn.commit()\n"
        "    print(f'[armorer] Model settings written for agent group {group[\"id\"]}: {provider}/{model}')\n"
        "PY",
    ])
    if bool(payload.get("setupService", False)):
        steps.extend([
            "printf '%s\\n' '[armorer] Installing NanoClaw native service'",
            "corepack pnpm exec tsx setup/index.ts --step service",
        ])
    else:
        steps.append("printf '%s\\n' '[armorer] Skipping native service install; Armorer will manage NanoClaw as a host process.'")
    command = "bash -c " + shlex.quote("set -e\n" + "\n".join(steps))
    job = start_run_agent_job(str(app.name), mode="interactive", command=command)
    if job.get("ok") is False:
        return {"ok": False, "message": job.get("message", "Could not start NanoClaw setup job.")}
    return {
        "ok": True,
        "message": "NanoClaw setup started. Armorer is applying the guided setup steps in a tracked job.",
        "job_id": job.get("job_id"),
        "agent": str(app.name),
        "steps": [
            "environment",
            "model-config",
            *(("secrets",) if env_writes else ()),
            *(("telegram-adapter",) if "telegram" in enabled_channels and str(payload.get("telegramBotToken") or "").strip() else ()),
            *(("container",) if bool(payload.get("buildContainer", True)) else ()),
            "timezone",
            *(("cli-agent",) if bool(payload.get("initCliAgent", True)) else ()),
            *(("service",) if bool(payload.get("setupService", False)) else ()),
        ],
    }


def _nanoclaw_default_run_command(app: Any) -> str:
    for command in list(getattr(app, "run_commands", []) or []):
        if str(command.get("category") or "").lower() == "run":
            value = str(command.get("command") or "").strip()
            if value:
                return value
    for command in list(getattr(app, "run_commands", []) or []):
        value = str(command.get("command") or "").strip()
        if value:
            return value
    return "corepack pnpm run start"


def start_nanoclaw_telegram_pairing(agent: str) -> dict[str, Any]:
    ok, message, app, install_dir = _resolve_nanoclaw_app(agent)
    if not ok or app is None or install_dir is None:
        return {"ok": False, "message": message}

    env = _read_nanoclaw_env(install_dir)
    if not env.get("TELEGRAM_BOT_TOKEN"):
        return {
            "ok": False,
            "message": "Save a Telegram bot token in NanoClaw setup before starting pairing.",
        }
    if not (install_dir / "setup" / "pair-telegram.ts").exists():
        return {
            "ok": False,
            "message": "NanoClaw Telegram pairing is not installed yet. Apply setup first so Armorer can install the Telegram adapter.",
        }

    active_job = _active_nanoclaw_telegram_pairing_job(install_dir)
    if active_job:
        return {
            "ok": True,
            "message": "NanoClaw Telegram pairing is already running. Send the code shown in setup to your bot.",
            "job_id": active_job.get("job_id"),
            "agent": str(app.name),
            "runtime_started": False,
            "reused": True,
        }

    runtime = host_process.host_process_status(str(app.name))
    started_runtime = False
    if runtime.get("state") != "running":
        started = host_process.start_host_process(
            alias=str(app.name),
            agent_id=str(app.agent_id or "nanoclaw"),
            install_dir=install_dir,
            command=_nanoclaw_default_run_command(app),
        )
        if not started.get("ok"):
            return {
                "ok": False,
                "message": str(started.get("message") or "Could not start NanoClaw before Telegram pairing."),
            }
        started_runtime = True

    steps = [
        "printf '%s\\n' '[armorer] Starting NanoClaw Telegram pairing'",
        "printf '%s\\n' '[armorer] Verifying NanoClaw native database module'",
        "node -e \"require('better-sqlite3')\" || corepack pnpm rebuild better-sqlite3",
        "printf '%s\\n' '[armorer] Keep this setup page open and send the pairing code to your Telegram bot.'",
        "corepack pnpm exec tsx setup/index.ts --step pair-telegram",
        "printf '%s\\n' '[armorer] Wiring paired Telegram chat to the default NanoClaw agent'",
        f"{shlex.quote(sys.executable)} - <<'PY'\n"
        "import random\n"
        "import sqlite3\n"
        "import string\n"
        "import time\n"
        "from pathlib import Path\n\n"
        "db_path = Path('data/v2.db')\n"
        "now = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())\n"
        "def suffix():\n"
        "    return ''.join(random.choice(string.ascii_lowercase + string.digits) for _ in range(6))\n"
        "with sqlite3.connect(db_path) as conn:\n"
        "    conn.row_factory = sqlite3.Row\n"
        "    mg = conn.execute(\"select * from messaging_groups where channel_type='telegram' order by created_at desc limit 1\").fetchone()\n"
        "    ag = conn.execute(\"select * from agent_groups order by created_at asc limit 1\").fetchone()\n"
        "    if not mg or not ag:\n"
        "        raise SystemExit('No paired Telegram chat or NanoClaw agent group was found.')\n"
        "    exists = conn.execute('select 1 from messaging_group_agents where messaging_group_id=? and agent_group_id=?', (mg['id'], ag['id'])).fetchone()\n"
        "    if not exists:\n"
        "        conn.execute('''insert into messaging_group_agents\n"
        "           (id, messaging_group_id, agent_group_id, session_mode, priority, created_at,\n"
        "            engage_mode, engage_pattern, sender_scope, ignored_message_policy)\n"
        "           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)''',\n"
        "           (f'mga-{int(time.time()*1000)}-{suffix()}', mg['id'], ag['id'], 'shared', 0, now, 'pattern', '.', 'all', 'drop'))\n"
        "    dest = conn.execute('select 1 from agent_destinations where agent_group_id=? and target_type=? and target_id=?', (ag['id'], 'channel', mg['id'])).fetchone()\n"
        "    if not dest:\n"
        "        conn.execute('insert into agent_destinations (agent_group_id, local_name, target_type, target_id, created_at) values (?, ?, ?, ?, ?)', (ag['id'], 'telegram-dm', 'channel', mg['id'], now))\n"
        "    conn.commit()\n"
        "    print(f\"[armorer] Telegram chat wired to agent group {ag['id']}\")\n"
        "PY",
    ]
    command = "bash -c " + shlex.quote("set -e\n" + "\n".join(steps))
    job = start_run_agent_job(str(app.name), mode="interactive", command=command)
    if job.get("ok") is False:
        return {"ok": False, "message": job.get("message", "Could not start NanoClaw Telegram pairing.")}
    return {
        "ok": True,
        "message": "NanoClaw Telegram pairing started. Send the pairing code shown in setup to your bot.",
        "job_id": job.get("job_id"),
        "agent": str(app.name),
        "runtime_started": started_runtime,
    }


def approve_openclaw_native_ui_browser(agent: str, *, opened_at_ms: int = 0, ui_origin: str = "") -> dict[str, Any]:
    alias = str(agent or "").strip()
    if not alias:
        return {"ok": False, "message": "OpenClaw agent alias is required."}
    reg = AppRegistry()
    app = reg.get_app(alias)
    if not app:
        return {"ok": False, "message": f"OpenClaw agent '{alias}' is not installed."}
    agent_id = str(app.agent_id or app.name or "").strip().lower()
    if agent_id != "openclaw":
        return {"ok": False, "message": f"Agent '{alias}' does not expose an OpenClaw native UI."}
    install_dir = resolve_openclaw_registered_install_path(str(app.install_path or ""))
    _sync_openclaw_control_ui_origin(install_dir, ui_origin)
    result = approve_openclaw_browser_device_pairing(install_dir, opened_at_ms=int(opened_at_ms or 0))
    result["agent"] = alias
    result["dashboard_url"] = _openclaw_dashboard_url(str(install_dir))
    return result


def _armorer_telegram_identity() -> dict[str, Any]:
    cm = ConfigManager()
    guard_settings = _load_guard_settings(Path(cm.CONFIG_DIR))
    alert_chat_id = str(guard_settings.get("telegram_alert_chat_id") or cm.get_key("TELEGRAM_ALERT_CHAT_ID") or "").strip()
    admin_chat_ids = list(guard_settings.get("telegram_admin_chat_ids", []) or _split_list(cm.get_key("ARMORER_TELEGRAM_ADMIN_CHAT_IDS")))
    admin_user_ids = list(guard_settings.get("telegram_admin_user_ids", []) or _split_list(cm.get_key("ARMORER_TELEGRAM_ADMIN_USER_IDS")))
    available = bool(alert_chat_id or admin_chat_ids or admin_user_ids)
    return {
        "available": available,
        "alert_chat_id": alert_chat_id,
        "admin_chat_ids": admin_chat_ids,
        "admin_user_ids": admin_user_ids,
    }


def _openclaw_setup_state_from_context(context: dict[str, Any]) -> dict[str, Any]:
    current = dict(context.get("current_config") or {})
    state_summary = dict(context.get("state_summary") or {})
    options = dict(context.get("options") or {})
    channel_state = dict(state_summary.get("channel_state") or {})
    tailscale = dict(context.get("tailscale") or {})
    enabled_channels = list(current.get("enabled_channels") or [])
    enabled_skills = list(current.get("enabled_skills") or [])
    provider = str(current.get("primary_provider") or state_summary.get("provider") or "").strip()
    model = str(current.get("default_model") or state_summary.get("model") or "").strip()
    provider_credential_present = bool(state_summary.get("provider_credential_present"))
    provider_auth_status = dict((options.get("provider_auth_statuses") or {}).get(provider) or {})
    provider_auth_ready = bool(provider_auth_status.get("ready"))
    provider_ready = provider_credential_present or provider_auth_ready
    telegram_enabled = "telegram" in enabled_channels
    telegram_channel = dict(channel_state.get("telegram") or {})
    telegram_ready = (not telegram_enabled) or not list(telegram_channel.get("missing_keys") or [])
    requires_setup = bool((not provider_ready) or (telegram_enabled and not telegram_ready))
    return {
        "requires_setup": requires_setup,
        "provider": provider,
        "model": model,
        "provider_credential_present": provider_credential_present,
        "provider_auth_ready": provider_auth_ready,
        "provider_ready": provider_ready,
        "enabled_channels": enabled_channels,
        "enabled_skills": enabled_skills,
        "telegram_ready": telegram_ready,
        "access_mode": str(current.get("access_mode") or "local").strip() or "local",
        "remote_host": str(current.get("remote_host") or "").strip(),
        "remote_magicdns_name": str(current.get("remote_magicdns_name") or tailscale.get("remote_magicdns_name") or "").strip(),
        "dashboard_ready": bool(
            str(current.get("access_mode") or "local").strip() != "remote_tailscale"
            or tailscale.get("configured")
        ),
    }


def _openclaw_setup_snapshot(agent: str) -> dict[str, Any]:
    registry = AppRegistry()
    app = registry.get_app(agent)
    if not app or str(app.agent_id or app.name).strip().lower() != "openclaw":
        return {}
    try:
        install_dir = resolve_openclaw_registered_install_path(app.install_path)
        cfg = ConfigManager(env_path=str(install_dir / ".env"))
        current = load_openclaw_instance_config(
            install_dir,
            app.app_config_state if isinstance(app.app_config_state, dict) else {},
        )
    except Exception:
        return {}

    channel_env_keys = {
        "telegram": ["TELEGRAM_BOT_TOKEN"],
        "discord": ["DISCORD_BOT_TOKEN"],
        "slack": ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"],
    }
    provider = str(current.primary_provider or "").strip().lower()
    provider_env = OPENCLAW_PROVIDER_ENV_KEYS.get(provider, "")
    provider_credential_present = bool(provider_env and (cfg.find_vault_key(provider_env) or cfg.get_key(provider_env)))
    provider_auth_ready = False
    if provider and not provider_env:
        try:
            openclaw_json = json.loads((install_dir / ".openclaw" / "openclaw.json").read_text())
        except Exception:
            openclaw_json = {}
        profiles = (openclaw_json.get("auth") or {}).get("profiles") if isinstance(openclaw_json, dict) else {}
        profile = profiles.get(f"{provider}:default") if isinstance(profiles, dict) else None
        provider_auth_ready = isinstance(profile, dict) and str(profile.get("provider") or "").strip().lower() == provider
    channel_state = {
        channel: {
            "missing_keys": [
                key_name
                for key_name in channel_env_keys.get(channel, [])
                if not (cfg.find_vault_key(key_name) or cfg.get_key(key_name))
            ],
        }
        for channel in channel_env_keys
    }
    context = {
        "current_config": {
            "primary_provider": current.primary_provider,
            "default_model": current.default_model,
            "enabled_channels": list(current.enabled_channels or []),
            "enabled_skills": list(current.enabled_skills or []),
        },
        "state_summary": {
            "provider": current.primary_provider,
            "model": current.default_model,
            "provider_credential_present": provider_credential_present,
            "channel_state": channel_state,
        },
        "options": {
            "provider_auth_statuses": {provider: {"ready": provider_auth_ready}} if provider else {},
        },
    }
    return _openclaw_setup_state_from_context(context)


def openclaw_setup_summary(agent: str) -> dict[str, Any]:
    context = get_openclaw_setup_context(agent, ensure_runtime=True)
    if not context.get("ok"):
        return context
    registry = AppRegistry()
    app = registry.get_app(agent)
    pending_pairings: list[dict[str, Any]] = []
    setup = _openclaw_setup_state_from_context(context)
    if app:
        install_dir = resolve_openclaw_registered_install_path(app.install_path)
        cfg = ConfigManager()
        telegram_enabled = "telegram" in list(setup.get("enabled_channels") or [])
        telegram_bot_identity = _telegram_bot_identity(
            str(cfg.get_scoped_secret(agent, "TELEGRAM_BOT_TOKEN", fallback_to_global=False) or "").strip()
        )
        if telegram_bot_identity:
            setup["telegram_bot_handle"] = telegram_bot_identity.get("handle", "")
            setup["telegram_bot_username"] = telegram_bot_identity.get("username", "")
            setup["telegram_bot_name"] = telegram_bot_identity.get("name", "")
        if telegram_enabled:
            try:
                pending_pairings = discover_openclaw_pairing_requests(install_dir, "telegram")
            except Exception:
                pending_pairings = []
        try:
            if telegram_enabled:
                telegram_status = (verify_openclaw_channels(install_dir, ["telegram"]).get("statuses") or {}).get("telegram") or {}
                setup["telegram_configured"] = bool(telegram_status.get("configured"))
                setup["telegram_verified"] = bool(telegram_status.get("verified"))
                setup["telegram_linked"] = bool(telegram_status.get("linked"))
                setup["telegram_detail"] = str(telegram_status.get("detail") or "").strip()
                setup["telegram_protection_mode"] = str(telegram_status.get("protection_mode") or "").strip()
                setup["telegram_guard_bypass_risk"] = bool(telegram_status.get("guard_bypass_risk"))
                setup["telegram_credential_interception_available"] = bool(
                    telegram_status.get("credential_interception_available")
                )
        except Exception:
            pass
        try:
            current = load_openclaw_instance_config(
                install_dir,
                app.app_config_state if isinstance(app.app_config_state, dict) else {},
            )
            setup["tailscale"] = _openclaw_tailscale_state(current)
        except Exception:
            pass
    return {
        "ok": True,
        "agent": agent,
        "setup": setup,
        "context": context,
        "armorer_telegram_identity": _armorer_telegram_identity(),
        "pending_pairings": pending_pairings,
    }


def _resolve_openclaw_install_dir(agent: str) -> tuple[bool, str, Path | None]:
    registry = AppRegistry()
    app = registry.get_app(agent)
    if not app:
        return False, f"OpenClaw instance '{agent}' is not installed.", None
    if str(app.agent_id or app.name or "").strip().lower() != "openclaw":
        return False, f"'{agent}' is not an OpenClaw instance.", None
    install_dir = resolve_openclaw_registered_install_path(app.install_path)
    if not install_dir.exists():
        return False, f"Install path no longer exists: {install_dir}", None
    return True, "", install_dir


def _append_security_audit_event(config_dir: Path, event: str, **details: Any) -> None:
    row = {"ts": time.time(), "provider": "telegram", "event": event, "details": details}
    audit_file = config_dir / "security_audit.jsonl"
    try:
        audit_file.parent.mkdir(parents=True, exist_ok=True)
        with audit_file.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(row, sort_keys=True) + "\n")
    except Exception:
        return


def _telegram_update_message_target(payload: dict[str, Any]) -> tuple[str, str]:
    if isinstance(payload.get("message"), dict):
        message = payload.get("message") or {}
    elif isinstance(payload.get("edited_message"), dict):
        message = payload.get("edited_message") or {}
    else:
        message = {}
    chat = message.get("chat") if isinstance(message.get("chat"), dict) else {}
    return str(chat.get("id") or "").strip(), str(message.get("message_id") or "").strip()


def _telegram_update_message(payload: dict[str, Any]) -> dict[str, Any]:
    for key in ("message", "edited_message"):
        candidate = payload.get(key)
        if isinstance(candidate, dict):
            return candidate
    return {}


def _telegram_update_text(payload: dict[str, Any]) -> str:
    for key in ("message", "edited_message"):
        candidate = payload.get(key)
        if isinstance(candidate, dict) and isinstance(candidate.get("text"), str):
            return str(candidate.get("text") or "")
    return ""


def _rewrite_telegram_update_text(payload: dict[str, Any], text: str) -> dict[str, Any]:
    updated = deepcopy(payload)
    for key in ("message", "edited_message"):
        candidate = updated.get(key)
        if isinstance(candidate, dict) and isinstance(candidate.get("text"), str):
            candidate["text"] = str(text or "")
            break
    return updated


def _telegram_update_user_id(payload: dict[str, Any]) -> str:
    for key in ("message", "edited_message"):
        candidate = payload.get(key)
        if not isinstance(candidate, dict):
            continue
        sender = candidate.get("from") if isinstance(candidate.get("from"), dict) else {}
        value = str(sender.get("id") or "").strip()
        if value:
            return value
    return ""


def _telegram_update_chat_type(payload: dict[str, Any]) -> str:
    message = _telegram_update_message(payload)
    chat = message.get("chat") if isinstance(message.get("chat"), dict) else {}
    return str(chat.get("type") or "").strip().lower()


def _telegram_update_thread_id(payload: dict[str, Any]) -> str:
    message = _telegram_update_message(payload)
    return str(message.get("message_thread_id") or "").strip()


def _telegram_update_is_command(payload: dict[str, Any]) -> bool:
    text = _telegram_update_text(payload).strip()
    if not text.startswith("/"):
        return False
    entities = _telegram_update_message(payload).get("entities")
    if isinstance(entities, list):
        for item in entities:
            if isinstance(item, dict) and str(item.get("type") or "").strip() == "bot_command" and int(item.get("offset") or 0) == 0:
                return True
    return True


def _start_telegram_typing_refresher(
    gateway: TelegramGateway,
    chat_id: str,
    *,
    interval_s: float = 4.0,
) -> Any:
    stop = Event()

    def _run() -> None:
        while not stop.is_set():
            try:
                gateway.send_chat_action(chat_id, action="typing")
            except Exception:
                pass
            stop.wait(max(float(interval_s or 0), 0.1))

    thread = Thread(target=_run, name="openclaw-telegram-typing", daemon=True)
    thread.start()

    def _stop() -> None:
        stop.set()
        thread.join(timeout=1.0)

    return _stop


def build_openclaw_telegram_session_id(payload: dict[str, Any]) -> str:
    chat_id, _reply_to = _telegram_update_message_target(payload)
    user_id = _telegram_update_user_id(payload)
    chat_type = _telegram_update_chat_type(payload)
    thread_id = _telegram_update_thread_id(payload)
    if chat_type in {"group", "supergroup"}:
        session_id = f"telegram:group:{chat_id or 'unknown'}"
    elif chat_type == "channel":
        session_id = f"telegram:channel:{chat_id or 'unknown'}"
    else:
        session_id = f"telegram:dm:{chat_id or user_id or 'unknown'}"
    if thread_id:
        session_id = f"{session_id}:topic:{thread_id}"
    return session_id


def prepare_openclaw_telegram_webhook_relay(
    agent: str,
    *,
    headers: dict[str, str] | None,
    payload: dict[str, Any],
) -> dict[str, Any]:
    started_at = time.perf_counter()
    timings: dict[str, float] = {}

    def _mark(stage: str) -> None:
        timings[stage] = round((time.perf_counter() - started_at) * 1000, 2)

    ok, message, install_dir = _resolve_openclaw_install_dir(agent)
    _mark("resolve_install")
    if not ok or install_dir is None:
        _mark("total")
        return {"ok": False, "status_code": 404, "message": message, "timings_ms": timings}

    registry = AppRegistry()
    app = registry.get_app(agent)
    app_state = dict(getattr(app, "app_config_state", {}) or {})
    if not any(
        str(app_state.get(key) or "").strip()
        for key in (
            "telegram_channel_mode",
            "telegram_public_webhook_url",
            "telegram_internal_webhook_url",
            "telegram_webhook_secret",
        )
    ):
        contract = load_openclaw_telegram_proxy_contract(install_dir / ".openclaw" / "openclaw.json")
        if str(contract.get("mode") or "").strip() == TELEGRAM_CHANNEL_MODE_PROXY_WEBHOOK:
            app_state.update(
                {
                    "telegram_channel_mode": TELEGRAM_CHANNEL_MODE_PROXY_WEBHOOK,
                    "telegram_public_webhook_url": str(contract.get("publicWebhookUrl") or "").strip(),
                    "telegram_internal_webhook_url": str(contract.get("internalWebhookUrl") or "").strip(),
                    "telegram_webhook_secret": str(contract.get("webhookSecret") or "").strip(),
                }
            )
    if not any(
        str(app_state.get(key) or "").strip()
        for key in (
            "telegram_channel_mode",
            "telegram_public_webhook_url",
            "telegram_internal_webhook_url",
            "telegram_webhook_secret",
        )
    ):
        try:
            openclaw_cfg = json.loads((install_dir / ".openclaw" / "openclaw.json").read_text(encoding="utf-8"))
        except Exception:
            openclaw_cfg = {}
        telegram_cfg = openclaw_cfg.get("channels", {}).get("telegram", {}) if isinstance(openclaw_cfg, dict) else {}
        if isinstance(telegram_cfg, dict):
            webhook_url = str(telegram_cfg.get("webhookUrl") or "").strip()
            webhook_secret = str(telegram_cfg.get("webhookSecret") or "").strip()
            webhook_host = str(telegram_cfg.get("webhookHost") or "").strip() or DEFAULT_OPENCLAW_TELEGRAM_INTERNAL_HOST
            webhook_port = int(telegram_cfg.get("webhookPort") or DEFAULT_OPENCLAW_TELEGRAM_INTERNAL_PORT)
            webhook_path = str(telegram_cfg.get("webhookPath") or "").strip() or DEFAULT_OPENCLAW_TELEGRAM_INTERNAL_PATH
            if webhook_url and webhook_secret:
                app_state.update(
                    {
                        "telegram_channel_mode": TELEGRAM_CHANNEL_MODE_PROXY_WEBHOOK,
                        "telegram_public_webhook_url": webhook_url,
                        "telegram_internal_webhook_url": f"http://{webhook_host}:{webhook_port}{webhook_path}",
                        "telegram_webhook_secret": webhook_secret,
                    }
                )
    _mark("load_proxy_contract")
    proxy_contract = build_openclaw_telegram_proxy_contract(
        mode=app_state.get("telegram_channel_mode"),
        public_webhook_url=app_state.get("telegram_public_webhook_url") or "",
        internal_webhook_url=app_state.get("telegram_internal_webhook_url") or default_openclaw_internal_webhook_url(),
        webhook_secret=ensure_openclaw_telegram_webhook_secret(app_state.get("telegram_webhook_secret") or ""),
    )
    if str(proxy_contract.get("mode") or "").strip() != TELEGRAM_CHANNEL_MODE_PROXY_WEBHOOK:
        _mark("total")
        return {
            "ok": False,
            "status_code": 409,
            "message": "OpenClaw Telegram is not using Armorer proxy-webhook mode.",
            "timings_ms": timings,
        }

    expected_secret = str(proxy_contract.get("webhookSecret") or "").strip()
    incoming_secret = str((headers or {}).get("x-telegram-bot-api-secret-token") or "").strip()
    if expected_secret and incoming_secret != expected_secret:
        _mark("validate_secret")
        _mark("total")
        return {"ok": False, "status_code": 403, "message": "Invalid Telegram webhook secret.", "timings_ms": timings}
    _mark("validate_secret")

    prompt = _telegram_update_text(payload)
    forwarded_payload = dict(payload)
    if prompt:
        chat_id, reply_to = _telegram_update_message_target(payload)
        user_id = _telegram_update_user_id(payload)
        thread_id = _telegram_update_thread_id(payload)
        chat_type = _telegram_update_chat_type(payload)
        # Private DMs do not need reply threading, and removing it avoids losing
        # the whole response if Telegram rejects a stale reply target.
        reply_target = reply_to if chat_type in {"group", "supergroup", "channel"} else ""
        interception = intercept_gateway_credential_submission(
            config_dir=cli_common.armorer_config_dir(),
            source="telegram",
            metadata={
                "provider": "telegram",
                "channel_id": chat_id,
                "user_id": user_id,
            },
            prompt=prompt,
            app_scope_hint="openclaw",
        )
        _mark("armorer_guard")
        token = str(
            ConfigManager(env_path=str(install_dir / ".env")).get_scoped_secret(
                agent, "TELEGRAM_BOT_TOKEN", fallback_to_global=False
            )
            or ""
        ).strip()
        _mark("load_bot_token")
        if interception.handled:
            _append_security_audit_event(
                cli_common.armorer_config_dir(),
                "credential_captured",
                channel_id=chat_id,
                user_id=user_id,
                app_scope=interception.app_scope,
                key_name=interception.key_name,
                credential_type=interception.credential_type,
                confidence=interception.confidence,
            )
            guard = ConversationGuard(
                config_dir=cli_common.armorer_config_dir(),
                notifier=build_guard_notifier(ConfigManager()),
            )
            guard.notify_credential_capture(
                conversation_id=f"telegram:{chat_id}:{user_id}" if chat_id and user_id else "telegram:openclaw-webhook",
                source="telegram",
                app_name=agent,
                key_name=interception.key_name,
                credential_type=interception.credential_type,
                confidence=interception.confidence,
            )
        if interception.handled and not interception.should_submit and not interception.prompt_for_core:
            if token and chat_id:
                try:
                    gateway = TelegramGateway(bot_token=token)
                    gateway.send_message(
                        chat_id,
                        interception.user_notice or "I couldn't safely store that credential.",
                        reply_to=reply_target or None,
                        message_thread_id=thread_id or None,
                    )
                    try:
                        gateway.close()
                    except Exception:
                        pass
                except Exception:
                    pass
            _mark("blocked_notice")
            _mark("total")
            return {"ok": True, "forward": False, "response_body": {"ok": True, "blocked": True, "timings_ms": timings}}
        if interception.handled:
            forwarded_payload = _rewrite_telegram_update_text(payload, interception.prompt_for_core)

        if token and chat_id and not _telegram_update_is_command(forwarded_payload):
            session_id = build_openclaw_telegram_session_id(forwarded_payload)
            gateway = None
            stop_typing = lambda: None
            try:
                gateway = TelegramGateway(bot_token=token)
                stop_typing = _start_telegram_typing_refresher(gateway, chat_id)
                _mark("typing_started")
                result = run_openclaw_chat_turn(
                    _telegram_update_text(forwarded_payload),
                    session_id=session_id,
                    agent=agent,
                )
                _mark("openclaw_turn")
                reply_text = str(result.get("message") or "").strip() or "No response generated."
                gateway.send_message(
                    chat_id,
                    reply_text,
                    reply_to=reply_target or None,
                    message_thread_id=thread_id or None,
                )
                _mark("telegram_send")
                stop_typing()
                try:
                    gateway.close()
                except Exception:
                    pass
                _mark("total")
                try:
                    armorer_db.insert_runtime_event(
                        cli_common.armorer_config_dir(),
                        {
                            "ts": time.time(),
                            "agent_alias": agent,
                            "agent_id": "openclaw",
                            "event_type": "messaging",
                            "subtype": "telegram_proxy_timing",
                            "severity": "info",
                            "verdict": "delivered",
                            "raw": {
                                "provider": "telegram",
                                "session_id": session_id,
                                "chat_type": chat_type,
                                "timings_ms": timings,
                                "openclaw_timings_ms": dict(result.get("timings_ms") or {}),
                                "typing_refresh": {"interval_s": 4.0},
                            },
                        },
                    )
                except Exception:
                    pass
                return {
                    "ok": True,
                    "forward": False,
                    "response_body": {
                        "ok": True,
                        "delivered": True,
                        "session_id": session_id,
                        "timings_ms": timings,
                        "openclaw_timings_ms": dict(result.get("timings_ms") or {}),
                    },
                }
            except Exception as exc:
                _mark("relay_error")
                _mark("total")
                stop_typing()
                try:
                    if gateway is not None:
                        gateway.close()
                except Exception:
                    pass
                return {
                    "ok": False,
                    "status_code": 502,
                    "message": f"OpenClaw Telegram relay failed: {str(exc).strip() or exc.__class__.__name__}",
                    "timings_ms": timings,
                }
            finally:
                stop_typing()

    _mark("forward_upstream")
    _mark("total")
    return {
        "ok": True,
        "forward": True,
        "forward_url": str(proxy_contract.get("internalWebhookUrl") or "").strip() or default_openclaw_internal_webhook_url(),
        "forward_headers": {"X-Telegram-Bot-Api-Secret-Token": expected_secret},
        "forward_payload": forwarded_payload,
        "timings_ms": timings,
    }


def openclaw_provider_auth_status(agent: str, provider: str) -> dict[str, Any]:
    ok, message, install_dir = _resolve_openclaw_install_dir(agent)
    if not ok or install_dir is None:
        return {"ok": False, "message": message}
    payload = provider_auth_session_status(agent, install_dir, str(provider or "").strip().lower())
    payload["agent"] = agent
    return payload


def start_openclaw_provider_auth(agent: str, provider: str) -> dict[str, Any]:
    ok, message, install_dir = _resolve_openclaw_install_dir(agent)
    if not ok or install_dir is None:
        return {"ok": False, "message": message}
    payload = start_provider_auth_session(agent, install_dir, str(provider or "").strip().lower())
    payload["agent"] = agent
    return payload


def submit_openclaw_provider_auth(agent: str, provider: str, session_id: str, text: str) -> dict[str, Any]:
    ok, message, install_dir = _resolve_openclaw_install_dir(agent)
    if not ok or install_dir is None:
        return {"ok": False, "message": message}
    payload = submit_provider_auth_input(
        agent,
        install_dir,
        str(provider or "").strip().lower(),
        str(session_id or "").strip(),
        str(text or ""),
    )
    payload["agent"] = agent
    return payload


def cancel_openclaw_provider_auth(agent: str, provider: str, session_id: str = "") -> dict[str, Any]:
    ok, message, install_dir = _resolve_openclaw_install_dir(agent)
    if not ok or install_dir is None:
        return {"ok": False, "message": message}
    payload = cancel_provider_auth_session(
        agent,
        install_dir,
        str(provider or "").strip().lower(),
        str(session_id or "").strip(),
    )
    payload["agent"] = agent
    return payload


def apply_openclaw_setup(agent: str, payload: dict[str, Any], *, public_base_url: str = "") -> dict[str, Any]:
    access_mode = str(payload.get("accessMode") or "local").strip().lower()
    if access_mode != "remote_tailscale":
        access_mode = "local"
    remote_host = str(payload.get("remoteHost") or "").strip()
    provider = str(payload.get("provider") or "").strip().lower()
    model = str(payload.get("model") or "").strip()
    telegram_enabled = bool(payload.get("telegramEnabled", True))
    telegram_mode = normalize_openclaw_telegram_channel_mode(
        payload.get("telegramMode") or (TELEGRAM_CHANNEL_MODE_PROXY_WEBHOOK if telegram_enabled else "")
    )
    reuse_identity = bool(payload.get("reuseArmorerTelegramIdentity"))
    enabled_skills = [str(item or "").strip() for item in (payload.get("enabledSkills") or []) if str(item or "").strip()]
    web_search_provider = str(payload.get("webSearchProvider") or "disabled").strip() or "disabled"
    pairing_code = str(payload.get("pairingCode") or "").strip()
    public_webhook_base_url = str(public_base_url or "").strip()
    proxy_webhook_enabled = (
        telegram_enabled
        and telegram_mode == TELEGRAM_CHANNEL_MODE_PROXY_WEBHOOK
        and public_webhook_base_url.lower().startswith("https://")
    )
    effective_telegram_mode = TELEGRAM_CHANNEL_MODE_PROXY_WEBHOOK if proxy_webhook_enabled else "direct"

    provider_key_map = dict(OPENCLAW_PROVIDER_ENV_KEYS)
    web_key_map = {
        "brave": "BRAVE_API_KEY",
        "perplexity": "PERPLEXITY_API_KEY",
        "gemini": "GEMINI_API_KEY",
        "grok": "XAI_API_KEY",
        "kimi": "MOONSHOT_API_KEY",
    }

    config_patch: dict[str, Any] = {
        "access_mode": access_mode,
        "remote_host": remote_host,
        "primary_provider": provider,
        "default_model": model,
        "enabled_channels": ["telegram"] if telegram_enabled else [],
        "enabled_skills": enabled_skills,
        "web_search_provider": web_search_provider,
        "telegram_channel_mode": effective_telegram_mode,
        "telegram_public_webhook_url": build_openclaw_public_webhook_url(public_base_url, agent)
        if proxy_webhook_enabled
        else "",
        "telegram_internal_webhook_url": default_openclaw_internal_webhook_url()
        if proxy_webhook_enabled
        else "",
        "telegram_webhook_secret": ensure_openclaw_telegram_webhook_secret("")
        if proxy_webhook_enabled
        else "",
    }
    secrets: dict[str, str] = {}

    provider_key = provider_key_map.get(provider, "")
    provider_secret = str(payload.get("providerApiKey") or "").strip()
    if provider_key and provider_secret:
        secrets[provider_key] = provider_secret

    telegram_bot_token = str(payload.get("telegramBotToken") or "").strip()
    if telegram_enabled and telegram_bot_token:
        secrets["TELEGRAM_BOT_TOKEN"] = telegram_bot_token

    web_key = web_key_map.get(web_search_provider, "")
    web_secret = str(payload.get("webSearchApiKey") or "").strip()
    if web_key and web_secret:
        secrets[web_key] = web_secret
    extra_secrets = payload.get("extraSecrets") or {}
    if isinstance(extra_secrets, dict):
        for raw_key, raw_value in extra_secrets.items():
            key_name = str(raw_key or "").strip()
            value = str(raw_value or "").strip()
            if key_name and value:
                secrets[key_name] = value

    cfg = ConfigManager()
    armorer_telegram_token = str(cfg.get_armorer_telegram_bot_token() or cfg.get_key("TELEGRAM_BOT_TOKEN") or "").strip()
    effective_openclaw_telegram_token = telegram_bot_token or str(
        cfg.get_scoped_secret(agent, "TELEGRAM_BOT_TOKEN", fallback_to_global=False) or ""
    ).strip()
    if telegram_enabled and effective_openclaw_telegram_token and armorer_telegram_token and effective_openclaw_telegram_token == armorer_telegram_token:
        return {
            "ok": False,
            "message": "OpenClaw cannot use the same Telegram bot token as Armorer. Add a dedicated bot token for this agent.",
            "errors": [
                "The OpenClaw Telegram bot token matches Armorer's Telegram bot token. Use a different bot token so the two runtimes do not fight over the same Telegram updates.",
            ],
        }

    matched_pairing_request: dict[str, Any] | None = None
    pairing_codes = {"telegram": pairing_code} if pairing_code and telegram_enabled else None
    if telegram_enabled and not pairing_codes:
        registry = AppRegistry()
        app = registry.get_app(agent)
        if app:
            install_dir = resolve_openclaw_registered_install_path(app.install_path)
            try:
                pending_pairings = discover_openclaw_pairing_requests(install_dir, "telegram")
            except Exception:
                pending_pairings = []
            if len(pending_pairings) == 1:
                detected_code = str(pending_pairings[0].get("code") or "").strip()
                if detected_code:
                    matched_pairing_request = pending_pairings[0]
                    pairing_codes = {"telegram": detected_code}
    elif pairing_codes and telegram_enabled:
        registry = AppRegistry()
        app = registry.get_app(agent)
        if app:
            install_dir = resolve_openclaw_registered_install_path(app.install_path)
            try:
                pending_pairings = discover_openclaw_pairing_requests(install_dir, "telegram")
            except Exception:
                pending_pairings = []
            wanted = str((pairing_codes or {}).get("telegram") or "").strip().upper()
            for item in pending_pairings:
                if str(item.get("code") or "").strip().upper() == wanted:
                    matched_pairing_request = item
                    break
    result = apply_openclaw_config(
        agent,
        config_patch=config_patch,
        secrets=secrets,
        bind_channels=True,
        pairing_codes=pairing_codes,
        unready_skill_action="continue_without_failed",
    )
    if result.get("ok") and telegram_enabled and reuse_identity:
        identity = _armorer_telegram_identity()
        preferred_account = (
            (identity.get("admin_user_ids") or [None])[0]
            or (identity.get("admin_chat_ids") or [None])[0]
            or identity.get("alert_chat_id")
            or ""
        )
        extra_ids = list(dict.fromkeys([
            *list(identity.get("admin_user_ids") or []),
            *list(identity.get("admin_chat_ids") or []),
            str(identity.get("alert_chat_id") or "").strip(),
        ]))
        extra_ids = [item for item in extra_ids if item]
        if preferred_account:
            registry = AppRegistry()
            app = registry.get_app(agent)
            if app:
                install_dir = resolve_openclaw_registered_install_path(app.install_path)
                allowlist_result = seed_openclaw_telegram_allowlist(
                    install_dir,
                    account_id=str(preferred_account),
                    extra_ids=extra_ids,
                )
                result["allowlist_seed"] = allowlist_result
                result["warnings"] = list(result.get("warnings") or []) + list(allowlist_result.get("warnings") or [])
    pairing_status = ((result.get("pairing_approval") or {}).get("statuses") or {}).get("telegram") or {}
    if result.get("ok") and pairing_status.get("approved") and matched_pairing_request:
        detected_account_id = str(matched_pairing_request.get("account_id") or "").strip()
        if detected_account_id:
            registry = AppRegistry()
            app = registry.get_app(agent)
            if app:
                install_dir = resolve_openclaw_registered_install_path(app.install_path)
                allowlist_result = seed_openclaw_telegram_allowlist(
                    install_dir,
                    account_id=detected_account_id,
                    extra_ids=[],
                )
                result["pairing_allowlist_seed"] = allowlist_result
                result["warnings"] = list(result.get("warnings") or []) + list(allowlist_result.get("warnings") or [])
    result["setup"] = openclaw_setup_summary(agent).get("setup", {})
    return result


def save_openclaw_secret(agent: str, key: str, value: str) -> dict[str, Any]:
    payload = set_openclaw_secret(str(agent or "").strip(), str(key or "").strip(), str(value or ""))
    if payload.get("ok") is False:
        return payload
    payload["setup"] = openclaw_setup_summary(agent).get("setup", {})
    return payload


def _openclaw_install_dir(agent: str = "openclaw") -> Path:
    normalized_agent = str(agent or "").strip() or "openclaw"
    ok, message, install_dir = _resolve_openclaw_install_dir(normalized_agent)
    if ok and install_dir is not None:
        return install_dir
    if normalized_agent == "openclaw":
        fallback = Path.cwd() / "installed" / "openclaw"
        if fallback.exists():
            return fallback
        registry = AppRegistry()
        candidates = [
            app
            for app in registry.list_apps()
            if str(app.agent_id or app.name or "").strip().lower() == "openclaw"
        ]
        existing = [resolve_openclaw_registered_install_path(app.install_path) for app in candidates]
        existing = [path for path in existing if path.exists()]
        if len(existing) == 1:
            return existing[0]
    raise FileNotFoundError(message or f"OpenClaw install directory not found for '{normalized_agent}'.")


def _openclaw_sessions_dir(install_dir: Path) -> Path:
    return install_dir / ".openclaw" / "agents" / "main" / "sessions"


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


def _resolve_openclaw_explicit_session_id(session_id: str, install_dir: Path) -> str:
    normalized_session = str(session_id or "").strip()
    if not normalized_session:
        return ""
    store_path = _openclaw_sessions_dir(install_dir) / "sessions.json"
    if not store_path.exists():
        return normalized_session
    try:
        store_text = store_path.read_text(encoding="utf-8", errors="replace")
    except Exception:
        return normalized_session

    escaped = re.escape(f"agent:main:explicit:{normalized_session}")
    pattern = re.compile(
        rf'"{escaped}"\s*:\s*\{{.*?"sessionId"\s*:\s*"([^"]+)"',
        re.DOTALL,
    )
    match = pattern.search(store_text)
    if not match:
        return normalized_session
    resolved = str(match.group(1) or "").strip()
    return resolved or normalized_session


def openclaw_chat_history(session_id: str, limit: int = 60, agent: str = "openclaw") -> dict[str, Any]:
    normalized_session = str(session_id or "").strip()
    if not normalized_session:
        raise ValueError("session_id is required")
    install_dir = _openclaw_install_dir(agent)
    effective_session = _resolve_openclaw_explicit_session_id(normalized_session, install_dir)
    transcript_path = _openclaw_sessions_dir(install_dir) / f"{effective_session}.jsonl"
    if not transcript_path.exists():
        return {"ok": True, "session_id": effective_session, "messages": []}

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
    return {"ok": True, "session_id": effective_session, "messages": trimmed}


def run_openclaw_chat_turn(prompt: str, session_id: str, agent: str = "openclaw") -> dict[str, Any]:
    started_at = time.perf_counter()
    timings: dict[str, float] = {}

    def _mark(stage: str) -> None:
        timings[stage] = round((time.perf_counter() - started_at) * 1000, 2)

    normalized_prompt = str(prompt or "").strip()
    normalized_session = str(session_id or "").strip()
    if not normalized_prompt:
        raise ValueError("prompt is required")
    if not normalized_session:
        raise ValueError("session_id is required")
    normalized_agent = str(agent or "").strip() or "openclaw"
    install_dir = _openclaw_install_dir(normalized_agent)
    effective_session = _resolve_openclaw_explicit_session_id(normalized_session, install_dir)
    _mark("resolve_session")
    config_dir = cli_common.armorer_config_dir()
    guard = _openclaw_web_guard(config_dir)
    conversation_id = f"openclaw:web:{normalized_session}"
    in_scan = guard.inspect_input(normalized_prompt)
    _mark("input_guard")
    guard.append_history(
        conversation_id=conversation_id,
        role="user",
        text=normalized_prompt,
        inspection=in_scan,
    )
    armorer_db.insert_runtime_event(
        config_dir,
        {
            "ts": time.time(),
            "agent_alias": normalized_agent,
            "agent_id": "openclaw",
            "event_type": "chat",
            "subtype": "user_prompt",
            "severity": "warn" if in_scan.suspicious else "info",
            "verdict": "suspicious" if in_scan.suspicious else "observed",
            "raw": {
                "session_id": effective_session,
                "text": in_scan.sanitized_text[:400],
                "reasons": in_scan.reasons,
                "confidence": in_scan.confidence,
            },
        },
    )
    if in_scan.suspicious:
        guard.notify_suspicious(
            channel_id="",
            conversation_id=conversation_id,
            source="openclaw_web_chat",
            snippet=normalized_prompt,
            reasons=in_scan.reasons,
            confidence=in_scan.confidence,
            app_name=normalized_agent,
            input_preview=in_scan.sanitized_text,
        )
    should_block, block_reason = guard.should_block_input(in_scan)
    if should_block:
        _mark("input_blocked")
        message = block_reason or "Blocked by Armorer Guard before reaching OpenClaw."
        guard.append_history(
            conversation_id=conversation_id,
            role="assistant",
            text=message,
            inspection=guard.inspect_operator(message),
        )
        armorer_db.insert_runtime_event(
            config_dir,
            {
                "ts": time.time(),
                "agent_alias": normalized_agent,
                "agent_id": "openclaw",
                "event_type": "chat",
                "subtype": "guard_blocked_prompt",
                "severity": "critical",
                "verdict": "blocked",
                "raw": {
                    "session_id": effective_session,
                    "text": in_scan.sanitized_text[:400],
                    "reasons": in_scan.reasons,
                    "confidence": in_scan.confidence,
                    "block_reason": message,
                },
            },
        )
        history = openclaw_chat_history(effective_session, limit=60, agent=normalized_agent)
        _mark("history_load")
        _mark("total")
        return {
            "ok": True,
            "blocked": True,
            "session_id": effective_session,
            "message": message,
            "raw": {},
            "history": history.get("messages", []),
            "timings_ms": timings,
        }

    try:
        payload = _run_openclaw_agent_via_gateway(
            normalized_prompt,
            effective_session,
            install_dir=install_dir,
            timeout_seconds=270,
        )
        _mark("openclaw_gateway")
    except Exception as gateway_exc:
        _mark("openclaw_gateway_failed")
        raise RuntimeError(str(gateway_exc))
    _mark("parse_openclaw_json")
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
    out_scan = guard.inspect_output(reply_text)
    _mark("output_guard")
    guard.append_history(
        conversation_id=conversation_id,
        role="assistant",
        text=reply_text,
        inspection=out_scan,
    )
    armorer_db.insert_runtime_event(
        config_dir,
        {
            "ts": time.time(),
            "agent_alias": normalized_agent,
            "agent_id": "openclaw",
            "event_type": "chat",
            "subtype": "assistant_reply",
            "severity": "warn" if out_scan.suspicious else "info",
            "verdict": "suspicious" if out_scan.suspicious else "observed",
            "raw": {
                "session_id": effective_session,
                "text": out_scan.sanitized_text[:400],
                "reasons": out_scan.reasons,
                "confidence": out_scan.confidence,
            },
        },
    )
    if out_scan.suspicious:
        guard.notify_suspicious(
            channel_id="",
            conversation_id=conversation_id,
            source="openclaw_web_chat",
            snippet=reply_text,
            reasons=out_scan.reasons,
            confidence=out_scan.confidence,
            app_name=normalized_agent,
            output_preview=out_scan.sanitized_text,
        )

    history = openclaw_chat_history(effective_session, limit=60, agent=normalized_agent)
    _mark("history_load")
    _mark("total")
    return {
        "ok": True,
        "session_id": effective_session,
        "message": out_scan.sanitized_text,
        "raw": payload,
        "history": history.get("messages", []),
        "timings_ms": timings,
    }
