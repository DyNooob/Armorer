"""Thin Docker/compose subprocess abstraction used by Armorer CLI.

Today this module shells out to the Docker CLI with subprocess. In a future
phase, it can be reimplemented on top of the Docker SDK for Python without
changing call sites in CLI modules.
"""

from __future__ import annotations

import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, Iterable, List, Mapping, Optional, Sequence

try:  # Docker SDK is optional; fall back to CLI when unavailable.
    import docker  # type: ignore[import-not-found]
except Exception:  # pragma: no cover - env-dependent
    docker = None  # type: ignore[assignment]


@dataclass
class DockerResult:
    """Structured result for Docker/compose invocations."""

    args: Sequence[str]
    returncode: int
    stdout: str
    stderr: str

    @property
    def ok(self) -> bool:
        return self.returncode == 0


def _env_map(env: Optional[Mapping[str, str]] = None) -> Optional[Dict[str, str]]:
    if env is None:
        return None
    return {str(k): str(v) for k, v in env.items()}


def docker_ps(
    *,
    args: Optional[Iterable[str]] = None,
) -> DockerResult:
    """Run `docker ps` with additional args and return structured result.

    For now this stays on the Docker CLI because several callers rely on the
    exact `--format` output. When those call sites are relaxed, this can be
    swapped to Docker SDK container listing.
    """
    cmd: List[str] = ["docker", "ps"]
    if args:
        cmd.extend(list(args))
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
    )
    return DockerResult(
        args=cmd,
        returncode=proc.returncode,
        stdout=proc.stdout or "",
        stderr=proc.stderr or "",
    )


def docker_image_inspect(image: str) -> DockerResult:
    """Inspect a Docker image.

    Prefer Docker SDK when available; otherwise fall back to CLI.
    """
    if docker is not None:
        client = docker.from_env()
        try:
            # Use low-level inspect for maximum compatibility with existing callers.
            low_level = client.api
            data = low_level.inspect_image(image)
            import json

            stdout = json.dumps([data])
            return DockerResult(
                args=[f"docker image inspect {image}"],
                returncode=0,
                stdout=stdout,
                stderr="",
            )
        except docker.errors.ImageNotFound:  # type: ignore[attr-defined]
            return DockerResult(
                args=[f"docker image inspect {image}"],
                returncode=1,
                stdout="",
                stderr="Error: No such image",
            )
        except Exception as exc:
            # Fall through to CLI-style error.
            return DockerResult(
                args=[f"docker image inspect {image}"],
                returncode=1,
                stdout="",
                stderr=str(exc),
            )

    # Fallback: defer to Docker CLI.
    cmd = ["docker", "image", "inspect", image]
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
    )
    return DockerResult(
        args=cmd,
        returncode=proc.returncode,
        stdout=proc.stdout or "",
        stderr=proc.stderr or "",
    )


def docker_run(
    args: Sequence[str],
    *,
    env: Optional[Mapping[str, str]] = None,
    cwd: Optional[Path] = None,
) -> DockerResult:
    """Run a generic Docker Engine operation via SDK.

    This is intentionally conservative: we only support the subset of commands
    that existing call sites use (`docker inspect`, not arbitrary `docker run`).
    """
    # Current call sites only use `docker inspect -f ... <id>`.
    if docker is not None and args[:2] == ["inspect", "-f"] and len(args) >= 4:
        target = str(args[3])
        client = docker.from_env()
        low_level = client.api
        try:
            data = low_level.inspect_container(target)
            # Emulate Go template used in compose_runtime.wait_for_compose_service_ready.
            state = data.get("State", {}) or {}
            status = state.get("Status", "")
            health_state = state.get("Health", {}) or {}
            health = health_state.get("Status", "none")
            restart_count = data.get("RestartCount", 0)
            stdout = f"{status}|{health}|{restart_count}"
            return DockerResult(
                args=["docker", *[str(a) for a in args]],
                returncode=0,
                stdout=stdout,
                stderr="",
            )
        except Exception as exc:
            # Fall back to CLI below.
            return DockerResult(
                args=["docker", *[str(a) for a in args]],
                returncode=1,
                stdout="",
                stderr=str(exc),
            )

    # Fallback to CLI for unsupported patterns to preserve behavior.
    cmd = ["docker", *[str(a) for a in args]]
    proc = subprocess.run(
        cmd,
        cwd=str(cwd) if cwd is not None else None,
        env=_env_map(env),
        capture_output=True,
        text=True,
    )
    return DockerResult(
        args=cmd,
        returncode=proc.returncode,
        stdout=proc.stdout or "",
        stderr=proc.stderr or "",
    )


def docker_rm(
    targets: Sequence[str],
    *,
    force: bool = True,
) -> DockerResult:
    """Remove one or more containers.

    Prefer SDK when available; otherwise use Docker CLI.
    """
    if docker is not None:
        client = docker.from_env()
        removed: List[str] = []
        errors: List[str] = []
        for name in targets:
            try:
                container = client.containers.get(name)
                container.remove(force=force)
                removed.append(str(name))
            except Exception as exc:
                # Match CLI semantics: non-existent containers are not fatal.
                errors.append(f"{name}: {exc}")
        if errors:
            return DockerResult(
                args=["docker", "rm", "-f" if force else "", *map(str, targets)],
                returncode=1,
                stdout="\n".join(removed),
                stderr="\n".join(errors),
            )
        return DockerResult(
            args=["docker", "rm", "-f" if force else "", *map(str, targets)],
            returncode=0,
            stdout="\n".join(removed),
            stderr="",
        )

    cmd = ["docker", "rm"]
    if force:
        cmd.append("-f")
    cmd.extend(list(targets))
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
    )
    return DockerResult(
        args=cmd,
        returncode=proc.returncode,
        stdout=proc.stdout or "",
        stderr=proc.stderr or "",
    )


def docker_version_api() -> DockerResult:
    """Return server API version.

    Prefer SDK when available; otherwise fall back to CLI.
    """
    if docker is not None:
        client = docker.from_env()
        try:
            version = client.version() or {}
            api_version = str(version.get("ApiVersion", "")).strip()
            return DockerResult(
                args=["docker", "version", "--format", "{{.Server.APIVersion}}"],
                returncode=0,
                stdout=api_version,
                stderr="",
            )
        except Exception as exc:
            return DockerResult(
                args=["docker", "version", "--format", "{{.Server.APIVersion}}"],
                returncode=1,
                stdout="",
                stderr=str(exc),
            )

    cmd = ["docker", "version", "--format", "{{.Server.APIVersion}}"]
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
    )
    return DockerResult(
        args=cmd,
        returncode=proc.returncode,
        stdout=proc.stdout or "",
        stderr=proc.stderr or "",
    )


def docker_build(
    *,
    context: Path,
    tag: str,
    build_args: Optional[Mapping[str, str]] = None,
) -> DockerResult:
    """Build a Docker image in `context` with the given tag.

    Prefer SDK when available; otherwise use Docker CLI.
    """
    if docker is not None:
        client = docker.from_env()
        try:
            _, logs = client.images.build(
                path=str(context),
                tag=tag,
                buildargs={k: str(v) for k, v in (build_args or {}).items()},
                rm=True,
            )
            stdout_lines: List[str] = []
            for chunk in logs:
                text = chunk.get("stream") or chunk.get("status") or ""
                if text:
                    stdout_lines.append(str(text).rstrip("\n"))
            stdout = "\n".join(stdout_lines)
            return DockerResult(
                args=["docker", "build", "-t", tag, "."],
                returncode=0,
                stdout=stdout,
                stderr="",
            )
        except Exception as exc:
            return DockerResult(
                args=["docker", "build", "-t", tag, "."],
                returncode=1,
                stdout="",
                stderr=str(exc),
            )

    cmd: List[str] = ["docker", "build", "-t", tag, "."]
    for k, v in (build_args or {}).items():
        cmd.extend(["--build-arg", f"{k}={v}"])
    proc = subprocess.run(
        cmd,
        cwd=str(context),
        capture_output=True,
        text=True,
    )
    return DockerResult(
        args=cmd,
        returncode=proc.returncode,
        stdout=proc.stdout or "",
        stderr=proc.stderr or "",
    )


def compose_ps(
    *,
    cwd: Path,
    args: Optional[Iterable[str]] = None,
) -> DockerResult:
    """Run `docker compose ps` from a given directory."""
    cmd: List[str] = ["docker", "compose", "ps"]
    if args:
        cmd.extend(list(args))
    proc = subprocess.run(
        cmd,
        cwd=str(cwd),
        capture_output=True,
        text=True,
    )
    return DockerResult(
        args=cmd,
        returncode=proc.returncode,
        stdout=proc.stdout or "",
        stderr=proc.stderr or "",
    )


def compose_generic(
    *,
    cwd: Path,
    subcommand: Sequence[str],
    env: Optional[Mapping[str, str]] = None,
    check: bool = False,
) -> DockerResult:
    """Run a generic `docker compose ...` command."""
    cmd: List[str] = ["docker", "compose", *[str(p) for p in subcommand]]
    proc = subprocess.run(
        cmd,
        cwd=str(cwd),
        env=_env_map(env),
        capture_output=True,
        text=True,
    )
    if check and proc.returncode != 0:
        raise subprocess.CalledProcessError(
            proc.returncode,
            cmd,
            output=proc.stdout,
            stderr=proc.stderr,
        )
    return DockerResult(
        args=cmd,
        returncode=proc.returncode,
        stdout=proc.stdout or "",
        stderr=proc.stderr or "",
    )

