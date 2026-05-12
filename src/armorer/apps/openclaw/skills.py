import json
import hashlib
import platform
import re
import shlex
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional

import yaml


def _normalize_metadata_value(value: object) -> str:
    if value is None:
        return ""
    normalized = str(value).strip()
    if normalized.lower() in {"", "none", "null"}:
        return ""
    return normalized


def _normalize_metadata_list(values: object) -> List[str]:
    if not isinstance(values, list):
        return []
    normalized: List[str] = []
    for value in values:
        item = _normalize_metadata_value(value)
        if item:
            normalized.append(item)
    return normalized


@dataclass
class OpenClawSkillInstallOption:
    id: str
    label: str
    kind: str = ""
    bins: List[str] = field(default_factory=list)
    formula: str = ""
    package: str = ""
    module: str = ""


@dataclass
class OpenClawRuntimeDescriptor:
    execution_mode: str
    os_family: str
    architecture: str
    package_managers: List[str] = field(default_factory=list)
    supports_host_integration: bool = False
    service_name: str = ""


@dataclass
class OpenClawSkill:
    key: str
    name: str
    description: str
    skill_dir: Path
    primary_env: Optional[str] = None
    required_env: List[str] = field(default_factory=list)
    required_bins: List[str] = field(default_factory=list)
    any_bins: List[str] = field(default_factory=list)
    install_options: List[OpenClawSkillInstallOption] = field(default_factory=list)
    supported_execution_modes: List[str] = field(default_factory=list)
    supported_os_families: List[str] = field(default_factory=list)
    supported_architectures: List[str] = field(default_factory=list)
    supported_package_managers: List[str] = field(default_factory=list)
    requires_host_integration: bool = False


@dataclass
class OpenClawSkillCheck:
    key: str
    ready: bool
    missing_env: List[str] = field(default_factory=list)
    missing_bins: List[str] = field(default_factory=list)
    install_help: List[str] = field(default_factory=list)


@dataclass
class OpenClawSkillFeasibility:
    key: str
    ready: bool
    selectable: bool
    status: str
    reason: str = ""
    missing_env: List[str] = field(default_factory=list)
    missing_bins: List[str] = field(default_factory=list)
    install_help: List[str] = field(default_factory=list)
    supported_installers: List[str] = field(default_factory=list)
    supported_package_managers: List[str] = field(default_factory=list)
    auto_install_supported: bool = False
    runtime_support: Dict[str, Any] = field(default_factory=dict)
    runtime: Dict[str, Any] = field(default_factory=dict)
    runtime_verify_failed: bool = False
    install_attempted: bool = False
    installed: bool = False
    selected_installer: str = ""
    unsupported_installers: List[str] = field(default_factory=list)


_AUTO_INSTALL_PACKAGE_MANAGERS = {"apt", "npm", "go"}


def _normalize_installer_kind(value: object) -> str:
    normalized = _normalize_metadata_value(value).lower().replace("_", "-")
    aliases = {
        "apt-get": "apt",
        "homebrew": "brew",
        "node": "npm",
        "pip": "pip",
        "pip3": "pip",
        "python": "pip",
        "pnpm": "npm",
        "yarn": "npm",
        "cargo-install": "cargo",
    }
    return aliases.get(normalized, normalized)


def _normalize_os_family(value: object) -> str:
    normalized = _normalize_metadata_value(value).lower().replace("_", "-")
    aliases = {
        "alpine": "linux",
        "amzn": "linux",
        "arch": "linux",
        "centos": "linux",
        "darwin": "macos",
        "debian": "linux",
        "fedora": "linux",
        "linux-gnu": "linux",
        "mac": "macos",
        "macosx": "macos",
        "opensuse": "linux",
        "osx": "macos",
        "rhel": "linux",
        "rocky": "linux",
        "ubuntu": "linux",
        "win": "windows",
        "win32": "windows",
        "mingw": "windows",
        "cygwin": "windows",
    }
    return aliases.get(normalized, normalized or "unknown")


def _normalize_architecture(value: object) -> str:
    normalized = _normalize_metadata_value(value).lower().replace("_", "-")
    aliases = {
        "x64": "x86-64",
        "amd64": "x86-64",
        "x86_64": "x86-64",
        "aarch64": "arm64",
        "arm64e": "arm64",
    }
    return aliases.get(normalized, normalized or "unknown")


def _normalize_execution_mode(value: object) -> str:
    normalized = _normalize_metadata_value(value).lower().replace("_", "-")
    aliases = {
        "docker": "container",
        "compose": "container",
        "local": "host",
        "native": "host",
    }
    return aliases.get(normalized, normalized or "unknown")


def _package_manager_probe_kinds() -> List[str]:
    return [
        "apt",
        "brew",
        "choco",
        "winget",
        "scoop",
        "npm",
        "go",
        "pipx",
        "pip",
        "dnf",
        "yum",
        "apk",
        "pacman",
        "zypper",
        "cargo",
    ]


def _package_manager_probe_command(kind: str) -> str:
    commands = {
        "apt": "command -v apt-get",
        "brew": "command -v brew",
        "choco": "command -v choco",
        "winget": "command -v winget",
        "scoop": "command -v scoop",
        "npm": "command -v npm",
        "go": "command -v go",
        "pipx": "command -v pipx",
        "pip": "command -v pip",
        "dnf": "command -v dnf",
        "yum": "command -v yum",
        "apk": "command -v apk",
        "pacman": "command -v pacman",
        "zypper": "command -v zypper",
        "cargo": "command -v cargo",
    }
    return commands[kind]


def _normalize_metadata_kind_list(values: object) -> List[str]:
    return [_normalize_installer_kind(value) for value in _normalize_metadata_list(values)]


def _runtime_descriptor_payload(runtime: OpenClawRuntimeDescriptor) -> Dict[str, Any]:
    return {
        "execution_mode": runtime.execution_mode,
        "os_family": runtime.os_family,
        "architecture": runtime.architecture,
        "package_managers": list(runtime.package_managers),
        "supports_host_integration": bool(runtime.supports_host_integration),
        "service_name": runtime.service_name,
    }


def _runtime_label(runtime: OpenClawRuntimeDescriptor) -> str:
    return f"{runtime.execution_mode} {runtime.os_family} runtime"


def _dedupe_preserve(values: Iterable[str]) -> List[str]:
    seen: set[str] = set()
    ordered: List[str] = []
    for value in values:
        if not value or value in seen:
            continue
        seen.add(value)
        ordered.append(value)
    return ordered


def _parse_skill_frontmatter(skill_md: Path) -> Dict[str, object]:
    text = skill_md.read_text()
    if not text.startswith("---\n"):
        return {}
    try:
        _, frontmatter, _ = text.split("---", 2)
    except ValueError:
        return {}
    parsed = yaml.safe_load(frontmatter) or {}
    if not isinstance(parsed, dict):
        return {}
    metadata = parsed.get("metadata")
    if isinstance(metadata, str):
        try:
            parsed["metadata"] = json.loads(metadata)
        except Exception:
            pass
    return parsed


def _skill_dirs(install_dir: Path) -> List[Path]:
    candidates = [install_dir / "skills", install_dir / ".openclaw" / "skills"]
    workspace_dir = install_dir / "workspace" / "skills"
    candidates.append(workspace_dir)
    return [path for path in candidates if path.exists()]


def discover_openclaw_skills(install_dir: Path) -> List[OpenClawSkill]:
    discovered: Dict[str, OpenClawSkill] = {}
    for skills_root in _skill_dirs(install_dir):
        for skill_md in sorted(skills_root.glob("*/SKILL.md")):
            frontmatter = _parse_skill_frontmatter(skill_md)
            name = str(frontmatter.get("name") or skill_md.parent.name).strip()
            description = str(frontmatter.get("description") or name).strip()
            metadata = frontmatter.get("metadata") or {}
            if not isinstance(metadata, dict):
                metadata = {}
            openclaw_meta = metadata.get("openclaw") or {}
            if not isinstance(openclaw_meta, dict):
                openclaw_meta = {}
            requires = openclaw_meta.get("requires") or {}
            if not isinstance(requires, dict):
                requires = {}
            skill_key = str(openclaw_meta.get("skillKey") or name).strip()
            install_specs = openclaw_meta.get("install") or []
            install_options: List[OpenClawSkillInstallOption] = []
            if isinstance(install_specs, list):
                for idx, spec in enumerate(install_specs):
                    if not isinstance(spec, dict):
                        continue
                    install_options.append(
                        OpenClawSkillInstallOption(
                            id=str(spec.get("id") or f"option-{idx + 1}"),
                            label=str(spec.get("label") or spec.get("kind") or f"option-{idx + 1}"),
                            kind=_normalize_installer_kind(spec.get("kind")),
                            bins=_normalize_metadata_list(spec.get("bins", [])),
                            formula=_normalize_metadata_value(spec.get("formula")),
                            package=_normalize_metadata_value(spec.get("package")),
                            module=_normalize_metadata_value(spec.get("module")),
                        )
                    )
            primary_env_raw = openclaw_meta.get("primaryEnv")
            primary_env = _normalize_metadata_value(primary_env_raw)

            discovered[skill_key] = OpenClawSkill(
                key=skill_key,
                name=name,
                description=description,
                skill_dir=skill_md.parent,
                primary_env=primary_env or None,
                required_env=_normalize_metadata_list(requires.get("env", [])),
                required_bins=_normalize_metadata_list(requires.get("bins", [])),
                any_bins=_normalize_metadata_list(requires.get("anyBins", [])),
                install_options=install_options,
                supported_execution_modes=_dedupe_preserve(_normalize_execution_mode(value) for value in _normalize_metadata_list(openclaw_meta.get("supportedExecutionModes", []))),
                supported_os_families=_dedupe_preserve(_normalize_os_family(value) for value in _normalize_metadata_list(openclaw_meta.get("supportedOsFamilies", []))),
                supported_architectures=_dedupe_preserve(_normalize_architecture(value) for value in _normalize_metadata_list(openclaw_meta.get("supportedArchitectures", []))),
                supported_package_managers=_dedupe_preserve(_normalize_installer_kind(value) for value in _normalize_metadata_list(openclaw_meta.get("supportedPackageManagers", []))),
                requires_host_integration=bool(openclaw_meta.get("requiresHostIntegration")),
            )
    return sorted(discovered.values(), key=lambda skill: skill.key)


def check_openclaw_skill(
    skill: OpenClawSkill,
    env_lookup: Optional[Callable[[str], Optional[str]]] = None,
    bin_lookup: Optional[Callable[[str], bool]] = None,
) -> OpenClawSkillCheck:
    resolver = env_lookup or (lambda key: None)
    bin_resolver = bin_lookup or (lambda name: shutil.which(name) is not None)
    required_env = [
        env_name
        for env_name in dict.fromkeys([skill.primary_env, *skill.required_env])
        if env_name
    ]
    missing_env = [env_name for env_name in required_env if env_name and not resolver(env_name)]
    missing_bins = [bin_name for bin_name in skill.required_bins if not bin_resolver(bin_name)]
    if skill.any_bins and not any(bin_resolver(bin_name) for bin_name in skill.any_bins):
        missing_bins.extend(skill.any_bins)
    install_help = [option.label for option in skill.install_options]
    return OpenClawSkillCheck(
        key=skill.key,
        ready=not missing_env and not missing_bins,
        missing_env=missing_env,
        missing_bins=missing_bins,
        install_help=install_help,
    )


def _load_compose_services(install_dir: Path) -> Dict[str, Any]:
    for name in ("docker-compose.yml", "docker-compose.yaml"):
        compose_path = install_dir / name
        if compose_path.exists():
            data = yaml.safe_load(compose_path.read_text()) or {}
            services = data.get("services", {})
            return services if isinstance(services, dict) else {}
    return {}


def _runtime_service_name(install_dir: Path) -> str:
    services = _load_compose_services(install_dir)
    for candidate in ("openclaw-gateway", "gateway"):
        if candidate in services:
            return candidate
    return next(iter(services.keys()), "openclaw-gateway")


def _resolve_runtime_base_image(install_dir: Path, service_name: str, default_image: str) -> str:
    from armorer import docker_runner
    from armorer.installers.dynamic.local_images import compose_source_revision, docker_image_source_revision

    ps = docker_runner.compose_ps(
        cwd=install_dir,
        args=["--status", "running", "-q", service_name],
    )
    container_id = str(getattr(ps, "stdout", "") or "").strip()
    if not container_id:
        return default_image
    inspect = docker_runner.docker_container_inspect_format(container_id, "{{.Config.Image}}")
    image_ref = str(getattr(inspect, "stdout", "") or "").strip()
    if image_ref.startswith("sha256:"):
        return default_image
    if image_ref.startswith("openclaw:armorer-"):
        source_rev = compose_source_revision(cwd=install_dir)
        image_rev = docker_image_source_revision(image_ref)
        if source_rev and image_rev != source_rev:
            return default_image
    return image_ref or default_image


def _compose_image_default(image_ref: str, fallback: str) -> str:
    normalized = _normalize_metadata_value(image_ref)
    match = re.fullmatch(r"\$\{[A-Z_][A-Z0-9_]*(?::?-([^}]+))?\}", normalized)
    if match:
        return _normalize_metadata_value(match.group(1)) or fallback
    return normalized or fallback


def _resolve_runtime_user(install_dir: Path, service_name: str, base_image: str, service_config: Optional[Dict[str, Any]] = None) -> str:
    configured_user = ""
    if isinstance(service_config, dict):
        configured_user = _normalize_metadata_value(service_config.get("user"))
        if configured_user:
            return configured_user

    from armorer import docker_runner

    ps = docker_runner.compose_ps(
        cwd=install_dir,
        args=["--status", "running", "-q", service_name],
    )
    container_id = str(getattr(ps, "stdout", "") or "").strip()
    if container_id:
        inspect = docker_runner.docker_container_inspect_format(container_id, "{{.Config.User}}")
        runtime_user = _normalize_metadata_value(getattr(inspect, "stdout", ""))
        if runtime_user:
            return runtime_user

    inspect_image = docker_runner.docker_image_inspect_format(base_image, "{{.Config.User}}")
    return _normalize_metadata_value(getattr(inspect_image, "stdout", ""))


def _host_runtime_package_managers() -> List[str]:
    return [
        kind
        for kind in _package_manager_probe_kinds()
        if shutil.which(_package_manager_probe_command(kind).rsplit(" ", 1)[-1]) is not None
    ]


def _runtime_shell_capture(
    install_dir: Path,
    shell_cmd: str,
    *,
    service_name: Optional[str] = None,
) -> tuple[int, str]:
    service = service_name or _runtime_service_name(install_dir)
    from armorer import docker_runner

    services = _load_compose_services(install_dir)
    if service not in services:
        completed = subprocess.run(
            ["/bin/sh", "-lc", shell_cmd],
            capture_output=True,
            text=True,
        )
        return completed.returncode, completed.stdout

    ps = docker_runner.compose_ps(
        cwd=install_dir,
        args=["--status", "running", "-q", service],
    )
    if str(getattr(ps, "stdout", "") or "").strip():
        result = docker_runner.compose_exec(
            cwd=install_dir,
            service=service,
            exec_args=("/bin/sh", "-lc", shell_cmd),
        )
    else:
        result = docker_runner.compose_run(
            cwd=install_dir,
            service=service,
            entrypoint="/bin/sh",
            run_args=("-lc", shell_cmd),
        )
    return result.returncode, str(getattr(result, "stdout", "") or "")


def describe_openclaw_runtime(install_dir: Path) -> OpenClawRuntimeDescriptor:
    services = _load_compose_services(install_dir)
    service_name = _runtime_service_name(install_dir)
    if service_name in services:
        shell_cmd = "\n".join(
            [
                'mode=container',
                'arch="$(uname -m 2>/dev/null || echo unknown)"',
                'if [ -r /etc/os-release ]; then . /etc/os-release 2>/dev/null; echo "os=${ID:-unknown}"; else echo "os=$(uname -s 2>/dev/null || echo unknown)"; fi',
                'echo "arch=$arch"',
                'for pm in apt brew choco winget scoop npm go pipx pip dnf yum apk pacman zypper cargo; do',
                '  if command -v "$pm" >/dev/null 2>&1; then echo "pm=$pm"; fi',
                'done',
            ]
        )
        code, stdout = _runtime_shell_capture(install_dir, shell_cmd, service_name=service_name)
        os_family = "unknown"
        architecture = "unknown"
        package_managers: List[str] = []
        if code == 0:
            for raw_line in stdout.splitlines():
                line = raw_line.strip()
                if line.startswith("os="):
                    os_family = _normalize_os_family(line.split("=", 1)[1])
                elif line.startswith("arch="):
                    architecture = _normalize_architecture(line.split("=", 1)[1])
                elif line.startswith("pm="):
                    package_managers.append(_normalize_installer_kind(line.split("=", 1)[1]))
        return OpenClawRuntimeDescriptor(
            execution_mode="container",
            os_family=os_family,
            architecture=architecture,
            package_managers=_dedupe_preserve(package_managers),
            supports_host_integration=False,
            service_name=service_name,
        )

    return OpenClawRuntimeDescriptor(
        execution_mode="host",
        os_family=_normalize_os_family(platform.system()),
        architecture=_normalize_architecture(platform.machine()),
        package_managers=_dedupe_preserve(_host_runtime_package_managers()),
        supports_host_integration=True,
        service_name="",
    )


def runtime_openclaw_bin_exists(install_dir: Path, bin_name: str, service_name: Optional[str] = None) -> bool:
    service = service_name or _runtime_service_name(install_dir)
    shell_cmd = f"command -v {shlex.quote(bin_name)} >/dev/null 2>&1"
    code, _stdout = _runtime_shell_capture(install_dir, shell_cmd, service_name=service)
    return code == 0


def _selected_skills_need_github_git_helper(selected_skills: Iterable[OpenClawSkill]) -> bool:
    return any(
        isinstance(skill, OpenClawSkill) and skill.key in {"github", "gh-issues"}
        for skill in selected_skills
    )


def _runtime_github_system_git_helper_ready(install_dir: Path) -> bool:
    shell_cmd = "\n".join(
        [
            "command -v git >/dev/null 2>&1 || exit 1",
            "command -v armorer-github-credential-helper >/dev/null 2>&1 || exit 1",
            "test -x /usr/local/bin/git || exit 1",
            "test -x /usr/local/bin/armorer-github-askpass || exit 1",
            "command -v git | grep -q '^/usr/local/bin/git$' || exit 1",
            "grep -q 'exec /usr/bin/git' /usr/local/bin/git || exit 1",
            "grep -q 'x-access-token' /usr/local/bin/armorer-github-askpass || exit 1",
            "grep -q 'x-access-token' /usr/local/bin/armorer-github-credential-helper || exit 1",
            "git config --system --get-all credential.https://github.com.helper 2>/dev/null | grep -q armorer-github-credential-helper",
        ]
    )
    code, _stdout = _runtime_shell_capture(install_dir, shell_cmd)
    return code == 0


def runtime_openclaw_bin_map(
    install_dir: Path,
    bin_names: Iterable[str],
    service_name: Optional[str] = None,
) -> Dict[str, bool]:
    service = service_name or _runtime_service_name(install_dir)
    ordered_names = _dedupe_preserve(str(name).strip() for name in bin_names if str(name).strip())
    if not ordered_names:
        return {}
    shell_lines = [
        f'for bin in {" ".join(shlex.quote(name) for name in ordered_names)}; do',
        '  if command -v "$bin" >/dev/null 2>&1; then',
        '    printf "%s=1\\n" "$bin"',
        "  else",
        '    printf "%s=0\\n" "$bin"',
        "  fi",
        "done",
    ]
    code, stdout = _runtime_shell_capture(install_dir, "\n".join(shell_lines), service_name=service)
    results: Dict[str, bool] = {}
    if code == 0:
        for raw_line in stdout.splitlines():
            name, _sep, present = raw_line.partition("=")
            normalized = name.strip()
            if not normalized:
                continue
            results[normalized] = present.strip() == "1"
    for name in ordered_names:
        results.setdefault(name, False)
    return results


def _select_runtime_install_option(
    skill: OpenClawSkill,
    runtime: Optional[OpenClawRuntimeDescriptor] = None,
    *,
    auto_install_only: bool = True,
) -> Optional[OpenClawSkillInstallOption]:
    supported_order = ("apt", "npm", "go") if auto_install_only else tuple(
        _dedupe_preserve(
            [
                *(runtime.package_managers if runtime else []),
                "apt",
                "brew",
                "choco",
                "winget",
                "scoop",
                "npm",
                "pipx",
                "go",
                "cargo",
            ]
        )
    )
    for kind in supported_order:
        for option in skill.install_options:
            if option.kind == kind:
                if runtime and kind not in runtime.package_managers:
                    continue
                if kind == "apt" and option.package:
                    return option
                if kind == "npm" and option.package:
                    return option
                if kind == "go" and option.module:
                    return option
                if not auto_install_only and kind in {"brew", "choco", "winget", "scoop", "pipx", "cargo"}:
                    return option
    return None


def assess_openclaw_skill_feasibility(
    skill: OpenClawSkill,
    runtime: OpenClawRuntimeDescriptor,
    *,
    env_lookup: Optional[Callable[[str], Optional[str]]] = None,
    bin_lookup: Optional[Callable[[str], bool]] = None,
) -> OpenClawSkillFeasibility:
    result = check_openclaw_skill(skill, env_lookup=env_lookup, bin_lookup=bin_lookup)
    supported_installers = _dedupe_preserve(
        option.label or option.kind
        for option in skill.install_options
        if option.kind and option.kind in runtime.package_managers
    )
    matching_package_managers = _dedupe_preserve(
        manager
        for manager in [*skill.supported_package_managers, *[option.kind for option in skill.install_options]]
        if manager and manager in runtime.package_managers
    )
    declared_support = bool(
        matching_package_managers
        or (skill.supported_execution_modes and runtime.execution_mode in skill.supported_execution_modes)
        or (skill.supported_os_families and runtime.os_family in skill.supported_os_families)
        or (skill.supported_architectures and runtime.architecture in skill.supported_architectures)
    )

    incompatible_reasons: List[str] = []
    if skill.requires_host_integration and not runtime.supports_host_integration:
        incompatible_reasons.append(f"Unavailable in {runtime.execution_mode} runtime: skill requires host desktop integration.")
    if skill.supported_execution_modes and runtime.execution_mode not in skill.supported_execution_modes:
        incompatible_reasons.append(
            f"Unavailable on {_runtime_label(runtime)}: no declared support for {runtime.execution_mode} execution mode."
        )
    if skill.supported_os_families and runtime.os_family not in skill.supported_os_families:
        incompatible_reasons.append(
            f"Unavailable on {_runtime_label(runtime)}: no declared support for {runtime.os_family}."
        )
    if skill.supported_architectures and runtime.architecture not in skill.supported_architectures:
        incompatible_reasons.append(
            f"Unavailable on {_runtime_label(runtime)}: no declared support for {runtime.architecture}."
        )

    selectable = False
    reason = ""
    if incompatible_reasons:
        reason = incompatible_reasons[0]
    else:
        selectable = bool(result.ready or declared_support)
        if not selectable:
            installer_kinds = _dedupe_preserve(option.kind for option in skill.install_options if option.kind)
            if installer_kinds:
                reason = (
                    f"Unavailable on {_runtime_label(runtime)}: skill only declares "
                    f"{', '.join(installer_kinds)} installers."
                )
            else:
                reason = f"No declared support for {_runtime_label(runtime)}."

    auto_install_option = _select_runtime_install_option(skill, runtime, auto_install_only=True)
    auto_install_supported = bool(selectable and result.missing_bins and auto_install_option)
    if selectable and not result.ready:
        if result.missing_env and result.missing_bins:
            status = "needs_setup"
        elif result.missing_env:
            status = "needs_credentials"
        elif result.missing_bins and auto_install_supported:
            status = "auto_installable"
        elif result.missing_bins:
            status = "needs_runtime"
            if not reason:
                if supported_installers:
                    reason = (
                        f"Runtime binaries still missing: {', '.join(result.missing_bins)}. "
                        f"Install them for {_runtime_label(runtime)} using {', '.join(supported_installers)} and retry."
                    )
                else:
                    reason = (
                        f"Runtime binaries still missing: {', '.join(result.missing_bins)} for {_runtime_label(runtime)}."
                    )
        else:
            status = "needs_setup"
    else:
        status = "ready" if result.ready else "unavailable"

    return OpenClawSkillFeasibility(
        key=skill.key,
        ready=result.ready,
        selectable=selectable,
        status=status,
        reason=reason,
        missing_env=list(result.missing_env),
        missing_bins=list(result.missing_bins),
        install_help=list(result.install_help),
        supported_installers=supported_installers,
        supported_package_managers=matching_package_managers,
        auto_install_supported=auto_install_supported,
        runtime_support={
            "supported_execution_modes": list(skill.supported_execution_modes),
            "supported_os_families": list(skill.supported_os_families),
            "supported_architectures": list(skill.supported_architectures),
            "supported_package_managers": list(skill.supported_package_managers),
            "requires_host_integration": bool(skill.requires_host_integration),
        },
        runtime=_runtime_descriptor_payload(runtime),
        selected_installer=(auto_install_option.label or auto_install_option.kind) if auto_install_option else "",
        unsupported_installers=[
            option.label or option.kind
            for option in skill.install_options
            if option.kind and option.kind not in runtime.package_managers
        ],
    )


def _runtime_overlay_paths(install_dir: Path) -> tuple[Path, Path]:
    armorer_dir = install_dir / ".armorer"
    return armorer_dir / "openclaw-runtime.Dockerfile", install_dir / "docker-compose.override.yml"


def _dockerfile_write_file(path: str, lines: List[str]) -> str:
    quoted_lines = " ".join(shlex.quote(line) for line in lines)
    return f"RUN printf '%s\\n' {quoted_lines} > {shlex.quote(path)}"


_COMMON_OPENCLAW_SECRET_ENV_KEYS = {
    "ANTHROPIC_API_KEY",
    "BRAVE_API_KEY",
    "GEMINI_API_KEY",
    "GH_TOKEN",
    "GOOGLE_API_KEY",
    "NOTION_API_KEY",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "TELEGRAM_BOT_TOKEN",
}


def _read_env_file(path: Path) -> Dict[str, str]:
    values: Dict[str, str] = {}
    if not path.exists():
        return values
    try:
        lines = path.read_text().splitlines()
    except Exception:
        return values
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        if key:
            values[key] = value
    return values


def _looks_like_secret_env_key(key: str) -> bool:
    if not re.fullmatch(r"[A-Z][A-Z0-9_]*", key):
        return False
    if key in _COMMON_OPENCLAW_SECRET_ENV_KEYS:
        return True
    return key.endswith(("_API_KEY", "_TOKEN", "_SECRET", "_CLIENT_SECRET", "_PRIVATE_KEY", "_PASSWORD"))


def _runtime_credential_env_keys(install_dir: Path, selected_skills: Iterable[OpenClawSkill]) -> List[str]:
    keys = set(_COMMON_OPENCLAW_SECRET_ENV_KEYS)
    for skill in selected_skills:
        if skill.primary_env:
            keys.add(skill.primary_env)
        keys.update(skill.required_env)
    for path in (install_dir / ".env", install_dir / ".openclaw" / ".env"):
        for key, value in _read_env_file(path).items():
            if value and _looks_like_secret_env_key(key):
                keys.add(key)
    return sorted(key for key in keys if _looks_like_secret_env_key(key))


def _persist_runtime_image_env(install_dir: Path, image_tag: str, credential_env_keys: Iterable[str] = ()) -> None:
    env_path = install_dir / ".env"
    lines: List[str] = []
    if env_path.exists():
        try:
            lines = env_path.read_text().splitlines()
        except Exception:
            lines = []

    runtime_env = _read_env_file(install_dir / ".openclaw" / ".env")
    compose_env = _read_env_file(env_path)
    synced_values = {
        key: runtime_env[key]
        for key in credential_env_keys
        if runtime_env.get(key) and not compose_env.get(key)
    }

    output: List[str] = []
    replaced = False
    replaced_synced: set[str] = set()
    for line in lines:
        stripped = line.strip()
        if stripped and not stripped.startswith("#") and "=" in line:
            key, _value = line.split("=", 1)
            normalized_key = key.strip()
            if normalized_key == "OPENCLAW_IMAGE":
                output.append(f"OPENCLAW_IMAGE={image_tag}")
                replaced = True
                continue
            if normalized_key in synced_values:
                output.append(f"{normalized_key}={synced_values[normalized_key]}")
                replaced_synced.add(normalized_key)
                continue
        output.append(line)

    for key in sorted(set(synced_values) - replaced_synced):
        if output and output[-1].strip():
            output.append("")
        output.append(f"{key}={synced_values[key]}")

    if not replaced:
        if output and output[-1].strip():
            output.append("")
        output.append(f"OPENCLAW_IMAGE={image_tag}")

    env_path.write_text("\n".join(output).rstrip() + "\n")


_OPENCLAW_COMMON_RUNTIME_NPM_PACKAGES = [
    "@anthropic-ai/sdk@0.91.0",
    "@anthropic-ai/vertex-sdk@^0.16.0",
    "@aws/bedrock-token-generator@^1.1.0",
    "@google/genai@^1.50.1",
    "@mariozechner/pi-agent-core@0.70.2",
    "@mariozechner/pi-ai@0.70.2",
    "typebox@1.1.32",
    "ws@^8.20.0",
]


def _render_runtime_overlay(
    base_image: str,
    image_tag: str,
    apt_packages: List[str],
    npm_packages: List[str],
    root_npm_packages: List[str],
    go_modules: List[str],
    credential_env_keys: List[str],
    runtime_user: str = "",
) -> tuple[str, str]:
    dockerfile_lines: List[str] = []
    needs_github_git_helper = "GH_TOKEN" in set(credential_env_keys or [])
    if go_modules:
        dockerfile_lines.extend(
            [
                "FROM golang:1.24-bookworm AS armorer_go_builder",
                "ENV CGO_ENABLED=0 GOBIN=/opt/armorer/bin",
                "RUN mkdir -p /opt/armorer/bin",
                "RUN " + " && ".join(f"go install {module}" for module in go_modules),
                "",
            ]
        )
    dockerfile_lines.append(f"ARG OPENCLAW_BASE_IMAGE={base_image}")
    dockerfile_lines.append("FROM ${OPENCLAW_BASE_IMAGE}")
    needs_root = bool(apt_packages or npm_packages or root_npm_packages or needs_github_git_helper)
    normalized_user = _normalize_metadata_value(runtime_user)
    if needs_root:
        dockerfile_lines.append("USER root")
    if apt_packages:
        dockerfile_lines.append(
            "RUN apt-get update && apt-get install -y --no-install-recommends "
            + " ".join(apt_packages)
            + " && rm -rf /var/lib/apt/lists/*"
        )
    if npm_packages:
        dockerfile_lines.append("RUN npm install -g " + " ".join(npm_packages))
    if root_npm_packages:
        dockerfile_lines.append(
            "RUN cd /app && npm install --no-save --no-fund --no-audit "
            + " ".join(root_npm_packages)
        )
    if go_modules:
        dockerfile_lines.append("COPY --from=armorer_go_builder /opt/armorer/bin/ /usr/local/bin/")
    if needs_github_git_helper:
        dockerfile_lines.extend(
            [
                _dockerfile_write_file(
                    "/usr/local/bin/armorer-github-credential-helper",
                    [
                        "#!/bin/sh",
                        "case \"${1:-get}\" in",
                        "  get) ;;",
                        "  *) exit 0 ;;",
                        "esac",
                        "token=\"${GH_TOKEN:-${GITHUB_TOKEN:-}}\"",
                        "if [ -z \"$token\" ] && [ -r /home/node/.openclaw/.env ]; then",
                        "  token=\"$(awk -F= '/^(GH_TOKEN|GITHUB_TOKEN)=/ {print $2; exit}' /home/node/.openclaw/.env)\"",
                        "fi",
                        "if [ -n \"$token\" ]; then",
                        "  printf 'protocol=https\\nhost=github.com\\nusername=x-access-token\\npassword=%s\\n\\n' \"$token\"",
                        "fi",
                    ],
                ),
                "RUN chmod 755 /usr/local/bin/armorer-github-credential-helper "
                "&& git config --system --replace-all credential.https://github.com.helper '!/usr/local/bin/armorer-github-credential-helper'",
                _dockerfile_write_file(
                    "/usr/local/bin/armorer-github-askpass",
                    [
                        "#!/bin/sh",
                        "case \"$1\" in",
                        "  *Username*) printf '%s\\n' x-access-token ;;",
                        "  *Password*)",
                        "    token=\"${GH_TOKEN:-${GITHUB_TOKEN:-}}\"",
                        "    if [ -z \"$token\" ] && [ -r /home/node/.openclaw/.env ]; then",
                        "      token=\"$(awk -F= '/^(GH_TOKEN|GITHUB_TOKEN)=/ {print $2; exit}' /home/node/.openclaw/.env)\"",
                        "    fi",
                        "    printf '%s\\n' \"$token\"",
                        "    ;;",
                        "  *) printf '\\n' ;;",
                        "esac",
                    ],
                ),
                _dockerfile_write_file(
                    "/usr/local/bin/git",
                    [
                        "#!/bin/sh",
                        "export GIT_TERMINAL_PROMPT=\"${GIT_TERMINAL_PROMPT:-0}\"",
                        "export GIT_ASKPASS=\"${GIT_ASKPASS:-/usr/local/bin/armorer-github-askpass}\"",
                        "unset GIT_CONFIG_NOSYSTEM",
                        "exec /usr/bin/git \"$@\"",
                    ],
                ),
                "RUN chmod 755 /usr/local/bin/armorer-github-askpass /usr/local/bin/git",
            ]
        )
    if needs_root and normalized_user and normalized_user not in {"root", "0"}:
        dockerfile_lines.append(f"USER {normalized_user}")
    dockerfile_text = "\n".join(dockerfile_lines).rstrip() + "\n"

    runtime_environment = {
        "NPM_CONFIG_CACHE": "/home/node/.openclaw/.npm-cache",
        "npm_config_cache": "/home/node/.openclaw/.npm-cache",
        "CHROME_BIN": "/usr/bin/chromium",
        "GIT_CONFIG_GLOBAL": "/home/node/.openclaw/.gitconfig",
        "XDG_CACHE_HOME": "/tmp/openclaw-cache",
        "XDG_CONFIG_HOME": "/tmp/openclaw-config",
        "XDG_DATA_HOME": "/tmp/openclaw-data",
    }

    override = {
        "services": {
            "openclaw-gateway": {
                "build": {
                    "context": ".",
                    "dockerfile": ".armorer/openclaw-runtime.Dockerfile",
                    "args": {
                        "OPENCLAW_BASE_IMAGE": base_image,
                    },
                },
                "image": image_tag,
                "env_file": [".openclaw/.env"],
                "environment": dict(runtime_environment),
            },
            "openclaw-cli": {
                "image": image_tag,
                "env_file": [".openclaw/.env"],
                "environment": dict(runtime_environment),
            },
        }
    }
    return dockerfile_text, yaml.safe_dump(override, sort_keys=False)


def bootstrap_openclaw_skill_runtime_auth(
    install_dir: Path,
    selected_skills: List[OpenClawSkill],
    env_lookup: Optional[Callable[[str], Optional[str]]] = None,
) -> Dict[str, Any]:
    skill_keys = {skill.key for skill in selected_skills if isinstance(skill, OpenClawSkill)}
    needs_github = bool(skill_keys & {"github", "gh-issues"})
    if not needs_github:
        return {"ok": True, "actions": [], "warnings": []}

    resolver = env_lookup or (lambda key: None)
    if not str(resolver("GH_TOKEN") or "").strip():
        return {"ok": True, "actions": [], "warnings": ["GitHub git auth was not configured because GH_TOKEN is missing."]}

    shell_cmd = "\n".join(
        [
            'set -eu',
            'if ! command -v gh >/dev/null 2>&1 || ! command -v git >/dev/null 2>&1; then exit 0; fi',
            'export GIT_CONFIG_GLOBAL="${GIT_CONFIG_GLOBAL:-/home/node/.openclaw/.gitconfig}"',
            'mkdir -p "$(dirname "$GIT_CONFIG_GLOBAL")"',
            'touch "$GIT_CONFIG_GLOBAL"',
            'GH_TOKEN="${GH_TOKEN:-}" gh auth setup-git --hostname github.com >/dev/null',
            'GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/cli/cli HEAD >/dev/null',
            'echo github_git_auth_ready',
        ]
    )
    code, stdout = _runtime_shell_capture(install_dir, shell_cmd)
    if code == 0 and "github_git_auth_ready" in stdout:
        return {"ok": True, "actions": ["github_git_auth"], "warnings": []}
    return {
        "ok": False,
        "actions": [],
        "warnings": ["GitHub token is present, but OpenClaw runtime git auth could not be configured."],
    }


def ensure_openclaw_skill_runtime_dependencies(
    install_dir: Path,
    selected_skills: List[OpenClawSkill],
    env_lookup: Optional[Callable[[str], Optional[str]]] = None,
) -> Dict[str, Any]:
    selected = [skill for skill in selected_skills if isinstance(skill, OpenClawSkill)]

    runtime = describe_openclaw_runtime(install_dir)
    github_helper_missing = (
        _selected_skills_need_github_git_helper(selected)
        and not _runtime_github_system_git_helper_ready(install_dir)
    )
    missing_runtime: List[tuple[OpenClawSkill, OpenClawSkillFeasibility]] = []
    warnings: List[str] = []
    blocked: List[str] = []
    skill_results: Dict[str, Dict[str, Any]] = {}
    for skill in selected:
        feasibility = assess_openclaw_skill_feasibility(
            skill,
            runtime,
            env_lookup=env_lookup,
            bin_lookup=lambda name: runtime_openclaw_bin_exists(install_dir, name),
        )
        skill_results[skill.key] = {
            "key": skill.key,
            "ready": feasibility.ready,
            "selectable": feasibility.selectable,
            "status": feasibility.status,
            "reason": feasibility.reason,
            "missing_env": list(feasibility.missing_env),
            "missing_bins": list(feasibility.missing_bins),
            "install_help": list(feasibility.install_help),
            "supported_installers": list(feasibility.supported_installers),
            "supported_package_managers": list(feasibility.supported_package_managers),
            "auto_install_supported": feasibility.auto_install_supported,
            "runtime_support": dict(feasibility.runtime_support),
            "runtime": dict(feasibility.runtime),
            "install_attempted": False,
            "installed": False,
            "runtime_verify_failed": False,
            "unsupported_installers": list(feasibility.unsupported_installers),
            "selected_installer": feasibility.selected_installer,
        }
        if not feasibility.selectable:
            blocked.append(skill.key)
            continue
        if feasibility.missing_bins and feasibility.auto_install_supported:
            missing_runtime.append((skill, feasibility))

    if not missing_runtime and not github_helper_missing:
        return {"installed": [], "warnings": warnings, "blocked": blocked, "skills": skill_results, "runtime": _runtime_descriptor_payload(runtime)}

    services = _load_compose_services(install_dir)
    gateway = services.get("openclaw-gateway", {}) if isinstance(services.get("openclaw-gateway"), dict) else {}
    compose_image = _compose_image_default(str(gateway.get("image") or ""), "openclaw:local")
    env_image = _normalize_metadata_value(_read_env_file(install_dir / ".env").get("OPENCLAW_IMAGE"))
    if env_image and compose_image == "openclaw:local":
        compose_image = env_image
    base_image = _resolve_runtime_base_image(install_dir, "openclaw-gateway", compose_image)
    runtime_user = _resolve_runtime_user(install_dir, "openclaw-gateway", base_image, gateway)

    apt_packages: List[str] = []
    npm_packages: List[str] = []
    go_modules: List[str] = []
    installed_labels: List[str] = []
    for skill, _feasibility in missing_runtime:
        skill_state = skill_results.setdefault(
            skill.key,
            {
                "key": skill.key,
                "ready": False,
                "missing_bins": [],
                "install_attempted": False,
                "installed": False,
                "runtime_verify_failed": False,
                "unsupported_installers": [],
                "selected_installer": "",
            },
        )
        option = _select_runtime_install_option(skill, runtime, auto_install_only=True)
        if not option:
            blocked.append(skill.key)
            skill_state["auto_install_supported"] = False
            continue
        skill_state["install_attempted"] = True
        skill_state["selected_installer"] = option.label or option.kind
        if option.kind == "apt" and option.package:
            apt_packages.append(option.package)
            installed_labels.append(skill.key)
        elif option.kind == "npm" and option.package:
            npm_packages.append(option.package)
            installed_labels.append(skill.key)
        elif option.kind == "go" and option.module:
            go_modules.append(option.module)
            installed_labels.append(skill.key)
        else:
            blocked.append(skill.key)
            skill_state["unsupported_installers"] = [option.label]
            skill_state["auto_install_supported"] = False

    root_npm_packages = sorted(set(_OPENCLAW_COMMON_RUNTIME_NPM_PACKAGES))
    if not apt_packages and not npm_packages and not go_modules and not root_npm_packages:
        for skill_key in blocked:
            skill_results.setdefault(skill_key, {}).setdefault("ready", False)
        return {"installed": [], "warnings": warnings, "blocked": blocked, "skills": skill_results, "runtime": _runtime_descriptor_payload(runtime)}

    key_parts = [base_image, *sorted(apt_packages), *sorted(npm_packages), *root_npm_packages, *sorted(go_modules)]
    image_hash = hashlib.sha256("|".join(key_parts).encode()).hexdigest()[:12]
    image_tag = f"openclaw:armorer-{image_hash}"
    credential_env_keys = _runtime_credential_env_keys(install_dir, selected)
    dockerfile_path, override_path = _runtime_overlay_paths(install_dir)
    dockerfile_path.parent.mkdir(parents=True, exist_ok=True)
    dockerfile_text, override_text = _render_runtime_overlay(
        base_image=base_image,
        image_tag=image_tag,
        apt_packages=sorted(set(apt_packages)),
        npm_packages=sorted(set(npm_packages)),
        root_npm_packages=root_npm_packages,
        go_modules=sorted(set(go_modules)),
        credential_env_keys=credential_env_keys,
        runtime_user=runtime_user,
    )
    dockerfile_path.write_text(dockerfile_text)
    override_path.write_text(override_text)

    from armorer import docker_runner

    build_result = docker_runner.docker_build_file(
        context=install_dir,
        tag=image_tag,
        dockerfile=dockerfile_path.relative_to(install_dir),
    )
    if build_result.returncode != 0:
        raise subprocess.CalledProcessError(
            build_result.returncode, list(build_result.args), output=build_result.stdout, stderr=build_result.stderr
        )
    _persist_runtime_image_env(install_dir, image_tag, credential_env_keys)
    up_result = docker_runner.compose_up(
        cwd=install_dir,
        detach=True,
        force_recreate=True,
    )
    if up_result.returncode != 0:
        raise subprocess.CalledProcessError(
            up_result.returncode, list(up_result.args), output=up_result.stdout, stderr=up_result.stderr
        )

    for skill in selected:
        feasibility = assess_openclaw_skill_feasibility(
            skill,
            runtime,
            env_lookup=env_lookup,
            bin_lookup=lambda name: runtime_openclaw_bin_exists(install_dir, name),
        )
        skill_state = skill_results.setdefault(skill.key, {"key": skill.key})
        skill_state["missing_env"] = list(feasibility.missing_env)
        skill_state["missing_bins"] = list(feasibility.missing_bins)
        skill_state["ready"] = feasibility.ready
        skill_state["selectable"] = feasibility.selectable
        skill_state["status"] = feasibility.status
        skill_state["reason"] = feasibility.reason
        skill_state["supported_installers"] = list(feasibility.supported_installers)
        skill_state["supported_package_managers"] = list(feasibility.supported_package_managers)
        skill_state["auto_install_supported"] = feasibility.auto_install_supported
        skill_state["runtime_support"] = dict(feasibility.runtime_support)
        skill_state["runtime"] = dict(feasibility.runtime)
        skill_state["installed"] = bool(skill_state.get("install_attempted")) and feasibility.ready
        skill_state["runtime_verify_failed"] = bool(skill_state.get("install_attempted")) and bool(feasibility.missing_bins)
        if feasibility.missing_bins and skill_state.get("install_attempted") and skill.key not in blocked:
            blocked.append(skill.key)
            warnings.append(
                f"Skill '{skill.key}' is still missing runtime binaries after installation: {', '.join(feasibility.missing_bins)}."
            )

    return {
        "installed": installed_labels,
        "warnings": warnings,
        "blocked": blocked,
        "image_tag": image_tag,
        "dockerfile": str(dockerfile_path),
        "override_file": str(override_path),
        "skills": skill_results,
        "runtime": _runtime_descriptor_payload(runtime),
    }
