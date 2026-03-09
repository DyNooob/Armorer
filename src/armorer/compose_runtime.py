from __future__ import annotations

import shlex
import subprocess
from pathlib import Path
from typing import Any, Dict, List, Optional

import yaml


def load_compose_services(install_dir: Path) -> Dict[str, Any]:
    for name in ("docker-compose.yml", "docker-compose.yaml"):
        compose_path = install_dir / name
        if not compose_path.exists():
            continue
        try:
            data = yaml.safe_load(compose_path.read_text()) or {}
        except Exception:
            return {}
        services = data.get("services", {})
        return services if isinstance(services, dict) else {}
    return {}


def is_status_like_command(run_args: List[str]) -> bool:
    tokens = [str(arg).strip().lower() for arg in (run_args or []) if str(arg).strip()]
    if not tokens:
        return False
    if tokens[0] in {"status", "doctor", "health", "probe"}:
        return True
    if len(tokens) >= 2 and tokens[0] in {"gateway", "channels"} and tokens[1] in {"status", "probe"}:
        return True
    return False


def is_setup_like_command(run_args: List[str]) -> bool:
    tokens = [str(arg).strip().lower() for arg in (run_args or []) if str(arg).strip()]
    if not tokens:
        return False
    first = tokens[0]
    if first in {"configure", "config", "setup", "onboard", "init"}:
        return True
    if len(tokens) >= 2 and first in {"config", "channels", "models", "devices", "pairing"}:
        if tokens[1] in {"configure", "setup", "login", "bind", "connect", "init"}:
            return True
    return False


def compose_service_is_running(install_dir: Path, service_name: str) -> bool:
    result = subprocess.run(
        ["docker", "compose", "ps", "--status", "running", "-q", service_name],
        cwd=install_dir,
        capture_output=True,
        text=True,
    )
    return bool(result.stdout.strip())


def resolve_exec_delegate_service(
    install_dir: Path,
    services_data: Dict[str, Any],
    service_name: str,
    run_args: List[str],
    *,
    allow_any_command: bool = False,
) -> Optional[Dict[str, Any]]:
    if not allow_any_command and not is_status_like_command(run_args):
        return None
    svc_cfg = services_data.get(service_name, {})
    if not isinstance(svc_cfg, dict):
        return None
    network_mode = str(svc_cfg.get("network_mode", "") or "").strip()
    if not network_mode.lower().startswith("service:"):
        return None
    delegate = network_mode.split(":", 1)[1].strip()
    if not delegate or delegate == service_name:
        return None
    entrypoint = svc_cfg.get("entrypoint") or []
    if isinstance(entrypoint, str):
        entrypoint = shlex.split(entrypoint)
    if not isinstance(entrypoint, list) or not entrypoint:
        return None
    if not compose_service_is_running(install_dir, delegate):
        return None
    return {
        "service": delegate,
        "command": [str(token) for token in entrypoint] + list(run_args),
    }


def resolve_setup_delegate_run(
    services_data: Dict[str, Any],
    service_name: str,
    run_args: List[str],
) -> Optional[Dict[str, Any]]:
    if not is_setup_like_command(run_args):
        return None
    svc_cfg = services_data.get(service_name, {})
    if not isinstance(svc_cfg, dict):
        return None
    network_mode = str(svc_cfg.get("network_mode", "") or "").strip()
    if not network_mode.lower().startswith("service:"):
        return None
    delegate = network_mode.split(":", 1)[1].strip()
    if not delegate or delegate == service_name:
        return None
    delegate_cfg = services_data.get(delegate, {})
    if not isinstance(delegate_cfg, dict):
        return None
    svc_image = str(svc_cfg.get("image", "") or "").strip()
    delegate_image = str(delegate_cfg.get("image", "") or "").strip()
    if svc_image and delegate_image and svc_image != delegate_image:
        return None
    entrypoint = svc_cfg.get("entrypoint") or []
    if isinstance(entrypoint, str):
        entrypoint = shlex.split(entrypoint)
    if not isinstance(entrypoint, list) or not entrypoint:
        return None
    return {
        "service": delegate,
        "entrypoint": [str(token) for token in entrypoint],
        "command": list(run_args),
    }


def build_compose_service_command(
    install_dir: Path,
    services_data: Dict[str, Any],
    service_name: str,
    run_args: List[str],
    *,
    use_service_ports: bool = True,
    prefer_exec_delegate: bool = True,
    allow_any_exec_delegate: bool = False,
    no_deps_for_setup: bool = True,
) -> Dict[str, Any]:
    setup_delegate = resolve_setup_delegate_run(services_data, service_name, run_args)
    if setup_delegate:
        return {
            "delegate": None,
            "cmd": [
                "docker",
                "compose",
                "run",
                "--rm",
                "--no-deps",
                "--entrypoint",
                shlex.join(setup_delegate["entrypoint"]),
                setup_delegate["service"],
                *setup_delegate["command"],
            ],
        }
    delegate = None
    if prefer_exec_delegate:
        delegate = resolve_exec_delegate_service(
            install_dir,
            services_data,
            service_name,
            run_args,
            allow_any_command=allow_any_exec_delegate,
        )
    if delegate:
        return {
            "delegate": delegate,
            "cmd": ["docker", "compose", "exec", "-T", delegate["service"], *delegate["command"]],
        }
    cmd = ["docker", "compose", "run", "--rm"]
    if no_deps_for_setup and is_setup_like_command(run_args):
        cmd.append("--no-deps")
    if use_service_ports:
        cmd.append("--service-ports")
    cmd.extend([service_name, *run_args])
    return {"delegate": None, "cmd": cmd}


def recreate_compose_service(install_dir: Path, service_name: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["docker", "compose", "up", "-d", "--force-recreate", service_name],
        cwd=install_dir,
        capture_output=True,
        text=True,
        check=False,
    )
