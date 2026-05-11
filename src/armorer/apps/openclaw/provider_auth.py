from __future__ import annotations

import errno
import fcntl
import json
import os
import pty
import re
import select
import shlex
import shutil
import signal
import subprocess
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, Optional
from urllib.parse import parse_qs, urlparse

from armorer.compose_runtime import build_compose_service_command, load_compose_services

PROVIDER_AUTH_FLOWS: Dict[str, Dict[str, Any]] = {
    "openai-codex": {
        "login_command": ["models", "auth", "login", "--provider", "openai-codex"],
        "check_command": ["models", "status", "--json"],
        "interactive_required": True,
    },
}

_URL_PATTERN = re.compile(r"https?://[^\s<>()\"']+")
_ANSI_PATTERN = re.compile(r"\x1B[@-_][0-?]*[ -/]*[@-~]")
_INPUT_PROMPTS = (
    "paste the redirect url",
    "paste redirect url",
    "paste the callback url",
    "paste callback url",
    "paste the authorization code",
    "authorization code (or full redirect url)",
    "paste the code",
    "paste code",
    "enter the code",
    "enter code",
)
_AUTH_SESSIONS: Dict[str, "ProviderAuthSession"] = {}
_AUTH_LOCK = threading.Lock()
PROVIDER_AUTH_STATUS_TIMEOUT_SECONDS = 4


def _display_command(args: list[str]) -> str:
    return f"openclaw {shlex.join(args)}"


def _armorer_run_command(agent_alias: str, args: list[str]) -> str:
    alias = str(agent_alias or "openclaw").strip() or "openclaw"
    return f"armorer run {alias} -- {shlex.join(args)}"


def _clean_terminal_text(text: str) -> str:
    cleaned = _ANSI_PATTERN.sub("", str(text or ""))
    cleaned = cleaned.replace("\r", "\n")
    return cleaned


def _compact_terminal_text(text: str) -> str:
    cleaned = _clean_terminal_text(text)
    return "".join(part for part in cleaned.splitlines())


def _last_non_empty_line(text: str) -> str:
    for line in reversed(_clean_terminal_text(text).splitlines()):
        stripped = line.strip()
        if stripped:
            return stripped
    return ""


def _meaningful_recent_output(text: str, *, auth_url: str = "", needs_input: bool = False) -> list[str]:
    cleaned = _clean_terminal_text(text)
    compact = _compact_terminal_text(text)
    lines: list[str] = []
    for raw in cleaned.splitlines():
        stripped = " ".join(raw.split()).strip()
        if len(stripped) < 3:
            continue
        if len(stripped) == 3 and stripped.startswith("[") and stripped.endswith("]"):
            continue
        alnum_count = sum(char.isalnum() for char in stripped)
        if alnum_count < 2:
            continue
        lines.append(stripped)
    if lines:
        tail = lines[-12:]
        single_char_ratio = sum(len(line) == 1 for line in tail) / max(len(tail), 1)
        if single_char_ratio < 0.3:
            return tail

    normalized: list[str] = []
    bind_match = re.search(r"Failed to bind .*?manual paste\.", compact, re.IGNORECASE)
    if bind_match:
        normalized.append(bind_match.group(0).strip())
    if "oauth url ready" in compact.lower():
        normalized.append("OAuth URL ready")
    if auth_url:
        normalized.append(f"Open this URL in your browser: {auth_url}")
    if needs_input or any(prompt in compact.lower() for prompt in _INPUT_PROMPTS):
        normalized.append("Paste the final redirect URL or auth code from the provider sign-in flow.")
    if not normalized:
        fallback = _last_non_empty_line(cleaned)
        if fallback:
            normalized.append(fallback)
    deduped: list[str] = []
    for item in normalized:
        if item and item not in deduped:
            deduped.append(item)
    return deduped[-12:]


def _auth_redirect_details(auth_url: str) -> tuple[str, str, bool]:
    if not auth_url:
        return "", "", False
    try:
        parsed = urlparse(auth_url)
        redirect_values = parse_qs(parsed.query).get("redirect_uri") or []
        redirect_uri = str(redirect_values[0] or "").strip() if redirect_values else ""
        redirect_host = (urlparse(redirect_uri).hostname or "").strip().lower() if redirect_uri else ""
        manual_capture_required = redirect_host in {"localhost", "127.0.0.1", "::1"}
        return redirect_uri, redirect_host, manual_capture_required
    except Exception:
        return "", "", False


def _extract_openclaw_json(text: str) -> Dict[str, Any]:
    raw = str(text or "").strip()
    if not raw:
        return {}
    try:
        data = json.loads(raw)
        return data if isinstance(data, dict) else {}
    except Exception:
        pass
    start = raw.find("{")
    end = raw.rfind("}")
    if start != -1 and end != -1 and end > start:
        try:
            data = json.loads(raw[start : end + 1])
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}
    return {}


def _run_openclaw_cli_json(
    install_dir: Path,
    args: list[str],
    *,
    timeout: int = PROVIDER_AUTH_STATUS_TIMEOUT_SECONDS,
) -> subprocess.CompletedProcess[str]:
    services = load_compose_services(install_dir)
    built = build_compose_service_command(
        install_dir,
        services,
        "openclaw-cli",
        args,
        use_service_ports=False,
        prefer_exec_delegate=True,
        allow_any_exec_delegate=True,
    )
    try:
        return subprocess.run(
            built["cmd"],
            cwd=install_dir,
            capture_output=True,
            text=True,
            check=False,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as exc:
        return subprocess.CompletedProcess(
            built["cmd"],
            124,
            stdout=str(exc.stdout or ""),
            stderr=f"Timed out after {timeout}s while running: {' '.join(args)}",
        )


def provider_auth_statuses(install_dir: Path, agent_alias: str = "openclaw") -> Dict[str, Dict[str, Any]]:
    snapshot = _run_openclaw_cli_json(install_dir, ["models", "status", "--json"])
    payload = _extract_openclaw_json(snapshot.stdout or snapshot.stderr or "")
    detail = str(snapshot.stderr or snapshot.stdout or "").strip()
    auth = payload.get("auth") if isinstance(payload, dict) else {}
    missing_in_use = {
        str(item).strip()
        for item in (auth.get("missingProvidersInUse") if isinstance(auth, dict) else []) or []
        if str(item).strip()
    }
    oauth = auth.get("oauth") if isinstance(auth, dict) else {}
    oauth_providers = oauth.get("providers") if isinstance(oauth, dict) else []
    oauth_map = {
        str(item.get("provider") or "").strip(): item
        for item in (oauth_providers if isinstance(oauth_providers, list) else [])
        if isinstance(item, dict) and str(item.get("provider") or "").strip()
    }

    statuses: Dict[str, Dict[str, Any]] = {}
    for provider, meta in PROVIDER_AUTH_FLOWS.items():
        oauth_entry = oauth_map.get(provider) or {}
        status = str(oauth_entry.get("status") or "").strip().lower()
        profiles = oauth_entry.get("profiles") if isinstance(oauth_entry.get("profiles"), list) else []
        missing = provider in missing_in_use or status in {"missing", "invalid", "expired", "error", "unusable", "revoked"}
        ready = bool(payload) and not missing and (bool(profiles) or status in {"ok", "ready", "configured", "active", "valid"})
        if not payload:
            if snapshot.returncode == 124:
                status_value = "runtime_timeout"
                message = (
                    "OpenClaw is still starting or did not answer quickly enough. "
                    "Wait a few seconds, then verify Codex login again."
                )
            else:
                status_value = "runtime_unreachable"
                last_detail = detail.splitlines()[-1] if detail else ""
                lowered = last_detail.lower()
                if "cannot connect to the docker daemon" in lowered:
                    message = "Docker is not available to OpenClaw yet. Start Docker, then verify Codex login again."
                elif "no such service" in lowered:
                    message = (
                        "OpenClaw is installed, but its CLI service is not available yet. "
                        "Start OpenClaw, then verify Codex login again."
                    )
                elif "is not running" in lowered:
                    message = "OpenClaw is installed but not running yet. Start OpenClaw, then verify Codex login again."
                else:
                    message = "OpenClaw could not report Codex login status yet. Start OpenClaw, then verify again."
        elif missing:
            status_value = "missing"
            message = (
                "Codex login is not complete yet. "
                f"Run `{_armorer_run_command(agent_alias, meta['login_command'])}` on the machine where OpenClaw is installed, "
                "then click Verify Codex login."
            )
        elif ready:
            status_value = status or "configured"
            message = "Codex login is ready. OpenClaw has a saved Codex auth profile."
        else:
            status_value = status or "unknown"
            message = "Armorer could not confirm Codex login yet. Run the login command, then verify again."
        statuses[provider] = {
            "provider": provider,
            "required": True,
            "ready": ready,
            "status": status_value,
            "message": message,
            "detail": detail.splitlines()[-1] if detail else "",
            "interactive_required": bool(meta.get("interactive_required")),
            "login_command": _armorer_run_command(agent_alias, meta["login_command"]),
            "check_command": _armorer_run_command(agent_alias, meta["check_command"]),
            "setup_kind": "cli_oauth",
            "action_label": "Verify Codex login",
            "profiles": [str(item).strip() for item in profiles if str(item).strip()],
            "missing_in_use": missing,
            "checked": bool(payload),
        }
    return statuses


def _provider_runtime_preflight(install_dir: Path, provider: str) -> tuple[bool, str]:
    flow = PROVIDER_AUTH_FLOWS.get(provider)
    if not flow:
        return False, f"Armorer does not support interactive auth for provider '{provider}' yet."
    if not install_dir.exists():
        return False, f"OpenClaw install path does not exist: {install_dir}"
    try:
        services = load_compose_services(install_dir)
    except Exception as exc:
        return False, f"Armorer could not inspect the OpenClaw runtime: {exc}"
    if "openclaw-cli" not in services and "openclaw-gateway" not in services:
        return False, "OpenClaw runtime services are not available in this install."
    probe = _run_openclaw_cli_json(install_dir, list(flow["check_command"]), timeout=30)
    payload = _extract_openclaw_json(probe.stdout or probe.stderr or "")
    if probe.returncode == 0 or payload:
        return True, ""
    detail = _last_non_empty_line(probe.stderr or probe.stdout or "")
    lowered = detail.lower()
    if "cannot connect to the docker daemon" in lowered:
        return False, "Docker is not available from the OpenClaw runtime yet. Start Docker and try again."
    if "no such service" in lowered:
        return False, "The OpenClaw runtime is missing its expected CLI service."
    if "is not running" in lowered:
        return False, "The OpenClaw runtime is installed but not running yet."
    if probe.returncode == 124:
        return False, "OpenClaw did not respond in time while checking provider auth readiness."
    return False, detail or "Armorer could not reach the OpenClaw runtime to start provider authentication."


@dataclass
class ProviderAuthSession:
    session_id: str
    agent: str
    provider: str
    install_dir: Path
    process: subprocess.Popen[bytes]
    master_fd: int
    login_command: list[str]
    started_at: float
    state: str = "running"
    auth_url: str = ""
    needs_input: bool = False
    prompt: str = ""
    output: str = ""
    message: str = ""
    auth_ready: bool = False
    prompt_scan_offset: int = 0
    exit_code: Optional[int] = None
    last_update_at: float = field(default_factory=time.time)
    completed_at: Optional[float] = None

    def snapshot(self) -> Dict[str, Any]:
        redirect_uri, redirect_host, manual_capture_required = _auth_redirect_details(self.auth_url)
        return {
            "ok": True,
            "session_id": self.session_id,
            "agent": self.agent,
            "provider": self.provider,
            "running": self.state in {"running", "awaiting_input"},
            "state": self.state,
            "auth_url": self.auth_url,
            "needs_input": self.needs_input,
            "prompt": self.prompt,
            "message": self.message,
            "auth_ready": self.auth_ready,
            "redirect_uri": redirect_uri,
            "redirect_host": redirect_host,
            "manual_callback_capture_required": manual_capture_required,
            "exit_code": self.exit_code,
            "started_at": self.started_at,
            "last_update_at": self.last_update_at,
            "completed_at": self.completed_at,
            "login_command": _display_command(self.login_command),
            "recent_output": _meaningful_recent_output(
                self.output,
                auth_url=self.auth_url,
                needs_input=self.needs_input,
            ),
        }


def _session_key(agent: str, provider: str) -> str:
    return f"{agent}:{provider}"


def _cleanup_session(session: ProviderAuthSession) -> None:
    try:
        os.close(session.master_fd)
    except Exception:
        pass


def _read_session_output(session: ProviderAuthSession) -> None:
    previous_length = len(session.output)
    chunks: list[str] = []
    while True:
        try:
            ready, _, _ = select.select([session.master_fd], [], [], 0)
        except Exception:
            break
        if not ready:
            break
        try:
            data = os.read(session.master_fd, 4096)
        except OSError as exc:
            if exc.errno in {errno.EIO, errno.EBADF}:
                break
            raise
        if not data:
            break
        chunks.append(data.decode("utf-8", errors="replace"))
    if not chunks:
        return
    text = "".join(chunks)
    session.output = (session.output + text)[-24000:]
    if previous_length > len(session.output):
        session.prompt_scan_offset = max(0, session.prompt_scan_offset - (previous_length - len(session.output)))
    session.last_update_at = time.time()
    cleaned = _clean_terminal_text(session.output)
    compact = _compact_terminal_text(session.output)
    urls = _URL_PATTERN.findall(cleaned)
    preferred = next(
        (
            item
            for item in urls
            if (urlparse(item).hostname or "").strip().lower() not in {"127.0.0.1", "localhost"}
        ),
        "",
    )
    if preferred:
        session.auth_url = preferred
    elif not session.auth_url and urls:
        session.auth_url = urls[0]
    prompt_window = session.output[session.prompt_scan_offset:]
    prompt_window_clean = _clean_terminal_text(prompt_window)
    prompt_window_compact = _compact_terminal_text(prompt_window)
    combined = f"{prompt_window_clean}\n{prompt_window_compact}".lower()
    needs_input = any(prompt in combined for prompt in _INPUT_PROMPTS)
    session.needs_input = needs_input and not session.auth_ready
    if session.needs_input:
        session.state = "awaiting_input"
        session.prompt = "Paste the final redirect URL or auth code from the provider sign-in flow."
    elif session.state == "awaiting_input":
        session.state = "running"
        session.prompt = ""


def _refresh_session_state(session: ProviderAuthSession) -> None:
    _read_session_output(session)
    returncode = session.process.poll()
    if returncode is None:
        if session.state not in {"awaiting_input"}:
            session.state = "running"
        if not session.message:
            session.message = "OpenClaw is waiting for provider authentication."
        return
    session.exit_code = returncode
    session.completed_at = time.time()
    auth_status = provider_auth_statuses(session.install_dir, session.agent).get(session.provider) or {}
    session.auth_ready = bool(auth_status.get("ready"))
    if session.auth_ready:
        session.state = "ready"
        session.message = str(auth_status.get("message") or "Provider authentication is complete.")
    elif returncode == 0:
        session.state = "completed"
        session.message = str(auth_status.get("message") or "Provider auth flow finished, but Armorer still could not verify it.")
    else:
        session.state = "failed"
        last_line = ""
        for line in reversed(session.output.splitlines()):
            stripped = line.strip()
            if stripped:
                last_line = stripped
                break
        session.message = last_line or str(auth_status.get("message") or "Provider auth flow failed.")
    _cleanup_session(session)


def _start_provider_auth_process(install_dir: Path, provider: str) -> ProviderAuthSession:
    flow = PROVIDER_AUTH_FLOWS.get(provider)
    if not flow:
        raise RuntimeError(f"Armorer does not support interactive auth for provider '{provider}' yet.")
    services = load_compose_services(install_dir)
    if "openclaw-cli" not in services and "openclaw-gateway" not in services:
        raise RuntimeError("OpenClaw runtime services are not available in this install.")
    built = build_compose_service_command(
        install_dir,
        services,
        "openclaw-cli",
        list(flow["login_command"]),
        use_service_ports=False,
        prefer_exec_delegate=True,
        allow_any_exec_delegate=True,
    )
    cmd = list(built["cmd"])
    if len(cmd) >= 4 and cmd[:3] == ["docker", "compose", "exec"] and cmd[3] == "-T":
        cmd = cmd[:3] + cmd[4:]
    if shutil.which("script"):
        # `script` forces an interactive pseudo-terminal around Docker compose,
        # which is required for OpenClaw's OAuth login flows.
        cmd = ["script", "-q", "-c", shlex.join(cmd), "/dev/null"]
    master_fd, slave_fd = pty.openpty()
    flags = fcntl.fcntl(master_fd, fcntl.F_GETFL)
    fcntl.fcntl(master_fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)
    process = subprocess.Popen(
        cmd,
        cwd=install_dir,
        stdin=slave_fd,
        stdout=slave_fd,
        stderr=slave_fd,
        close_fds=True,
        start_new_session=True,
    )
    os.close(slave_fd)
    return ProviderAuthSession(
        session_id=str(uuid.uuid4()),
        agent="",
        provider=provider,
        install_dir=install_dir,
        process=process,
        master_fd=master_fd,
        login_command=list(flow["login_command"]),
        started_at=time.time(),
        message="OpenClaw is starting the provider auth flow.",
    )


def provider_auth_session_status(agent: str, install_dir: Path, provider: str) -> Dict[str, Any]:
    flow = PROVIDER_AUTH_FLOWS.get(provider)
    auth_status = provider_auth_statuses(install_dir, agent).get(provider) or {}
    key = _session_key(agent, provider)
    with _AUTH_LOCK:
        session = _AUTH_SESSIONS.get(key)
        if session:
            _refresh_session_state(session)
            if session.state in {"ready", "completed", "failed", "cancelled"} and session.completed_at and time.time() - session.completed_at > 300:
                _AUTH_SESSIONS.pop(key, None)
        session = _AUTH_SESSIONS.get(key)
        snapshot = session.snapshot() if session else None
    return {
        "ok": True,
        "provider": provider,
        "supported": bool(flow),
        "auth": auth_status,
        "session": snapshot,
    }


def start_provider_auth_session(agent: str, install_dir: Path, provider: str) -> Dict[str, Any]:
    preflight_ok, preflight_message = _provider_runtime_preflight(install_dir, provider)
    if not preflight_ok:
        return {
            "ok": False,
            "provider": provider,
            "session": None,
            "message": preflight_message,
        }
    auth_status = provider_auth_statuses(install_dir).get(provider) or {}
    if auth_status.get("ready"):
        return {
            "ok": True,
            "provider": provider,
            "auth": auth_status,
            "session": None,
            "message": str(auth_status.get("message") or "Provider authentication is already complete."),
        }
    key = _session_key(agent, provider)
    with _AUTH_LOCK:
        session = _AUTH_SESSIONS.get(key)
        if session:
            _refresh_session_state(session)
            if session.state in {"running", "awaiting_input"}:
                return {
                    "ok": True,
                    "provider": provider,
                    "auth": provider_auth_statuses(install_dir, agent).get(provider) or auth_status,
                    "session": session.snapshot(),
                    "message": session.message,
                }
        session = _start_provider_auth_process(install_dir, provider)
        session.agent = agent
        _AUTH_SESSIONS[key] = session
        _refresh_session_state(session)
        return {
            "ok": True,
            "provider": provider,
            "auth": provider_auth_statuses(install_dir, agent).get(provider) or auth_status,
            "session": session.snapshot(),
            "message": session.message,
        }


def submit_provider_auth_input(agent: str, install_dir: Path, provider: str, session_id: str, text: str) -> Dict[str, Any]:
    key = _session_key(agent, provider)
    with _AUTH_LOCK:
        session = _AUTH_SESSIONS.get(key)
        if not session or session.session_id != session_id:
            return {
                "ok": False,
                "message": "That provider auth session is no longer active. Start it again.",
            }
        _refresh_session_state(session)
        if session.state not in {"running", "awaiting_input"}:
            return {
                "ok": False,
                "message": "That provider auth session is no longer waiting for input.",
            }
        payload = f"{str(text or '').strip()}\n".encode("utf-8")
        os.write(session.master_fd, payload)
        session.needs_input = False
        session.prompt = ""
        session.state = "running"
        session.prompt_scan_offset = len(session.output)
        session.message = "Armorer sent the provider callback details to OpenClaw."
        _refresh_session_state(session)
        return {
            "ok": True,
            "provider": provider,
            "auth": provider_auth_statuses(install_dir, agent).get(provider) or {},
            "session": session.snapshot(),
            "message": session.message,
        }


def cancel_provider_auth_session(agent: str, install_dir: Path, provider: str, session_id: str = "") -> Dict[str, Any]:
    key = _session_key(agent, provider)
    with _AUTH_LOCK:
        session = _AUTH_SESSIONS.get(key)
        if not session:
            return {"ok": True, "message": "No provider auth session was active."}
        if session_id and session.session_id != session_id:
            return {"ok": False, "message": "That provider auth session no longer matches the active one."}
        try:
            os.killpg(session.process.pid, signal.SIGTERM)
        except Exception:
            pass
        session.state = "cancelled"
        session.completed_at = time.time()
        session.message = "Provider auth flow cancelled."
        _cleanup_session(session)
        _AUTH_SESSIONS.pop(key, None)
        return {
            "ok": True,
            "provider": provider,
            "auth": provider_auth_statuses(install_dir, agent).get(provider) or {},
            "session": None,
            "message": session.message,
        }
