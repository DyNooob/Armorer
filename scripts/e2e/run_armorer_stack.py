#!/usr/bin/env python3
"""Run an isolated Armorer E2E stack on a self-hosted machine.

This harness is intentionally opinionated:

- it clones the source repository into a disposable workspace
- installs Armorer from source or through the public package path
- runs Armorer itself in host mode to avoid clobbering an existing live stack
- keeps Docker only for managed agents like OpenClaw
- drives setup through the Armorer UI API so the flow matches production control-plane behavior

The first pass focuses on deterministic install/setup verification. Real inbound
Telegram user-message testing still needs a dedicated Telegram test account or a
public webhook target, so this harness treats Telegram as optional unless the
caller explicitly requires it.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any
from uuid import uuid4


def _now() -> str:
    return time.strftime("%H:%M:%S")


def log(message: str) -> None:
    print(f"[{_now()}] {message}", flush=True)


class HarnessError(RuntimeError):
    pass


class Harness:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        requested_run_root = Path(args.run_root).expanduser().resolve()
        requested_artifacts_dir = Path(args.artifacts_dir).expanduser().resolve()
        self.run_root, self.artifacts_dir = self._normalize_run_paths(
            requested_run_root,
            requested_artifacts_dir,
        )
        self.workspace = self.run_root / "workspace"
        self.venv_dir = self.run_root / "venv"
        self.home_dir = self.run_root / "home"
        self.config_dir = self.run_root / ".armorer"
        self.logs_dir = self.artifacts_dir / "logs"
        self.summary_path = self.artifacts_dir / "summary.json"
        self.ui_api_base = f"http://127.0.0.1:{args.ui_api_port}"
        self.ui_token_path = self.config_dir / "ui-api-token"
        self.run_slug = re_slug(self.run_root.name)
        self.openclaw_image = str(
            os.getenv("E2E_OPENCLAW_IMAGE", f"openclaw:e2e-{self.run_slug}")
        ).strip()
        self.ui_api_proc: subprocess.Popen[str] | None = None
        self.summary: dict[str, Any] = {
            "ok": False,
            "stages": [],
            "requested_run_root": str(requested_run_root),
            "requested_artifacts_dir": str(requested_artifacts_dir),
            "run_root": str(self.run_root),
            "workspace": str(self.workspace),
            "install_mode": args.install_mode,
            "ui_api_base": self.ui_api_base,
            "openclaw_alias": args.openclaw_alias,
            "openclaw_image": self.openclaw_image,
            "docker_min_disk_gb": args.docker_min_disk_gb,
        }

    def _normalize_run_paths(self, run_root: Path, artifacts_dir: Path) -> tuple[Path, Path]:
        if platform.system() != "Darwin":
            return run_root, artifacts_dir
        private_tmp = Path("/private/tmp")
        try:
            run_root.relative_to(private_tmp)
        except ValueError:
            return run_root, artifacts_dir

        # Docker Desktop can be flaky with bind mounts from /private/tmp,
        # hidden ~/.cache paths, and repeated reuse of the same just-deleted
        # path. Keep macOS E2E work under a normal visible directory in /Users
        # and use a unique physical path for each run.
        cache_root = Path.home() / "ArmorerE2E"
        run_suffix = time.strftime("%Y%m%d-%H%M%S")
        relocated_run_root = cache_root / f"{run_root.name}-{run_suffix}"
        try:
            artifacts_dir.relative_to(private_tmp)
            relocated_artifacts_dir = cache_root / f"{artifacts_dir.name}-{run_suffix}"
        except ValueError:
            relocated_artifacts_dir = artifacts_dir
        log(
            "Relocating macOS /tmp E2E paths under ~/ArmorerE2E "
            "so Docker Desktop can bind-mount them reliably."
        )
        return relocated_run_root.resolve(), relocated_artifacts_dir.resolve()

    def stage(self, name: str, status: str, **extra: Any) -> None:
        entry = {"name": name, "status": status, **extra}
        self.summary["stages"].append(entry)
        self._write_summary()

    def _write_summary(self) -> None:
        self.artifacts_dir.mkdir(parents=True, exist_ok=True)
        self.summary_path.write_text(json.dumps(self.summary, indent=2), encoding="utf-8")

    def env(self) -> dict[str, str]:
        env = os.environ.copy()
        env["HOME"] = str(self.home_dir)
        env["ARMORER_CONFIG_DIR"] = str(self.config_dir)
        env["CONFIG_DIR"] = str(self.config_dir)
        env["ARMORER_SANDBOX"] = "0"
        env["PYTHONUNBUFFERED"] = "1"
        env["OPENCLAW_IMAGE"] = self.openclaw_image
        if os.getenv("ARMORER_COMPOSE_CMD"):
            env["ARMORER_COMPOSE_CMD"] = os.getenv("ARMORER_COMPOSE_CMD", "")
        env.setdefault("UV_LINK_MODE", "copy")
        return env

    def venv_bin(self, executable: str) -> str:
        scripts_dir = "Scripts" if platform.system() == "Windows" else "bin"
        suffix = ".exe" if platform.system() == "Windows" else ""
        return str(self.venv_dir / scripts_dir / f"{executable}{suffix}")

    def armorer_cmd(self) -> list[str]:
        if self.args.install_mode == "package":
            return [self.venv_bin("armorer")]
        return ["uv", "run", "armorer"]

    def run(
        self,
        cmd: list[str],
        *,
        cwd: Path | None = None,
        name: str,
        check: bool = True,
        timeout: int | None = None,
    ) -> subprocess.CompletedProcess[str]:
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        log_path = self.logs_dir / f"{name}.log"
        log(f"$ {' '.join(cmd)}")
        proc = subprocess.run(
            cmd,
            cwd=str(cwd or self.workspace),
            env=self.env(),
            text=True,
            capture_output=True,
            timeout=timeout,
        )
        output = (proc.stdout or "") + ("\n" if proc.stdout and proc.stderr else "") + (proc.stderr or "")
        log_path.write_text(output, encoding="utf-8")
        if check and proc.returncode != 0:
            raise HarnessError(
                f"{name} failed with exit code {proc.returncode}. See {log_path}."
            )
        return proc

    def run_host(
        self,
        cmd: list[str],
        *,
        name: str,
        check: bool = True,
        timeout: int | None = None,
    ) -> subprocess.CompletedProcess[str]:
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        log_path = self.logs_dir / f"{name}.log"
        log(f"$ {' '.join(cmd)}")
        proc = subprocess.run(
            cmd,
            cwd=str(self.run_root if self.run_root.exists() else Path.cwd()),
            env=os.environ.copy(),
            text=True,
            capture_output=True,
            timeout=timeout,
        )
        output = (proc.stdout or "") + ("\n" if proc.stdout and proc.stderr else "") + (proc.stderr or "")
        log_path.write_text(output, encoding="utf-8")
        if check and proc.returncode != 0:
            raise HarnessError(
                f"{name} failed with exit code {proc.returncode}. See {log_path}."
            )
        return proc

    def prepare_fresh_run(self) -> None:
        self._safe_rmtree(self.run_root, "run root")
        if not self._is_relative_to(self.artifacts_dir, self.run_root):
            self._safe_rmtree(self.artifacts_dir, "artifacts dir")
        self._mkdir_p(self.run_root)
        self._mkdir_p(self.artifacts_dir)
        self._mkdir_p(self.logs_dir)

    def _mkdir_p(self, path: Path) -> None:
        subprocess.run(["mkdir", "-p", str(path)], check=True)

    def _safe_rmtree(self, path: Path, label: str) -> None:
        if not path.exists():
            return
        resolved = path.resolve()
        if resolved == resolved.parent or len(resolved.parts) < 3:
            raise HarnessError(f"Refusing to remove unsafe {label}: {resolved}")
        log(f"Removing previous E2E {label}: {resolved}")
        shutil.rmtree(resolved)

    @staticmethod
    def _is_relative_to(path: Path, parent: Path) -> bool:
        try:
            path.resolve().relative_to(parent.resolve())
            return True
        except ValueError:
            return False

    def prepare_docker(self, *, clean_resources: bool = True) -> None:
        self.run_host(["docker", "version"], name="docker-version", timeout=60)
        self._verify_docker_disk_budget()
        if clean_resources:
            self._remove_e2e_docker_resources()
            self._remove_stale_e2e_openclaw_resources()
        if not self.args.skip_docker_system_prune:
            try:
                self.run_host(["docker", "system", "prune", "-af"], name="docker-system-prune", timeout=180)
            except subprocess.TimeoutExpired:
                self.stage(
                    "docker-clean",
                    "warning",
                    message="docker system prune timed out; continuing after targeted E2E cleanup",
                )
            try:
                self.run_host(["docker", "builder", "prune", "-af"], name="docker-builder-prune", timeout=300)
            except subprocess.TimeoutExpired:
                self.stage(
                    "docker-clean",
                    "warning",
                    message="docker builder prune timed out; continuing after system prune",
                )
        self.run_host(["docker", "system", "df"], name="docker-system-df", check=False, timeout=60)

    def _verify_docker_disk_budget(self) -> None:
        min_mib = int(float(self.args.docker_min_disk_gb) * 1024)
        settings_path = (
            Path.home()
            / "Library"
            / "Group Containers"
            / "group.com.docker"
            / "settings.json"
        )
        if settings_path.exists():
            try:
                settings = json.loads(settings_path.read_text(encoding="utf-8"))
            except json.JSONDecodeError as exc:
                raise HarnessError(f"Could not parse Docker Desktop settings at {settings_path}: {exc}") from exc
            disk_size_mib = int(settings.get("diskSizeMiB") or 0)
            if disk_size_mib and disk_size_mib < min_mib:
                raise HarnessError(
                    f"Docker Desktop disk is {disk_size_mib / 1024:.1f}GB. "
                    f"Increase it to at least {self.args.docker_min_disk_gb:g}GB before running E2E."
                )
            self.stage(
                "docker-disk",
                "passed",
                docker_desktop_disk_gb=round(disk_size_mib / 1024, 1) if disk_size_mib else "unknown",
                minimum_gb=self.args.docker_min_disk_gb,
            )
            return

        info = self.run_host(
            ["docker", "info", "--format", "{{.DockerRootDir}}"],
            name="docker-root-dir",
            timeout=60,
        )
        docker_root = Path((info.stdout or "").strip() or "/var/lib/docker")
        usage = shutil.disk_usage(docker_root if docker_root.exists() else docker_root.parent)
        free_gb = usage.free / (1024**3)
        if free_gb < self.args.docker_min_disk_gb:
            raise HarnessError(
                f"Docker root has only {free_gb:.1f}GB free. "
                f"Free space or resize Docker storage to at least {self.args.docker_min_disk_gb:g}GB."
            )
        self.stage("docker-disk", "passed", docker_root=str(docker_root), free_gb=round(free_gb, 1))

    def _remove_e2e_docker_resources(self, *, record_stage: bool = True) -> None:
        project = self.args.openclaw_alias
        filters = [f"label=com.docker.compose.project={project}"]
        containers = self._docker_ids(["docker", "ps", "-aq", "--filter", filters[0]], "docker-e2e-containers")
        if containers:
            self.run_host(["docker", "rm", "-f", *containers], name="docker-e2e-containers-rm", check=False, timeout=180)
        volumes = self._docker_ids(["docker", "volume", "ls", "-q", "--filter", filters[0]], "docker-e2e-volumes")
        if volumes:
            self.run_host(["docker", "volume", "rm", "-f", *volumes], name="docker-e2e-volumes-rm", check=False, timeout=180)
        networks = self._docker_ids(["docker", "network", "ls", "-q", "--filter", filters[0]], "docker-e2e-networks")
        if networks:
            self.run_host(["docker", "network", "rm", *networks], name="docker-e2e-networks-rm", check=False, timeout=180)
        if self.openclaw_image:
            self.run_host(["docker", "image", "rm", "-f", self.openclaw_image], name="docker-e2e-image-rm", check=False, timeout=180)
        if record_stage:
            self.stage(
                "docker-clean",
                "passed",
                removed_containers=len(containers),
                removed_volumes=len(volumes),
                removed_networks=len(networks),
                system_pruned=not self.args.skip_docker_system_prune,
            )

    def _remove_stale_e2e_openclaw_resources(self) -> None:
        """Remove only prior E2E OpenClaw images/containers, never user installs."""
        images = self.run_host(
            ["docker", "images", "--format", "{{.Repository}}:{{.Tag}}"],
            name="docker-e2e-stale-images-list",
            check=False,
            timeout=60,
        )
        e2e_images = [
            line.strip()
            for line in (images.stdout or "").splitlines()
            if line.strip().startswith("openclaw:e2e-")
        ]
        if not e2e_images:
            return

        containers = self.run_host(
            ["docker", "ps", "-a", "--format", "{{.ID}} {{.Image}}"],
            name="docker-e2e-stale-containers-list",
            check=False,
            timeout=60,
        )
        stale_containers: list[str] = []
        for line in (containers.stdout or "").splitlines():
            parts = line.split(maxsplit=1)
            if len(parts) == 2 and parts[1].strip().startswith("openclaw:e2e-"):
                stale_containers.append(parts[0])

        if stale_containers:
            self.run_host(
                ["docker", "rm", "-f", *stale_containers],
                name="docker-e2e-stale-containers-rm",
                check=False,
                timeout=180,
            )
        self.run_host(
            ["docker", "image", "rm", "-f", *e2e_images],
            name="docker-e2e-stale-images-rm",
            check=False,
            timeout=300,
        )

    def _docker_ids(self, cmd: list[str], name: str) -> list[str]:
        proc = self.run_host(cmd, name=name, check=False, timeout=60)
        return [line.strip() for line in (proc.stdout or "").splitlines() if line.strip()]

    def api_request(
        self,
        method: str,
        path: str,
        *,
        token: str | None = None,
        params: dict[str, Any] | None = None,
        payload: dict[str, Any] | None = None,
        expect_status: int = 200,
        timeout: int = 20,
    ) -> dict[str, Any]:
        query = ""
        if params:
            query = "?" + urllib.parse.urlencode(params)
        url = f"{self.ui_api_base}{path}{query}"
        headers = {"Content-Type": "application/json"}
        if token:
            headers["X-ARMORER-UI-TOKEN"] = token
        body = None
        if payload is not None:
            body = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(url, data=body, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8")
                if resp.status != expect_status:
                    raise HarnessError(f"{method} {url} returned {resp.status}, expected {expect_status}")
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="ignore")
            raise HarnessError(f"{method} {url} failed with HTTP {exc.code}: {detail}") from exc
        except urllib.error.URLError as exc:
            raise HarnessError(f"{method} {url} failed: {exc}") from exc

    def wait_for_http(self, path: str, *, timeout: int = 60) -> dict[str, Any]:
        deadline = time.time() + timeout
        last_error = ""
        while time.time() < deadline:
            try:
                return self.api_request("GET", path)
            except Exception as exc:  # noqa: BLE001
                last_error = str(exc)
                time.sleep(1.0)
        raise HarnessError(f"Timed out waiting for {path}: {last_error}")

    def wait_for_job(self, job_id: str, *, token: str, timeout: int = 1800) -> dict[str, Any]:
        deadline = time.time() + timeout
        while time.time() < deadline:
            payload = self.api_request("GET", f"/api/jobs/{job_id}", token=token)
            status = str(payload.get("status") or "").strip().lower()
            if status in {"completed", "failed"}:
                if status != "completed":
                    raise HarnessError(
                        f"Job {job_id} failed: {payload.get('message')}\n"
                        f"{json.dumps(payload.get('result') or {}, indent=2)}"
                    )
                return payload
            time.sleep(2.0)
        raise HarnessError(f"Timed out waiting for job {job_id}")

    def _copy_workspace(self, source_repo: Path) -> None:
        ignored = (
            ".git",
            ".venv",
            "node_modules",
            ".next",
            "site",
            "dist",
            "installed",
            "__pycache__",
            ".pytest_cache",
            ".mypy_cache",
        )
        if shutil.which("rsync"):
            self._mkdir_p(self.workspace.parent)
            cmd = ["rsync", "-a"]
            for pattern in ignored:
                cmd.extend(["--exclude", pattern])
            cmd.extend([f"{source_repo}/", f"{self.workspace}/"])
            self.run_host(cmd, name="copy-workspace-rsync", timeout=1800)
            return
        ignore = shutil.ignore_patterns(*ignored)
        shutil.copytree(source_repo, self.workspace, ignore=ignore)

    def clone_workspace(self) -> None:
        if self.workspace.exists():
            shutil.rmtree(self.workspace)
        self.workspace.parent.mkdir(parents=True, exist_ok=True)
        source_repo = Path(self.args.source_repo).expanduser().resolve()
        if self.args.source_mode == "copy":
            self._copy_workspace(source_repo)
            return
        clone_cmd = ["git", "clone", "--no-hardlinks", str(source_repo), str(self.workspace)]
        if self.args.source_ref:
            clone_cmd = ["git", "clone", "--no-hardlinks", "--branch", self.args.source_ref, str(source_repo), str(self.workspace)]
        self.run(clone_cmd, cwd=self.run_root, name="clone-source")

    def prime_docker_mounts(self) -> None:
        installed_root = self.workspace / "installed"
        probe_dir = installed_root / ".docker-mount-probe"
        self._mkdir_p(probe_dir)
        self.run_host(
            [
                "docker",
                "run",
                "--rm",
                "-v",
                f"{probe_dir}:/mnt/armorer-e2e-probe",
                "alpine:3.20",
                "sh",
                "-lc",
                "test -d /mnt/armorer-e2e-probe",
            ],
            name="docker-mount-probe",
            timeout=180,
        )

    def install_from_source(self) -> None:
        self.run(["uv", "sync"], cwd=self.workspace, name="uv-sync", timeout=1800)
        self.run([*self.armorer_cmd(), "list"], cwd=self.workspace, name="armorer-list")

    def install_from_package(self) -> None:
        self.workspace.mkdir(parents=True, exist_ok=True)
        self.run_host([sys.executable, "-m", "venv", str(self.venv_dir)], name="venv-create", timeout=180)
        self.run(
            [self.venv_bin("python"), "-m", "pip", "install", "--upgrade", "pip"],
            cwd=self.workspace,
            name="pip-upgrade",
            timeout=600,
        )
        self.run(
            [self.venv_bin("python"), "-m", "pip", "install", "armorer[guard]"],
            cwd=self.workspace,
            name="pip-install-armorer-guard",
            timeout=1800,
        )
        self.run([*self.armorer_cmd(), "list"], cwd=self.workspace, name="armorer-list")

    def install_armorer(self) -> None:
        if self.args.install_mode == "package":
            self.install_from_package()
            return
        self.install_from_source()

    def restart_core(self) -> None:
        try:
            self.run([*self.armorer_cmd(), "core", "restart"], cwd=self.workspace, name="core-restart", timeout=120)
        except HarnessError as exc:
            self.stage("core", "warning", message=str(exc))
            raise

    def start_ui_api(self) -> None:
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        log_path = self.logs_dir / "ui-api.log"
        with log_path.open("a", encoding="utf-8") as log_file:
            self.ui_api_proc = subprocess.Popen(
                [
                    *self.armorer_cmd(),
                    "ui-api",
                    "--host",
                    "127.0.0.1",
                    "--port",
                    str(self.args.ui_api_port),
                ],
                cwd=str(self.workspace),
                env=self.env(),
                stdout=log_file,
                stderr=log_file,
                stdin=subprocess.DEVNULL,
                start_new_session=True,
                text=True,
            )
        self.wait_for_http("/api/status", timeout=90)

    def read_ui_token(self) -> str:
        if not self.ui_token_path.exists():
            raise HarnessError(f"UI token file not found at {self.ui_token_path}")
        return self.ui_token_path.read_text(encoding="utf-8").strip()

    def configure_armorer_llm(self, token: str) -> None:
        payload: dict[str, Any] = {
            "llm": {
                "provider": self.args.provider,
                "model": self.args.model,
            }
        }
        provider_key = {
            "openai": "OPENAI_API_KEY",
            "anthropic": "ANTHROPIC_API_KEY",
            "gemini": "GEMINI_API_KEY",
            "openrouter": "OPENROUTER_API_KEY",
            "bedrock": "BEDROCK_API_KEY",
        }.get(self.args.provider)
        if provider_key:
            secret_value = os.getenv(provider_key, "").strip()
            if not secret_value:
                raise HarnessError(f"{provider_key} is required for provider {self.args.provider}")
            payload["llm"][provider_key] = secret_value
        response = self.api_request("POST", "/api/settings", token=token, payload=payload)
        sections = response.get("sections", {})
        llm = sections.get("llm", {})
        if str(llm.get("provider") or "").strip().lower() != self.args.provider:
            raise HarnessError("Armorer LLM provider did not persist")

    def configure_armorer_telegram(self, token: str) -> None:
        bot_token = os.getenv("E2E_ARMORER_TELEGRAM_BOT_TOKEN", "").strip()
        admin_chat_id = os.getenv("E2E_ARMORER_TELEGRAM_ADMIN_CHAT_ID", "").strip()
        admin_user_id = os.getenv("E2E_ARMORER_TELEGRAM_ADMIN_USER_ID", "").strip()
        if not bot_token:
            self.stage("armorer-telegram", "skipped", reason="E2E_ARMORER_TELEGRAM_BOT_TOKEN not set")
            return
        payload = {
            "telegram": {
                "gateway_enabled": True,
                "bot_token": bot_token,
                "alert_chat_id": admin_chat_id,
                "admin_chat_ids": admin_chat_id,
                "admin_user_ids": admin_user_id,
                "allow_unconfigured_admins": False,
            },
            "restartTelegramGateway": True,
        }
        response = self.api_request("POST", "/api/settings", token=token, payload=payload)
        telegram = response.get("sections", {}).get("telegram", {})
        if admin_chat_id or admin_user_id:
            if not bool(telegram.get("bot_token_configured")):
                raise HarnessError("Armorer Telegram token did not persist")
            self.api_request("POST", "/api/settings/telegram/commands/sync", token=token)
            self.stage(
                "armorer-telegram",
                "passed",
                bot_username=str(telegram.get("bot_username") or "").strip(),
            )
        else:
            self.stage(
                "armorer-telegram",
                "warning",
                message="Bot token configured, but no admin chat/user ids were supplied for full routing verification.",
            )

    def install_openclaw(self, token: str) -> None:
        payload = self.api_request(
            "POST",
            "/api/actions/install",
            token=token,
            payload={"agent": "openclaw", "alias": self.args.openclaw_alias, "skipScan": True},
        )
        job_id = str(payload.get("job_id") or "").strip()
        if not job_id:
            raise HarnessError("Install action did not return a job id")
        self.wait_for_job(job_id, token=token, timeout=self.args.install_timeout)
        installed = self.api_request("GET", "/api/agents/installed")
        installed_items = installed.get("agents", installed.get("items", []))
        aliases = {str(item.get("alias") or "").strip() for item in installed_items or []}
        if self.args.openclaw_alias not in aliases:
            raise HarnessError(f"OpenClaw alias {self.args.openclaw_alias!r} missing after install")

    def configure_openclaw(self, token: str) -> None:
        extra_secrets: dict[str, str] = {}
        extra_secrets_raw = os.getenv("E2E_OPENCLAW_EXTRA_SECRETS_JSON", "").strip()
        if extra_secrets_raw:
            try:
                parsed = json.loads(extra_secrets_raw)
            except json.JSONDecodeError as exc:
                raise HarnessError(f"E2E_OPENCLAW_EXTRA_SECRETS_JSON is not valid JSON: {exc}") from exc
            if not isinstance(parsed, dict):
                raise HarnessError("E2E_OPENCLAW_EXTRA_SECRETS_JSON must decode to an object")
            extra_secrets = {str(k): str(v) for k, v in parsed.items()}

        payload: dict[str, Any] = {
            "provider": self.args.openclaw_provider or self.args.provider,
            "model": self.args.openclaw_model or self.args.model,
            "telegramEnabled": bool(os.getenv("E2E_OPENCLAW_TELEGRAM_BOT_TOKEN", "").strip()),
            "telegramBotToken": os.getenv("E2E_OPENCLAW_TELEGRAM_BOT_TOKEN", "").strip() or None,
            "reuseArmorerTelegramIdentity": False,
            "enabledSkills": list(self.args.openclaw_skills),
            "webSearchProvider": "disabled",
            "extraSecrets": extra_secrets or None,
        }
        response = self.api_request(
            "POST",
            "/api/openclaw/setup",
            token=token,
            params={"agent": self.args.openclaw_alias},
            payload=payload,
            timeout=self.args.setup_timeout,
        )
        if response.get("ok") is False:
            raise HarnessError(f"OpenClaw setup failed: {response}")
        summary = self.api_request(
            "GET",
            "/api/openclaw/setup",
            token=token,
            params={"agent": self.args.openclaw_alias},
        )
        if str(summary.get("provider") or "").strip().lower() not in {
            (self.args.openclaw_provider or self.args.provider).lower(),
            "",
        }:
            raise HarnessError("OpenClaw setup summary did not reflect the chosen provider")
        self.verify_openclaw_skills_configured()

    def verify_openclaw_skills_configured(self) -> None:
        requested = [str(skill or "").strip() for skill in self.args.openclaw_skills if str(skill or "").strip()]
        if not requested:
            return
        install_dir = self.workspace / "installed" / self.args.openclaw_alias
        config_path = install_dir / ".openclaw" / "openclaw.json"
        if not config_path.exists():
            raise HarnessError(f"OpenClaw config file missing after setup: {config_path}")
        try:
            config = json.loads(config_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            raise HarnessError(f"OpenClaw config file is not valid JSON: {exc}") from exc
        entries = ((config.get("skills") or {}).get("entries") or {})
        enabled = sorted(
            key
            for key, value in entries.items()
            if isinstance(value, dict) and value.get("enabled") is not False
        )
        skipped = sorted(set(requested) - set(enabled))
        if not enabled:
            raise HarnessError(
                "OpenClaw setup completed but none of the requested skills were enabled."
            )
        self.stage("openclaw-skills", "passed", enabled=enabled, skipped=skipped)

    def verify_openclaw_chat(self, token: str) -> None:
        session_id = f"e2e-{uuid4().hex}"
        payload = self.api_request(
            "POST",
            "/api/openclaw/chat",
            token=token,
            payload={
                "agent": self.args.openclaw_alias,
                "prompt": "Reply with a short acknowledgement that contains the word READY.",
                "sessionId": session_id,
            },
            timeout=self.args.chat_timeout,
        )
        message = str(payload.get("message") or "").strip()
        if not message:
            raise HarnessError("OpenClaw chat response was empty")
        self.stage("openclaw-chat", "passed", preview=message[:160])

    def verify_status(self) -> None:
        payload = self.api_request("GET", "/api/status")
        if payload.get("ok") is not True:
            raise HarnessError("Status endpoint did not report ok=true")
        if not payload.get("runtime_mode"):
            raise HarnessError("Status endpoint did not include runtime mode")
        if payload.get("core_running") is not True:
            raise HarnessError("Armorer Core is not running in the disposable environment")
        self.stage(
            "status",
            "passed",
            runtime_mode=str(payload.get("runtime_mode") or ""),
            core_running=bool(payload.get("core_running")),
        )

    def cleanup(self) -> None:
        if self.ui_api_proc is not None and self.ui_api_proc.poll() is None:
            self.ui_api_proc.terminate()
            try:
                self.ui_api_proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.ui_api_proc.kill()

    def run_all(self) -> None:
        self._mkdir_p(self.artifacts_dir)
        self._mkdir_p(self.logs_dir)
        self.run_host(["docker", "version"], name="docker-version-initial", timeout=60)
        self._remove_e2e_docker_resources(record_stage=False)
        self.prepare_fresh_run()
        try:
            self.stage("docker-preflight", "running")
            self.prepare_docker(clean_resources=True)
            self.stage("docker-preflight", "passed")

            self.stage("workspace", "running")
            if self.args.install_mode == "package":
                self.workspace.mkdir(parents=True, exist_ok=True)
                self.stage("workspace", "passed", source="empty-package-install")
            else:
                self.clone_workspace()
                self.stage("workspace", "passed", source=self.args.source_mode)

            self.stage("docker-mount", "running")
            self.prime_docker_mounts()
            self.stage("docker-mount", "passed")

            self.stage("install", "running")
            self.install_armorer()
            self.stage("install", "passed")

            self.stage("core", "running")
            self.restart_core()
            self.stage("core", "passed")

            self.stage("ui-api", "running")
            self.start_ui_api()
            token = self.read_ui_token()
            self.stage("ui-api", "passed")

            self.configure_armorer_llm(token)
            self.stage("armorer-llm", "passed", provider=self.args.provider, model=self.args.model)

            self.configure_armorer_telegram(token)

            self.install_openclaw(token)
            self.stage("openclaw-install", "passed", alias=self.args.openclaw_alias)

            self.configure_openclaw(token)
            self.stage(
                "openclaw-setup",
                "passed",
                provider=self.args.openclaw_provider or self.args.provider,
                model=self.args.openclaw_model or self.args.model,
            )

            self.verify_status()
            self.verify_openclaw_chat(token)

            self.summary["ok"] = True
            self._write_summary()
        except Exception as exc:  # noqa: BLE001
            self.summary["ok"] = False
            self.summary["error"] = str(exc)
            self._write_summary()
            raise
        finally:
            self.cleanup()


def _pick_port(default: int) -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1]) or default


def re_slug(value: str) -> str:
    cleaned = "".join(ch.lower() if ch.isalnum() else "-" for ch in str(value or ""))
    while "--" in cleaned:
        cleaned = cleaned.replace("--", "-")
    return cleaned.strip("-") or uuid4().hex[:12]


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--install-mode",
        choices=("source", "package"),
        default="source",
        help="Use `source` for repo validation or `package` for the public external-user install path.",
    )
    parser.add_argument(
        "--source-repo",
        default=".",
        help="Repository path or clone URL to use for the disposable workspace.",
    )
    parser.add_argument(
        "--source-mode",
        choices=("copy", "clone"),
        default="copy",
        help="Use `copy` for local working-tree iteration or `clone` for git-ref exactness.",
    )
    parser.add_argument(
        "--source-ref",
        default="",
        help="Optional branch/tag/ref to checkout while cloning.",
    )
    parser.add_argument(
        "--run-root",
        required=True,
        help="Disposable root directory for HOME, config, workspace, and installed agents.",
    )
    parser.add_argument(
        "--artifacts-dir",
        required=True,
        help="Directory where logs and summary.json should be written.",
    )
    parser.add_argument(
        "--provider",
        default="gemini",
        help="Armorer model provider to configure.",
    )
    parser.add_argument(
        "--model",
        default="gemini-3.1-flash-lite-preview",
        help="Armorer model id to configure.",
    )
    parser.add_argument(
        "--openclaw-provider",
        default="",
        help="OpenClaw provider override. Defaults to --provider.",
    )
    parser.add_argument(
        "--openclaw-model",
        default="",
        help="OpenClaw model override. Defaults to --model.",
    )
    parser.add_argument(
        "--openclaw-alias",
        default="openclaw-e2e",
        help="Alias to install OpenClaw under in the disposable workspace.",
    )
    parser.add_argument(
        "--openclaw-skill",
        dest="openclaw_skills",
        action="append",
        default=[],
        help="Skill to enable during OpenClaw setup. Repeat to enable multiple skills.",
    )
    parser.add_argument(
        "--ui-api-port",
        type=int,
        default=_pick_port(9788),
        help="Port for the disposable host UI API.",
    )
    parser.add_argument(
        "--install-timeout",
        type=int,
        default=2400,
        help="Timeout in seconds while waiting for the OpenClaw install job.",
    )
    parser.add_argument(
        "--setup-timeout",
        type=int,
        default=600,
        help="Timeout in seconds while applying OpenClaw setup after install.",
    )
    parser.add_argument(
        "--chat-timeout",
        type=int,
        default=300,
        help="Timeout in seconds while waiting for the OpenClaw verification chat response.",
    )
    parser.add_argument(
        "--docker-min-disk-gb",
        type=float,
        default=20.0,
        help="Minimum Docker Desktop disk size or Docker root free space required before E2E starts.",
    )
    parser.add_argument(
        "--skip-docker-system-prune",
        action="store_true",
        help="Skip the default Docker system prune. Use only when intentionally preserving unused Docker data.",
    )
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    harness = Harness(args)
    try:
        harness.run_all()
    except Exception as exc:  # noqa: BLE001
        log(f"E2E failed: {exc}")
        return 1
    log("E2E completed successfully.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
