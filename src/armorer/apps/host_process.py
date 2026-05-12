from __future__ import annotations

import json
import os
import signal
import socket
import subprocess
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

from armorer.config import resolve_armorer_config_dir


def _safe_name(value: str) -> str:
    text = str(value or "").strip() or "agent"
    return "".join(ch if ch.isalnum() or ch in {"-", "_", "."} else "_" for ch in text)


def host_process_state_path(alias: str) -> Path:
    return resolve_armorer_config_dir() / "host-processes" / f"{_safe_name(alias)}.json"


def host_process_log_path(alias: str) -> Path:
    return resolve_armorer_config_dir() / "logs" / "host-processes" / f"{_safe_name(alias)}.log"


def is_pid_alive(pid: Any) -> bool:
    try:
        value = int(pid)
    except Exception:
        return False
    if value <= 0:
        return False
    try:
        stat = subprocess.run(
            ["ps", "-p", str(value), "-o", "stat="],
            capture_output=True,
            text=True,
            timeout=2,
        )
        if stat.returncode == 0 and "Z" in (stat.stdout or ""):
            return False
    except Exception:
        pass
    try:
        os.kill(value, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except Exception:
        return False


def _port_is_available(port: int, host: str = "0.0.0.0") -> bool:
    if port <= 0 or port > 65535:
        return False
    connect_hosts = ("127.0.0.1", "::1")
    for connect_host in connect_hosts:
        family = socket.AF_INET6 if ":" in connect_host else socket.AF_INET
        try:
            with socket.socket(family, socket.SOCK_STREAM) as probe:
                probe.settimeout(0.2)
                if probe.connect_ex((connect_host, port)) == 0:
                    return False
        except OSError:
            pass
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.bind((host, port))
            return True
    except OSError:
        return False


def _find_available_port(*, preferred: Any = None, start: int = 3301, end: int = 3399) -> int:
    candidates: List[int] = []
    try:
        preferred_int = int(str(preferred).strip()) if preferred is not None and str(preferred).strip() else 0
    except Exception:
        preferred_int = 0
    if preferred_int:
        candidates.append(preferred_int)
    candidates.extend(port for port in range(start, end + 1) if port not in candidates)
    for port in candidates:
        if _port_is_available(port):
            return port
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def read_host_process_state(alias: str) -> Dict[str, Any]:
    path = host_process_state_path(alias)
    try:
        data = json.loads(path.read_text())
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def write_host_process_state(alias: str, state: Dict[str, Any]) -> None:
    path = host_process_state_path(alias)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(state, indent=2) + "\n")


def clear_host_process_state(alias: str) -> None:
    try:
        host_process_state_path(alias).unlink(missing_ok=True)
    except Exception:
        pass


def host_process_status(alias: str) -> Dict[str, Any]:
    state = read_host_process_state(alias)
    pid = state.get("pid")
    alive = is_pid_alive(pid)
    if state and not alive:
        state["stale"] = True
    return {
        "state": "running" if alive else "not_running",
        "summary": f"Running (pid {pid})" if alive else "Not running",
        "health": "running" if alive else "unknown",
        "stale": bool(state.get("stale")),
        "pid": pid if alive else None,
        "log_path": state.get("log_path") or str(host_process_log_path(alias)),
        "started_at": state.get("started_at") if alive else None,
        "host_process": state,
    }


def start_host_process(
    *,
    alias: str,
    agent_id: str,
    install_dir: Path,
    command: str,
    env: Optional[Dict[str, str]] = None,
) -> Dict[str, Any]:
    current = host_process_status(alias)
    if current.get("state") == "running":
        return {"ok": True, "already_running": True, **current, "status": current}

    log_path = host_process_log_path(alias)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    install_dir = Path(install_dir).resolve()
    run_env = os.environ.copy()
    if env:
        run_env.update({str(k): str(v) for k, v in env.items()})
    run_env.setdefault("ARMORER_MANAGED_AGENT_ALIAS", alias)
    run_env.setdefault("ARMORER_MANAGED_AGENT_ID", agent_id)
    managed_env: Dict[str, str] = {}
    if str(agent_id or "").strip().lower() == "nanoclaw":
        # NanoClaw's webhook server defaults to 3000, which is Armorer UI's
        # default port. Managed starts pick an available local port instead of
        # assuming a fixed alternate port is always free.
        selected_port = _find_available_port(preferred=run_env.get("WEBHOOK_PORT"))
        run_env["WEBHOOK_PORT"] = str(selected_port)
        managed_env["WEBHOOK_PORT"] = str(selected_port)

    log_fh = open(log_path, "a", encoding="utf-8")
    log_fh.write(f"\n[armorer] starting {alias}: {command}\n")
    if managed_env:
        log_fh.write(f"[armorer] managed environment: {json.dumps(managed_env, sort_keys=True)}\n")
    log_fh.flush()
    proc = subprocess.Popen(
        command,
        cwd=install_dir,
        env=run_env,
        shell=True,
        stdout=log_fh,
        stderr=subprocess.STDOUT,
        stdin=subprocess.DEVNULL,
        start_new_session=(os.name != "nt"),
        text=True,
    )
    log_fh.close()
    state = {
        "alias": alias,
        "agent_id": agent_id,
        "pid": proc.pid,
        "command": command,
        "cwd": str(install_dir),
        "log_path": str(log_path),
        "started_at": time.time(),
        "managed_env": managed_env,
    }
    write_host_process_state(alias, state)
    time.sleep(0.5)
    status = host_process_status(alias)
    return {"ok": True, "already_running": False, **status, "status": status}


def stop_host_process(alias: str, *, timeout_seconds: float = 8.0) -> Dict[str, Any]:
    state = read_host_process_state(alias)
    pid = state.get("pid")
    if not is_pid_alive(pid):
        clear_host_process_state(alias)
        return {"ok": True, "stopped": False, "message": "Host process was not running."}

    pid_int = int(pid)
    try:
        if os.name != "nt":
            os.killpg(os.getpgid(pid_int), signal.SIGTERM)
        else:
            os.kill(pid_int, signal.SIGTERM)
    except Exception:
        try:
            os.kill(pid_int, signal.SIGTERM)
        except Exception:
            pass

    deadline = time.time() + timeout_seconds
    while time.time() < deadline:
        if not is_pid_alive(pid_int):
            clear_host_process_state(alias)
            return {"ok": True, "stopped": True, "message": "Host process stopped."}
        time.sleep(0.2)

    try:
        if os.name != "nt":
            os.killpg(os.getpgid(pid_int), signal.SIGKILL)
        else:
            os.kill(pid_int, signal.SIGKILL)
    except Exception:
        try:
            os.kill(pid_int, signal.SIGKILL)
        except Exception:
            pass
    clear_host_process_state(alias)
    return {"ok": True, "stopped": True, "message": "Host process killed after timeout."}


def nanoclaw_child_containers(
    *,
    alias: str,
    agent_id: str,
    install_dir: Path,
    confident_only: bool = False,
) -> List[Dict[str, str]]:
    install_text = str(Path(install_dir).resolve())
    agent = str(agent_id or "").strip().lower()
    alias_l = str(alias or "").strip().lower()
    try:
        res = subprocess.run(
            [
                "docker",
                "ps",
                "-a",
                "--format",
                '{{.ID}}\t{{.Names}}\t{{.Status}}\t{{.Image}}\t{{.Label "com.docker.compose.project.working_dir"}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "io.nanoclaw.install_dir"}}\t{{.Label "ai.nanoclaw.install_dir"}}',
            ],
            capture_output=True,
            text=True,
            timeout=8,
            check=False,
        )
    except Exception:
        return []
    if res.returncode != 0:
        return []

    out: List[Dict[str, str]] = []
    for line in (res.stdout or "").splitlines():
        parts = line.split("\t")
        if len(parts) < 8:
            continue
        cid, name, status, image, working_dir, project, label_install_a, label_install_b = parts[:8]
        lower_name = name.lower()
        lower_project = project.lower()
        lower_image = image.lower()
        evidence: List[str] = []
        if install_text and install_text in {working_dir, label_install_a, label_install_b}:
            evidence.append("install-label")
        if install_text and install_text in working_dir:
            evidence.append("compose-working-dir")
        if lower_project and lower_project in {alias_l, agent}:
            evidence.append("project")
        if lower_name.startswith(f"{alias_l}-") and ("nanoclaw" in lower_image or "nanoclaw" in lower_project):
            evidence.append("name-prefix")
        if lower_name.startswith(f"{agent}-") and agent == "nanoclaw":
            evidence.append("agent-prefix")

        confident = any(item in evidence for item in {"install-label", "compose-working-dir", "project"})
        observed = confident or bool(evidence)
        if not observed or (confident_only and not confident):
            continue
        out.append(
            {
                "id": cid,
                "name": name,
                "status": status,
                "image": image,
                "project": project,
                "confident": confident,
                "confidence": "confident" if confident else "observed",
                "evidence": ",".join(evidence),
                "reason": ",".join(evidence),
            }
        )
    return out


def remove_confident_nanoclaw_containers(*, alias: str, agent_id: str, install_dir: Path) -> List[Dict[str, str]]:
    containers = nanoclaw_child_containers(
        alias=alias,
        agent_id=agent_id,
        install_dir=install_dir,
        confident_only=True,
    )
    ids = [item["id"] for item in containers if item.get("id")]
    if not ids:
        return []
    subprocess.run(["docker", "rm", "-f", *ids], capture_output=True, text=True, timeout=20, check=False)
    return containers
