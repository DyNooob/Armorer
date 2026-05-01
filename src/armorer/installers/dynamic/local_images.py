"""Local image build/inspect helpers for the dynamic installer."""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any, Optional

import typer
import yaml

from armorer.catalog import resolve_playbook
from armorer.knowledge.hints import load_agent_hints
from armorer.docker_runner import docker_image_inspect, docker_image_inspect_format


_DISK_FULL_PATTERNS = (
    "no space left on device",
    "enospc",
    "errno 28",
)

_COMPOSE_BUILDKIT_UNAVAILABLE_PATTERNS = (
    "requires buildx plugin",
    "the --mount option requires buildkit",
)


def _looks_like_disk_full(output: str) -> bool:
    normalized = " ".join(str(output or "").lower().split())
    return any(pattern in normalized for pattern in _DISK_FULL_PATTERNS)


def _looks_like_compose_buildkit_unavailable(output: str) -> bool:
    normalized = " ".join(str(output or "").lower().split())
    return any(pattern in normalized for pattern in _COMPOSE_BUILDKIT_UNAVAILABLE_PATTERNS)


def _output_tail(output: str, *, limit: int = 1200) -> str:
    text = str(output or "").strip()
    if not text:
        return "(no build output captured)"
    return text[-limit:]


def compose_source_revision(*, cwd: Path) -> Optional[str]:
    """Best-effort git revision for the compose workspace."""
    try:
        res = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=str(cwd),
            capture_output=True,
            text=True,
        )
        if res.returncode == 0:
            rev = (res.stdout or "").strip()
            return rev or None
    except Exception:
        return None
    return None


def docker_image_source_revision(image: str) -> Optional[str]:
    """Read the `armorer.openclaw.source_rev` label from an image, if present."""
    try:
        result = docker_image_inspect_format(image, "{{json .Config.Labels}}")
    except Exception:
        return None

    if not result.ok:
        return None

    try:
        labels = json.loads((result.stdout or "").strip() or "{}")
    except Exception:
        return None
    value = (labels.get("armorer.openclaw.source_rev") or "").strip()
    return value or None


def _retag_matching_openclaw_local_image(
    installer: Any,
    target_image: str,
    *,
    source_rev: Optional[str],
    console: Any,
) -> bool:
    """Recover when an OpenClaw build produced openclaw:local instead of the requested tag."""
    if installer.app_name != "openclaw" or target_image == "openclaw:local":
        return False
    if not installer._docker_image_exists("openclaw:local"):
        return False

    if source_rev:
        local_rev = docker_image_source_revision("openclaw:local")
        if local_rev != source_rev:
            return False

    console.print(f"  [dim]Tagging matching OpenClaw image: openclaw:local -> {target_image}[/dim]")
    result = installer._run_with_live_logs(
        ["docker", "image", "tag", "openclaw:local", target_image],
        cwd=installer._docker_compose_cwd,
        label=f"Tagging OpenClaw image {target_image}",
        check=False,
    )
    if getattr(result, "returncode", 1) != 0:
        return False
    return bool(installer._docker_image_exists(target_image))


def _build_local_image_with_enospc_retry(
    installer: Any,
    image: str,
    source_rev: Optional[str],
    *,
    console: Any,
) -> None:
    result = installer._docker_build_local_image(
        image,
        installer._docker_compose_cwd,
        label=f"Building image {image}",
        source_rev=source_rev,
    )
    if getattr(result, "returncode", 1) == 0:
        return

    output = (getattr(result, "stdout", "") or "") + "\n" + (getattr(result, "stderr", "") or "")
    if _looks_like_disk_full(output):
        console.print(
            "  [yellow]Docker ran out of build storage. Pruning BuildKit cache and retrying once.[/yellow]"
        )
        installer._run_with_live_logs(
            ["docker", "builder", "prune", "-af"],
            cwd=installer._docker_compose_cwd,
            label="Pruning Docker builder cache after ENOSPC",
            check=False,
        )
        result = installer._docker_build_local_image(
            image,
            installer._docker_compose_cwd,
            label=f"Retrying image build {image}",
            source_rev=source_rev,
        )
        if getattr(result, "returncode", 1) == 0:
            return
        output = (getattr(result, "stdout", "") or "") + "\n" + (getattr(result, "stderr", "") or "")

    raise typer.Exit(f"Docker image build failed for {image}:\n{_output_tail(output)}")


def _wait_for_local_image(installer: Any, image: str, *, timeout: float = 30.0) -> bool:
    """Docker Desktop can take a moment to expose a just-loaded image tag."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if installer._docker_image_exists(image):
            return True
        time.sleep(1.0)
    return bool(installer._docker_image_exists(image))


def _stage_openclaw_bundled_plugin_deps(installer: Any, image: str, *, console: Any) -> None:
    """Bake bundled plugin runtime deps into Armorer-built OpenClaw images.

    OpenClaw can repair bundled plugin dependencies at gateway startup, but that
    blocks health/readiness endpoints during first-run setup. Armorer installs
    should fail early during image preparation instead of leaving users with a
    gateway that looks started but never becomes healthy.
    """
    if installer.app_name != "openclaw":
        return

    dockerfile_text = f"""
# syntax=docker/dockerfile:1.8
ARG OPENCLAW_BASE_IMAGE={image}
FROM ${{OPENCLAW_BASE_IMAGE}}
USER root
ENV OPENCLAW_EAGER_BUNDLED_PLUGIN_DEPS=1
ENV OPENCLAW_PLUGIN_STAGE_DIR=/app/dist/extensions
RUN rm -rf /app/dist/extensions/codex /app/extensions/codex \\
 && node <<'NODE'
const fs = require('fs');
const path = require('path');
const root = '/app/dist/extensions';
if (fs.existsSync(root)) {{
  for (const name of fs.readdirSync(root)) {{
    const manifestPath = path.join(root, name, 'package.json');
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const hasRuntimeDeps =
      Object.keys(manifest.dependencies || {{}}).length > 0 ||
      Object.keys(manifest.optionalDependencies || {{}}).length > 0;
    if (!hasRuntimeDeps) continue;
    manifest.openclaw = manifest.openclaw || {{}};
    manifest.openclaw.bundle = manifest.openclaw.bundle || {{}};
    manifest.openclaw.bundle.stageRuntimeDependencies = true;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\\n');
  }}
}}
NODE
RUN cd /app && if [ -f scripts/stage-bundled-plugin-runtime-deps.mjs ]; then \\
      node scripts/stage-bundled-plugin-runtime-deps.mjs; \\
    elif [ -f scripts/postinstall-bundled-plugins.mjs ]; then \\
      node scripts/postinstall-bundled-plugins.mjs; \\
    fi
RUN node <<'NODE'
const fs=require('fs'),path=require('path'),crypto=require('crypto'),child_process=require('child_process');
const root='/app/dist/extensions';
const pkg=JSON.parse(fs.readFileSync('/app/package.json','utf8'));
const version=String(pkg.version||'unknown').replace(/[^A-Za-z0-9._-]+/g,'-').replace(/^-+|-+$/g,'')||'unknown';
const hash=crypto.createHash('sha256').update(path.resolve('/app')).digest('hex').slice(0,12);
const stage=path.join(root,'openclaw-'+version+'-'+hash);
fs.mkdirSync(stage,{{recursive:true}});
const specs=[];
for (const name of fs.existsSync(root)?fs.readdirSync(root):[]) {{
  const manifestPath=path.join(root,name,'package.json');
  if (!fs.existsSync(manifestPath)) continue;
  const manifest=JSON.parse(fs.readFileSync(manifestPath,'utf8'));
  for (const deps of [manifest.dependencies||{{}}, manifest.optionalDependencies||{{}}]) {{
    for (const [dep, spec] of Object.entries(deps)) specs.push(dep+'@'+spec);
  }}
}}
const unique=[...new Set(specs)].sort();
fs.writeFileSync(path.join(stage,'package.json'), JSON.stringify({{name:'openclaw-runtime-deps-install', private:true}}, null, 2)+'\\n');
if (unique.length) child_process.execFileSync('npm',['install','--omit=dev','--no-fund','--no-audit','--silent',...unique],{{cwd:stage,stdio:'inherit'}});
console.log('staged '+unique.length+' runtime dependency specs in '+stage);
NODE
RUN if [ -f /app/src/gateway/model-pricing-cache.ts ]; then \\
      sed -i 's/const FETCH_TIMEOUT_MS = 60_000;/const FETCH_TIMEOUT_MS = 5_000;/' /app/src/gateway/model-pricing-cache.ts; \\
    fi
RUN find /app/dist -maxdepth 1 -type f -name 'usage-format-*.js' -exec sed -i 's/const FETCH_TIMEOUT_MS = 6e4;/const FETCH_TIMEOUT_MS = 5e3;/' {{}} \\; 2>/dev/null || true
ENV OPENCLAW_BUNDLED_PLUGINS_DIR=/app/dist/extensions
ENV OPENCLAW_PLUGIN_STAGE_DIR=/app/dist/extensions
USER node
""".strip() + "\n"

    with tempfile.TemporaryDirectory(prefix="armorer-openclaw-deps-") as tmp:
        dockerfile_path = Path(tmp) / "Dockerfile"
        dockerfile_path.write_text(dockerfile_text)
        console.print(f"  [dim]Staging OpenClaw bundled plugin runtime dependencies into {image}[/dim]")
        result = installer._run_with_live_logs(
            [
                "docker",
                "buildx",
                "build",
                "--load",
                "--progress=plain",
                "-t",
                image,
                "-f",
                str(dockerfile_path),
                ".",
            ],
            cwd=installer._docker_compose_cwd,
            label=f"Staging OpenClaw runtime dependencies {image}",
            check=False,
            env=installer._docker_build_env(),
        )
        if getattr(result, "returncode", 1) != 0:
            raise typer.Exit("OpenClaw image built, but bundled plugin runtime dependency staging failed.")


def ensure_local_compose_images_impl(
    installer: Any,
    runtime_env: Optional[dict[str, str]] | None = None,
    *,
    console: Any,
    load_dotenv_kv,
    resolve_compose_var_default,
) -> None:
    """Extracted logic from `DynamicInstaller._ensure_local_compose_images`."""
    hints = load_agent_hints(installer.app_name)
    hinted_local_images = set(hints.get("local_images", [])) if isinstance(hints, dict) else set()

    compose_path = installer._docker_compose_cwd / "docker-compose.yml"
    if not compose_path.exists():
        compose_path = installer._docker_compose_cwd / "docker-compose.yaml"
    if not compose_path.exists():
        return

    try:
        data = yaml.safe_load(compose_path.read_text()) or {}
    except Exception:
        return

    services = data.get("services", {})
    if not isinstance(services, dict):
        return

    source_rev = compose_source_revision(cwd=installer._docker_compose_cwd)

    # Compose reads .env from the working directory by default.
    compose_env = load_dotenv_kv(installer._docker_compose_cwd / ".env")
    if runtime_env:
        compose_env.update(runtime_env)
    requested_openclaw_image = str(compose_env.get("OPENCLAW_IMAGE") or "").strip()

    for svc_name, svc in services.items():
        if not isinstance(svc, dict):
            continue
        image = svc.get("image")
        if not image or not isinstance(image, str):
            continue

        if "${" in image:
            resolved = resolve_compose_var_default(image, compose_env)
            if resolved:
                image = resolved
            else:
                continue
            if (
                not image.endswith(":local")
                and image not in hinted_local_images
                and image != requested_openclaw_image
            ):
                continue

        # Prefer the installer hook so unit tests can control existence checks
        # without requiring a real Docker daemon.
        img_exists = bool(installer._docker_image_exists(image))
        if img_exists and source_rev:
            label_rev = docker_image_source_revision(image)
            if label_rev == source_rev:
                continue
        elif img_exists:
            continue

        if svc.get("build"):
            console.print(
                f"  [dim]Building missing local image via compose: {svc_name} -> {image}[/dim]"
            )
            try:
                result = installer._run_with_live_logs(
                    installer._compose_cmd() + ["build", svc_name],
                    cwd=installer._docker_compose_cwd,
                    label=f"Building image for {svc_name}",
                    check=False,
                    env=installer._docker_compose_env(),
                    timeout=int(os.getenv("ARMORER_DOCKER_BUILD_TIMEOUT", "900")),
                )
            except subprocess.TimeoutExpired as exc:
                raise typer.Exit(
                    f"Docker compose build timed out for {svc_name} after {exc.timeout}s. "
                    "Restart Docker Desktop or increase ARMORER_DOCKER_BUILD_TIMEOUT and retry."
                )
            if getattr(result, "returncode", 1) != 0:
                output = (getattr(result, "stdout", "") or "") + "\n" + (getattr(result, "stderr", "") or "")
                if _looks_like_compose_buildkit_unavailable(output):
                    console.print(
                        "  [yellow]Compose cannot use BuildKit here; falling back to docker buildx.[/yellow]"
                    )
                    _build_local_image_with_enospc_retry(
                        installer,
                        image,
                        source_rev,
                        console=console,
                    )
                else:
                    raise typer.Exit(f"Docker compose build failed for {svc_name}:\n{_output_tail(output)}")
            if not _wait_for_local_image(installer, image):
                if _retag_matching_openclaw_local_image(
                    installer,
                    image,
                    source_rev=source_rev,
                    console=console,
                ):
                    pass
                else:
                    raise typer.Exit(f"Required local image is still missing after build: {image}")
            _stage_openclaw_bundled_plugin_deps(installer, image, console=console)
            continue

        dockerfile = installer._docker_compose_cwd / "Dockerfile"
        if dockerfile.exists():
            console.print(f"  [dim]Building missing or stale local image: {image}[/dim]")
            _build_local_image_with_enospc_retry(installer, image, source_rev, console=console)
            if not installer._docker_image_exists(image):
                if _retag_matching_openclaw_local_image(
                    installer,
                    image,
                    source_rev=source_rev,
                    console=console,
                ):
                    pass
                else:
                    raise typer.Exit(f"Required local image is still missing after build: {image}")
            _stage_openclaw_bundled_plugin_deps(installer, image, console=console)
