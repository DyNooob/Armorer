from __future__ import annotations

import json
import os
import signal
import subprocess
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

import yaml

from armorer.openclaw_config import resolve_openclaw_runtime_image_from_compose_dir


MODEL_DISCOVERY_TIMEOUT_SECONDS = int(os.getenv("ARMORER_OPENCLAW_MODEL_DISCOVERY_TIMEOUT_SECONDS", "60"))


def extract_json_object(text: str) -> Optional[Any]:
    raw = str(text or "").strip()
    if not raw:
        return None
    decoder = json.JSONDecoder()
    for idx, ch in enumerate(raw):
        if ch not in "[{":
            continue
        try:
            parsed, _ = decoder.raw_decode(raw[idx:])
            return parsed
        except Exception:
            continue
    return None


def openclaw_runtime_mount_path(install_dir: Path, run_env: Dict[str, str], env_key: str, default_relative: str) -> Path:
    from dotenv import dotenv_values

    raw = str(run_env.get(env_key) or "").strip()
    if not raw:
        env_values = dotenv_values(install_dir / ".env")
        raw = str(env_values.get(env_key) or "").strip()
    if not raw:
        raw = default_relative
    path = Path(raw).expanduser()
    if not path.is_absolute():
        path = (install_dir / path).resolve()
    return path


def openclaw_runtime_image(install_dir: Path, run_env: Dict[str, str]) -> str:
    return resolve_openclaw_runtime_image_from_compose_dir(install_dir, run_env)


def _run_discovery_command(
    cmd: List[str],
    *,
    cwd: Path,
    env: Dict[str, str],
    timeout: int,
    cleanup_container: str = "",
) -> subprocess.CompletedProcess[str]:
    popen_kwargs: Dict[str, Any] = {}
    if os.name != "nt":
        popen_kwargs["start_new_session"] = True
    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        **popen_kwargs,
    )
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        if proc.poll() is None:
            try:
                if os.name != "nt":
                    os.killpg(proc.pid, signal.SIGKILL)
                else:
                    proc.kill()
            except Exception:
                proc.kill()
        stdout, stderr = proc.communicate()
        if cleanup_container:
            subprocess.run(
                ["docker", "rm", "-f", cleanup_container],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                text=True,
                check=False,
            )
        raise subprocess.TimeoutExpired(cmd, timeout, output=stdout, stderr=stderr) from exc
    return subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)


def _runtime_service_name(install_dir: Path) -> str:
    try:
        import yaml
    except Exception:
        return "openclaw-gateway"
    for name in ("docker-compose.yml", "docker-compose.yaml"):
        compose_path = install_dir / name
        if not compose_path.exists():
            continue
        try:
            data = yaml.safe_load(compose_path.read_text()) or {}
        except Exception:
            continue
        services = data.get("services", {})
        if not isinstance(services, dict):
            continue
        for candidate in ("openclaw-gateway", "gateway"):
            if candidate in services:
                return candidate
        return next(iter(services.keys()), "openclaw-gateway")
    return "openclaw-gateway"


def _resolve_runtime_fallback_image(install_dir: Path, run_env: Dict[str, str]) -> str:
    from armorer import docker_runner
    from armorer.installers.dynamic.local_images import compose_source_revision, docker_image_source_revision

    default_image = openclaw_runtime_image(install_dir, run_env)
    service_name = _runtime_service_name(install_dir)
    ps = docker_runner.compose_ps(cwd=install_dir, args=["--status", "running", "-q", service_name])
    container_id = str(getattr(ps, "stdout", "") or "").strip()
    if not container_id:
        return default_image
    inspect = docker_runner.docker_container_inspect_format(container_id, "{{.Config.Image}}")
    image_ref = str(getattr(inspect, "stdout", "") or "").strip()
    if not image_ref or image_ref.startswith("sha256:"):
        return default_image
    if image_ref.startswith("openclaw:armorer-"):
        source_rev = compose_source_revision(cwd=install_dir)
        image_rev = docker_image_source_revision(image_ref)
        default_exists = docker_runner.docker_image_inspect(default_image).returncode == 0
        if not default_exists and docker_runner.docker_image_inspect(image_ref).returncode == 0:
            return image_ref
        if source_rev and image_rev != source_rev:
            return default_image
    return image_ref


def _reconcile_runtime_override_file(install_dir: Path, run_env: Dict[str, str]) -> bool:
    from armorer.installers.dynamic.local_images import compose_source_revision, docker_image_source_revision

    override_path = install_dir / "docker-compose.override.yml"
    if not override_path.exists():
        return False

    try:
        data = yaml.safe_load(override_path.read_text()) or {}
    except Exception:
        return False

    services = data.get("services")
    if not isinstance(services, dict):
        return False

    desired_image = _resolve_runtime_fallback_image(install_dir, run_env)
    source_rev = compose_source_revision(cwd=install_dir)
    desired_bind = str(run_env.get("OPENCLAW_GATEWAY_BIND") or "lan").strip().lower() or "lan"
    changed = False

    for service_name in ("openclaw-gateway", "openclaw-cli"):
        service = services.get(service_name)
        if not isinstance(service, dict):
            continue
        if service_name == "openclaw-gateway" and desired_bind != "loopback":
            command = service.get("command")
            if isinstance(command, list):
                lowered = [str(item).strip().lower() for item in command]
                if "--bind" in lowered:
                    bind_index = lowered.index("--bind")
                    if bind_index + 1 < len(lowered) and lowered[bind_index + 1] == "loopback":
                        service.pop("command", None)
                        changed = True
            elif isinstance(command, str) and "loopback" in command.lower():
                service.pop("command", None)
                changed = True
        image_ref = str(service.get("image") or "").strip()
        if not image_ref.startswith("openclaw:armorer-"):
            continue
        image_rev = docker_image_source_revision(image_ref)
        is_stale = not image_rev or (bool(source_rev) and image_rev != source_rev)
        if not is_stale:
            continue
        service["image"] = desired_image
        service.pop("build", None)
        changed = True

    if not changed:
        return False

    override_path.write_text(yaml.safe_dump(data, sort_keys=False))
    return True


def openclaw_provider_models(
    agent: str,
    provider: str,
    *,
    resolve_install_dir: Callable[[str], Optional[Path]],
    build_runtime_env: Callable[[Path], Dict[str, str]],
) -> Tuple[List[Dict[str, Any]], Optional[str]]:
    install_dir = resolve_install_dir(agent)
    if install_dir is None:
        return [], "OpenClaw install directory is unavailable."

    run_env = build_runtime_env(install_dir)
    run_env["OPENCLAW_IMAGE"] = _resolve_runtime_fallback_image(install_dir, run_env)
    _reconcile_runtime_override_file(install_dir, run_env)
    cleanup_container = f"armorer-openclaw-model-discovery-{os.getpid()}-{uuid.uuid4().hex[:8]}"
    compose_cmd = [
        "docker",
        "compose",
        "run",
        "--rm",
        "-T",
        "--no-deps",
        "--name",
        cleanup_container,
        "openclaw-cli",
        "models",
        "list",
        "--all",
        "--provider",
        provider,
        "--json",
    ]

    def _run_models(cmd: List[str]) -> subprocess.CompletedProcess[str]:
        return _run_discovery_command(
            cmd,
            cwd=install_dir,
            env=run_env,
            timeout=MODEL_DISCOVERY_TIMEOUT_SECONDS,
            cleanup_container=cleanup_container,
        )

    try:
        res = _run_models(compose_cmd)
    except Exception as exc:
        return [], f"OpenClaw model discovery failed: {exc}"

    output = "\n".join(part for part in ((res.stdout or "").strip(), (res.stderr or "").strip()) if part).strip()
    if res.returncode != 0:
        config_dir = openclaw_runtime_mount_path(install_dir, run_env, "OPENCLAW_CONFIG_DIR", ".openclaw")
        workspace_dir = openclaw_runtime_mount_path(install_dir, run_env, "OPENCLAW_WORKSPACE_DIR", "workspace")
        image = _resolve_runtime_fallback_image(install_dir, run_env)
        docker_run_cmd = [
            "docker",
            "run",
            "--rm",
            "--network",
            "none",
            "-e",
            "HOME=/home/node",
            "-e",
            "TERM=xterm-256color",
            "-v",
            f"{config_dir}:/home/node/.openclaw",
            "-v",
            f"{workspace_dir}:/home/node/.openclaw/workspace",
            image,
            "node",
            "dist/index.js",
            "models",
            "list",
            "--all",
            "--provider",
            provider,
            "--json",
        ]
        try:
            fallback_res = _run_models(docker_run_cmd)
            fallback_output = "\n".join(
                part for part in ((fallback_res.stdout or "").strip(), (fallback_res.stderr or "").strip()) if part
            ).strip()
            if fallback_res.returncode == 0:
                res = fallback_res
                output = fallback_output
        except Exception:
            pass

    if res.returncode != 0:
        detail = output or f"exit code {res.returncode}"
        return [], f"OpenClaw model discovery failed: {detail[:700]}"
    if "No models found." in output:
        return [], None

    payload = extract_json_object(res.stdout or output)
    if not isinstance(payload, dict):
        return [], "OpenClaw did not return parseable model data."
    models = payload.get("models")
    if not isinstance(models, list):
        return [], "OpenClaw model response did not include a models list."
    return [item for item in models if isinstance(item, dict)], None


def openclaw_discovered_catalog(
    agent: str,
    *,
    resolve_install_dir: Callable[[str], Optional[Path]],
    build_runtime_env: Callable[[Path], Dict[str, str]],
) -> Tuple[List[Dict[str, Any]], Optional[str]]:
    install_dir = resolve_install_dir(agent)
    if install_dir is None:
        return [], "OpenClaw install directory is unavailable."

    run_env = build_runtime_env(install_dir)
    run_env["OPENCLAW_IMAGE"] = _resolve_runtime_fallback_image(install_dir, run_env)
    _reconcile_runtime_override_file(install_dir, run_env)
    cleanup_container = f"armorer-openclaw-catalog-discovery-{os.getpid()}-{uuid.uuid4().hex[:8]}"
    compose_cmd = [
        "docker",
        "compose",
        "run",
        "--rm",
        "-T",
        "--no-deps",
        "--name",
        cleanup_container,
        "openclaw-cli",
        "models",
        "list",
        "--all",
        "--json",
    ]

    def _run_models(cmd: List[str]) -> subprocess.CompletedProcess[str]:
        return _run_discovery_command(
            cmd,
            cwd=install_dir,
            env=run_env,
            timeout=MODEL_DISCOVERY_TIMEOUT_SECONDS,
            cleanup_container=cleanup_container,
        )

    try:
        res = _run_models(compose_cmd)
    except Exception as exc:
        return [], f"OpenClaw model catalog discovery failed: {exc}"

    output = "\n".join(part for part in ((res.stdout or "").strip(), (res.stderr or "").strip()) if part).strip()
    if res.returncode != 0:
        config_dir = openclaw_runtime_mount_path(install_dir, run_env, "OPENCLAW_CONFIG_DIR", ".openclaw")
        workspace_dir = openclaw_runtime_mount_path(install_dir, run_env, "OPENCLAW_WORKSPACE_DIR", "workspace")
        image = _resolve_runtime_fallback_image(install_dir, run_env)
        docker_run_cmd = [
            "docker",
            "run",
            "--rm",
            "--network",
            "none",
            "-e",
            "HOME=/home/node",
            "-e",
            "TERM=xterm-256color",
            "-v",
            f"{config_dir}:/home/node/.openclaw",
            "-v",
            f"{workspace_dir}:/home/node/.openclaw/workspace",
            image,
            "node",
            "dist/index.js",
            "models",
            "list",
            "--all",
            "--json",
        ]
        try:
            fallback_res = _run_models(docker_run_cmd)
            fallback_output = "\n".join(
                part for part in ((fallback_res.stdout or "").strip(), (fallback_res.stderr or "").strip()) if part
            ).strip()
            if fallback_res.returncode == 0:
                res = fallback_res
                output = fallback_output
        except Exception:
            pass

    if res.returncode != 0:
        detail = output or f"exit code {res.returncode}"
        return [], f"OpenClaw model catalog discovery failed: {detail[:700]}"
    if "No models found." in output:
        return [], None

    payload = extract_json_object(res.stdout or output)
    if not isinstance(payload, dict):
        return [], "OpenClaw did not return parseable model catalog data."
    models = payload.get("models")
    if not isinstance(models, list):
        return [], "OpenClaw model catalog response did not include a models list."
    return [item for item in models if isinstance(item, dict)], None


def openclaw_discovered_providers(models: List[Dict[str, Any]]) -> List[str]:
    providers: List[str] = []
    seen = set()
    for entry in models:
        key = str(entry.get("key") or "").strip()
        if "/" not in key:
            continue
        provider = key.split("/", 1)[0].strip()
        if not provider or provider in seen:
            continue
        seen.add(provider)
        providers.append(provider)
    return providers


def normalize_openclaw_provider_id(provider: str) -> str:
    value = str(provider or "").strip().lower()
    return {
        "google": "gemini",
    }.get(value, value)


def openclaw_model_choice(
    provider: str,
    entry: Dict[str, Any],
    *,
    ui_choice: Callable[[str, Any], Any],
    truncate_menu_text: Callable[[str, int], str],
) -> Optional[Any]:
    key = str(entry.get("key") or "").strip()
    if not key:
        return None
    prefix = f"{provider}/"
    model_id = key[len(prefix):] if key.startswith(prefix) else key
    name = str(entry.get("name") or "").strip()
    hints: List[str] = []
    if name and name != model_id:
        hints.append(name)
    context_window = entry.get("contextWindow")
    if isinstance(context_window, int) and context_window > 0:
        hints.append(f"ctx {context_window}")
    input_mode = str(entry.get("input") or "").strip()
    if input_mode:
        hints.append(input_mode)
    if entry.get("local") is True:
        hints.append("local")
    title = model_id
    if hints:
        title += f"  {' · '.join(hints)}"
    return ui_choice(truncate_menu_text(title, 110), model_id)
