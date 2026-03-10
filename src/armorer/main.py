import typer
import os
import subprocess
import yaml
import json
import hashlib
import re
import shlex
import shutil
import sys
import questionary
import datetime
import uuid
import time
from dataclasses import asdict
from pathlib import Path
from typing import List, Optional, Dict, Any, Literal
from rich.console import Console
from rich.rule import Rule
from rich.panel import Panel
from rich.table import Table
from rich.align import Align
from rich.text import Text
from rich.markdown import Markdown
from dotenv import load_dotenv

from armorer.profiles import RiskProfile, FilesystemPolicy, NetworkPolicy
from armorer.registry import AppRegistry, AppMetadata
from armorer.config import ConfigManager
from armorer.agent import BaseAgent
from armorer.knowledge.hints import load_agent_hints
from armorer.catalog import resolve_playbook
from armorer.openclaw_config import ensure_openclaw_bootstrap_config, ensure_openclaw_instance_ports
from armorer.apps.openclaw import (
    OpenClawInstanceConfig,
    approve_openclaw_pairings,
    apply_openclaw_instance_config,
    bind_openclaw_channels,
    discover_openclaw_pairing_requests,
    ensure_openclaw_skill_runtime_dependencies,
    load_openclaw_instance_config,
    runtime_openclaw_bin_exists,
    verify_openclaw_channels,
)
from armorer.apps.openclaw.skills import OpenClawSkill, check_openclaw_skill, discover_openclaw_skills
from armorer.apps.openclaw.credential_help import CREDENTIAL_HELP
from armorer.compose_runtime import build_compose_service_command
from armorer.messaging.telegram import TelegramGateway
from armorer.security.conversation_guard import ConversationGuard
from armorer.tools.app_setup import apply_openclaw_config
from armorer.tools.orchestrator import clear_chat_backlog, clear_job_records

app = typer.Typer(help="🛡️ Armorer: Secure AI Agent Orchestrator", no_args_is_help=True)
app_mgmt = typer.Typer(help="Configure and manage installed applications.")
skill_app = typer.Typer(help="Install Armorer-compatible skills for coding agents.")
app.add_typer(app_mgmt, name="app")
app.add_typer(skill_app, name="skill")
console = Console()

try:
    from InquirerPy import inquirer
    from InquirerPy.separator import Separator as InquirerSeparator
    _HAS_INQUIRERPY = True
except Exception:
    inquirer = None
    InquirerSeparator = None
    _HAS_INQUIRERPY = False

Separator = InquirerSeparator if _HAS_INQUIRERPY else questionary.Separator


def _ui_select(message: str, choices: List[Any], default: Optional[Any] = None):
    if _HAS_INQUIRERPY:
        kwargs: Dict[str, Any] = {"message": message, "choices": choices, "cycle": False}
        if default is not None:
            kwargs["default"] = default
        return inquirer.select(**kwargs).execute()
    return questionary.select(message, choices=choices, default=default).ask()


def _ui_confirm(message: str, default: bool = True) -> bool:
    if _HAS_INQUIRERPY:
        return bool(inquirer.confirm(message=message, default=default).execute())
    return bool(questionary.confirm(message, default=default).ask())


def _ui_text(message: str, default: Optional[str] = None) -> Optional[str]:
    if _HAS_INQUIRERPY:
        kwargs: Dict[str, Any] = {"message": message}
        if default is not None:
            kwargs["default"] = default
        return inquirer.text(**kwargs).execute()
    return questionary.text(message, default=default).ask()


def _ui_checkbox(message: str, choices: List[Any]):
    if _HAS_INQUIRERPY:
        return inquirer.checkbox(message=message, choices=choices).execute()
    return questionary.checkbox(message, choices=choices).ask()


def _normalize_cli_multi_option(values: Optional[List[str]]) -> Optional[List[str]]:
    if values is None:
        return None
    normalized: List[str] = []
    for raw in values:
        item = str(raw or "").strip()
        if not item:
            continue
        if item.lower() in {"none", "disabled", "skip", "off"}:
            return []
        normalized.append(item)
    deduped: List[str] = []
    seen = set()
    for item in normalized:
        if item in seen:
            continue
        seen.add(item)
        deduped.append(item)
    return deduped


def _parse_secret_options(secret_options: Optional[List[str]]) -> Dict[str, str]:
    parsed: Dict[str, str] = {}
    for raw in secret_options or []:
        item = str(raw or "").strip()
        if not item:
            continue
        if "=" not in item:
            raise typer.BadParameter(f"Secrets must use KEY=VALUE format. Invalid entry: {item}")
        key, value = item.split("=", 1)
        key = key.strip()
        if not key:
            raise typer.BadParameter(f"Secrets must use KEY=VALUE format. Invalid entry: {item}")
        parsed[key] = value
    return parsed


def _parse_pairing_code_options(pairing_options: Optional[List[str]]) -> Dict[str, str]:
    parsed: Dict[str, str] = {}
    for raw in pairing_options or []:
        item = str(raw or "").strip()
        if not item:
            continue
        if "=" not in item:
            raise typer.BadParameter(
                f"Pairing codes must use CHANNEL=CODE format. Invalid entry: {item}"
            )
        channel, code = item.split("=", 1)
        channel = channel.strip().lower()
        code = code.strip()
        if not channel or not code:
            raise typer.BadParameter(
                f"Pairing codes must use CHANNEL=CODE format. Invalid entry: {item}"
            )
        parsed[channel] = code
    return parsed


def _render_openclaw_apply_result(result: Dict[str, Any]) -> None:
    if not result.get("ok"):
        console.print(f"[red]{result.get('message') or 'OpenClaw configuration was not applied.'}[/red]")
        for error in result.get("errors", []) or []:
            console.print(f"[red]{error}[/red]")
        for item in result.get("missing_credentials", []) or []:
            key_name = item.get("key") or "unknown"
            reason = item.get("reason") or "required"
            console.print(f"[yellow]Missing credential:[/yellow] {key_name} ({reason})")
            help_meta = item.get("help") if isinstance(item.get("help"), dict) else {}
            title = str(help_meta.get("title") or "").strip()
            detail = str(help_meta.get("detail") or "").strip()
            where = str(help_meta.get("where") or "").strip()
            if title:
                console.print(f"[dim]{title}[/dim]")
            if detail:
                console.print(f"[dim]{detail}[/dim]")
            if where:
                console.print(f"[dim]Where to get it: {where}[/dim]")
        raise typer.Exit(1)

    state = (((result.get("result") or {}) if isinstance(result.get("result"), dict) else {}).get("app_config_state") or {})
    provider = state.get("primary_provider", "unknown")
    model = state.get("default_model", "unknown")
    channels = state.get("enabled_channels") or []
    channels_bound = bool(result.get("channels_bound", True))
    channel_statuses = ((result.get("channel_verification") or {}) if isinstance(result.get("channel_verification"), dict) else {}).get("statuses") or {}
    channel_summary = ", ".join(
        f"{channel}={'ok' if details.get('verified') else 'needs attention'}"
        for channel, details in channel_statuses.items()
    ) or ("deferred" if channels and not channels_bound else (", ".join(channels) if channels else "none"))
    pairing_statuses = ((result.get("pairing_approval") or {}) if isinstance(result.get("pairing_approval"), dict) else {}).get("statuses") or {}
    pairing_summary = ", ".join(
        f"{channel}={'approved' if details.get('approved') else ('deferred' if details.get('deferred') else 'needs attention')}"
        for channel, details in pairing_statuses.items()
    )

    console.print(Panel(
        f"[bold green]OpenClaw is configured inside Armorer.[/bold green]\n"
        f"Provider: [bold]{provider}[/bold]\n"
        f"Model: [bold]{model}[/bold]\n"
        f"Channels: [bold]{', '.join(channels) or 'none'}[/bold]\n"
        f"Channel verification: [bold]{channel_summary}[/bold]"
        + (f"\nChannel pairing: [bold]{pairing_summary}[/bold]" if pairing_summary else ""),
        border_style="green",
    ))
    for warning in result.get("warnings", []) or []:
        console.print(f"[yellow]{warning}[/yellow]")


def _prompt_openclaw_pairing_followup(install_dir: Path, enabled_channels: List[str]) -> Dict[str, Any]:
    statuses: Dict[str, Dict[str, Any]] = {}
    warnings: List[str] = []
    pairable_channels = [channel for channel in enabled_channels if channel in {"telegram"}]
    for channel in pairable_channels:
        detected_requests = discover_openclaw_pairing_requests(install_dir, channel)
        detected = detected_requests[-1] if detected_requests else {}
        detected_code = str(detected.get("code") or "").strip()
        detected_identity = "unknown chat"
        if detected:
            username = str(detected.get("username") or "").strip()
            request_id = str(detected.get("id") or "").strip()
            detected_identity = f"@{username}" if username else request_id or detected_identity
        if channel == "telegram":
            body = (
                "To finish Telegram DM pairing:\n"
                "1. Send any message to the Telegram bot.\n"
                "2. Copy the pairing code from the bot reply.\n"
                "3. Paste that code here so Armorer can approve it.\n\n"
                "OpenClaw expects a command like:\n"
                "[bold]openclaw pairing approve telegram <code>[/bold]"
            )
            if detected_code:
                body += (
                    "\n\nArmorer also detected a pending Telegram pairing request locally.\n"
                    f"Detected chat: [bold]{detected_identity}[/bold]\n"
                    f"Detected code: [bold]{detected_code}[/bold]\n"
                    "You can approve this code even if the bot reply never appeared."
                )
            console.print(Panel(body, border_style="#2f7d5a"))
        if not _ui_confirm(f"Do you want to approve the {channel} pairing code now?", default=True):
            statuses[channel] = {"approved": False, "deferred": True, "detail": "deferred"}
            continue
        prompt = f"Paste the {channel} pairing code"
        if detected_code:
            prompt += f" (press Enter to use detected code {detected_code})"
        code = (_ui_text(prompt, default=detected_code or "") or "").strip()
        if not code and detected_code:
            code = detected_code
        if not code:
            statuses[channel] = {"approved": False, "deferred": True, "detail": "no code entered"}
            warnings.append(f"{channel}: pairing was deferred because no code was entered.")
            continue
        approval = approve_openclaw_pairings(install_dir, {channel: code})
        statuses.update(approval.get("statuses", {}))
        warnings.extend(approval.get("warnings", []))
    return {"statuses": statuses, "warnings": warnings}

def _env_flag(name: str, default: bool = False) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _unwrap_message_text(message: object) -> str:
    text = str(message or "").strip()
    if not text:
        return ""
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            nested = parsed.get("message")
            if nested is not None:
                return _unwrap_message_text(nested)
        if isinstance(parsed, str):
            return _unwrap_message_text(parsed)
    except Exception:
        pass
    return text


def _normalize_slash_commands() -> None:
    if len(sys.argv) < 2:
        return
    if sys.argv[1] == "/chat":
        sys.argv[1] = "chat"


def _should_bypass_self_dockerize() -> bool:
    if len(sys.argv) < 2:
        return False
    return sys.argv[1] in {"chat", "/chat", "core", "skill"}


def _print_plain_process_details(details: str) -> None:
    if details:
        console.print(details, markup=False)


def _ensure_self_docker_image(project_root: Path, *, force_rebuild: bool = False) -> bool:
    rebuild_requested = force_rebuild or _env_flag("ARMORER_REBUILD_IMAGE", default=False)
    image_check = subprocess.run(
        ["docker", "image", "inspect", "armorer-cli"],
        capture_output=True,
        text=True,
    )
    if image_check.returncode == 0 and not rebuild_requested:
        return True

    message = "📦 Building Armorer sandbox image..." if image_check.returncode != 0 else "📦 Rebuilding Armorer sandbox image..."
    with console.status(f"[bold #7cf1c4]{message}"):
        build_result = subprocess.run(
            ["docker", "build", "-t", "armorer-cli", "."],
            cwd=project_root,
            capture_output=True,
            text=True,
        )
    if build_result.returncode == 0:
        return True

    console.print("[bold red]❌ Failed to build Armorer sandbox image.[/bold red]")
    details = (build_result.stderr or build_result.stdout or "").strip()
    _print_plain_process_details(details)
    return False

def _check_self_dockerize():
    """Run Armorer inside Docker by default when invoked on the host."""
    if os.path.exists('/.dockerenv'):
        return
    if _env_flag("ARMORER_NO_DOCKER", default=False):
        return
    if _should_bypass_self_dockerize():
        return
    if os.getenv("PYTEST_CURRENT_TEST") or "pytest" in sys.modules:
        return
    if shutil.which("docker") is None:
        console.print("[yellow]Docker is not available. Running Armorer on the host.[/yellow]")
        return

    # Arguments to pass through
    args = sys.argv[1:]
    project_root = Path.cwd()
    armorer_config = Path.home() / ".armorer"
    armorer_config.mkdir(exist_ok=True)
    docker_run_flags = ["run", "--rm"]
    if sys.stdin.isatty() and sys.stdout.isatty():
        docker_run_flags.insert(1, "-it")

    if not _ensure_self_docker_image(project_root):
        raise SystemExit(1)
    with console.status("[bold #7cf1c4]🛡️  Armorer is entering the sandbox..."):
        pass
    docker_api_version = _detect_docker_api_version()
    cmd = [
        "docker", *docker_run_flags,
        "--name", f"armorer-session-{os.getpid()}",
        "-v", "/var/run/docker.sock:/var/run/docker.sock",
        "-v", f"{project_root}:{project_root}",
        "-v", f"{armorer_config}:/root/.armorer",
        "-w", str(project_root),
        "-e", f"PYTHONPATH={project_root / 'src'}",
        "-e", f"HOST_PROJECT_ROOT={project_root}",
        "-e", f"HOST_ARMORER_CONFIG={armorer_config}", # Pass host path to sibling
        "-e", "BYPASS_TOOL_CONSENT=true",
        "-e", "ARMORER_NO_DOCKER=1",
        "armorer-cli"
    ] + args
    if docker_api_version:
        cmd[cmd.index("armorer-cli"):cmd.index("armorer-cli")] = ["-e", f"DOCKER_API_VERSION={docker_api_version}"]
    console.print()
    try:
        os.execvp("docker", ["docker"] + cmd[1:])
    except Exception as e:
        console.print(f"[bold red]Failed to start Dockerized Armorer:[/bold red] {e}", markup=False)
        return


def _detect_docker_api_version() -> Optional[str]:
    explicit = (os.getenv("DOCKER_API_VERSION") or "").strip()
    if explicit:
        return explicit
    try:
        ver_res = subprocess.run(
            ["docker", "version", "--format", "{{.Server.APIVersion}}"],
            capture_output=True,
            text=True,
            check=False,
        )
    except Exception:
        return None
    version = (ver_res.stdout or "").strip()
    if ver_res.returncode == 0 and version:
        return version
    return None

_normalize_slash_commands()
_check_self_dockerize()

def _print_logo():
    """Print a centered ASCII logo."""
    logo_text = """
 █▀▀█ █▀▀█ █▀▄▀█ █▀▀█ █▀▀█ █▀▀ █▀▀█
 █▄▄█ █▄▄▀ █ ▀ █ █  █ █▄▄▀ █▀▀ █▄▄▀
 ▀  ▀ ▀ ▀▀ ▀   ▀ ▀▀▀▀ ▀ ▀▀ ▀▀▀ ▀ ▀▀
    """
    # Constrain width for better look on wide terminals
    width = min(console.width, 100)
    console.print(Align.center(Text(logo_text, style="bold green3"), width=width))
    console.print(Align.center(Text("S E C U R E   A G E N T   O R C H E S T R A T O R", style="green4"), width=width))
    console.print()

def _resolve_install_path(path: str, to_host: bool = False) -> Path:
    """
    Translate paths between host and container.
    If to_host=True: Translates /app/installed/x -> /host/path/installed/x
    If to_host=False: Translates /host/path/installed/x -> /app/installed/x
    """
    p = Path(path)
    if not os.path.exists('/.dockerenv'):
        return p

    host_root = os.getenv("HOST_PROJECT_ROOT")
    
    if to_host:
        # Translate CONTAINER -> HOST
        if str(p).startswith("/app"):
            if host_root:
                rel = p.relative_to("/app")
                return Path(host_root) / rel
            # Fallback if no host_root: we can't easily guess, but try relative
            if "installed/" in str(p):
                parts = str(p).split("installed/", 1)
                return Path("installed") / parts[1]
    else:
        # Translate HOST -> CONTAINER
        if host_root and str(p).startswith(host_root):
            # When the host project root is mounted at the same absolute path
            # inside the Armorer container, keep the host path unchanged.
            if p.exists():
                return p
            rel = p.relative_to(host_root)
            return Path("/app") / rel
        
        # Fallback: if it's in an 'installed' folder, use the internal mount
        if "installed/" in str(p):
            parts = str(p).split("installed/", 1)
            return Path("/app/installed") / parts[1]
            
    return p


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


def _parse_skill_frontmatter(skill_dir: Path) -> Dict[str, Any]:
    skill_md = skill_dir / "SKILL.md"
    if not skill_md.exists():
        raise typer.BadParameter(f"No SKILL.md found in {skill_dir}")
    content = skill_md.read_text(encoding="utf-8")
    if not content.startswith("---\n"):
        raise typer.BadParameter(f"{skill_md} is missing YAML frontmatter.")
    match = re.match(r"^---\n(.*?)\n---", content, re.DOTALL)
    if not match:
        raise typer.BadParameter(f"{skill_md} has invalid YAML frontmatter.")
    try:
        frontmatter = yaml.safe_load(match.group(1)) or {}
    except yaml.YAMLError as exc:
        raise typer.BadParameter(f"{skill_md} has invalid YAML frontmatter: {exc}") from exc
    if not isinstance(frontmatter, dict):
        raise typer.BadParameter(f"{skill_md} frontmatter must be a mapping.")
    name = str(frontmatter.get("name", "") or "").strip()
    description = str(frontmatter.get("description", "") or "").strip()
    if not name:
        raise typer.BadParameter(f"{skill_md} must define a non-empty 'name'.")
    if not description:
        raise typer.BadParameter(f"{skill_md} must define a non-empty 'description'.")
    return frontmatter


def _resolve_skill_source(source: Optional[str], expected_skill_name: Optional[str] = None) -> Path:
    if source:
        raw = Path(source).expanduser()
        skill_dir = raw.parent if raw.is_file() and raw.name == "SKILL.md" else raw
    else:
        packaged = _repo_root() / "skills" / (expected_skill_name or "armorer")
        if packaged.exists():
            skill_dir = packaged
        else:
            skill_dir = _repo_root()
    skill_dir = skill_dir.resolve()
    frontmatter = _parse_skill_frontmatter(skill_dir)
    actual_name = str(frontmatter.get("name", "") or "").strip()
    if expected_skill_name and actual_name != expected_skill_name:
        raise typer.BadParameter(
            f"Skill source {skill_dir} declares name '{actual_name}', expected '{expected_skill_name}'."
        )
    return skill_dir


def _skill_target_root(target: str, scope: str) -> Path:
    if scope == "project":
        base = Path.cwd()
    else:
        base = Path.home()
    if target == "codex":
        return base / ".codex" / "skills"
    if target == "claude":
        return base / ".claude" / "skills"
    raise typer.BadParameter(f"Unsupported skill target: {target}")


def _install_skill_dir(
    *,
    skill_dir: Path,
    target: str,
    scope: str,
    force: bool,
) -> Path:
    frontmatter = _parse_skill_frontmatter(skill_dir)
    skill_name = str(frontmatter["name"]).strip()
    dest_root = _skill_target_root(target, scope)
    dest_dir = dest_root / skill_name
    dest_root.mkdir(parents=True, exist_ok=True)
    if dest_dir.exists():
        if not force:
            raise typer.BadParameter(
                f"Skill destination already exists: {dest_dir}. Use --force to replace it."
            )
        shutil.rmtree(dest_dir)
    shutil.copytree(skill_dir, dest_dir)
    return dest_dir


def _check_notifications():
    """Check for and display unread security notifications."""
    events_file = Path.home() / ".armorer" / "events.json"
    if not events_file.exists(): return
    try:
        with open(events_file, "r") as f: events = json.load(f)
        unread = [e for e in events if e.get("unread")]
        if not unread: return
        console.print()
        for event in unread:
            color = "red" if event["type"] == "ALERT" else "yellow"
            dt = datetime.datetime.fromtimestamp(event["timestamp"]).strftime('%H:%M:%S')
            console.print(Panel(f"[bold {color}]{event['type']}[/bold {color}] - {event['agent']}\n{event['description']}", title=f"Security Event @ {dt}", border_style=color, expand=False))
            event["unread"] = False
        with open(events_file, "w") as f: json.dump(events, f, indent=4)
        console.print()
    except: pass


def _split_csv_values(raw: Optional[str]) -> List[str]:
    return [item.strip() for item in str(raw or "").split(",") if item and item.strip()]


def _join_csv_values(values: List[str]) -> str:
    deduped: List[str] = []
    seen = set()
    for raw in values:
        item = str(raw or "").strip()
        if not item or item in seen:
            continue
        seen.add(item)
        deduped.append(item)
    return ",".join(deduped)


_LEGACY_PROACTIVE_ENV_KEYS = [
    "ARMORER_PROACTIVE_SECURITY_ENABLED",
    "ARMORER_PROACTIVE_SECURITY_PROMPTED",
    "TELEGRAM_ALERT_CHAT_ID",
    "ARMORER_TELEGRAM_ADMIN_CHAT_IDS",
    "ARMORER_TELEGRAM_ADMIN_USER_IDS",
    "ARMORER_TELEGRAM_ALLOW_UNCONFIGURED_ADMINS",
]


def _user_guard(config_manager: Optional[ConfigManager] = None) -> ConversationGuard:
    guard = ConversationGuard(config_dir=Path.home() / ".armorer")
    settings = guard.get_guard_settings()
    cfg = config_manager or ConfigManager()
    migrated = False

    def _legacy(key: str) -> str:
        value = cfg.get_key(key)
        return str(value or "").strip()

    if not settings.get("telegram_alert_chat_id"):
        legacy_alert_chat = _legacy("TELEGRAM_ALERT_CHAT_ID")
        if legacy_alert_chat:
            settings["telegram_alert_chat_id"] = legacy_alert_chat
            migrated = True

    if not settings.get("telegram_admin_chat_ids"):
        legacy_admin_chats = _split_csv_values(_legacy("ARMORER_TELEGRAM_ADMIN_CHAT_IDS"))
        if legacy_admin_chats:
            settings["telegram_admin_chat_ids"] = legacy_admin_chats
            migrated = True

    if not settings.get("telegram_admin_user_ids"):
        legacy_admin_users = _split_csv_values(_legacy("ARMORER_TELEGRAM_ADMIN_USER_IDS"))
        if legacy_admin_users:
            settings["telegram_admin_user_ids"] = legacy_admin_users
            migrated = True

    legacy_allow_unconfigured = _legacy("ARMORER_TELEGRAM_ALLOW_UNCONFIGURED_ADMINS")
    if legacy_allow_unconfigured and not settings.get("telegram_allow_unconfigured_admins", False):
        settings["telegram_allow_unconfigured_admins"] = legacy_allow_unconfigured.lower() in {"1", "true", "yes", "on"}
        migrated = True

    legacy_prompted = _legacy("ARMORER_PROACTIVE_SECURITY_PROMPTED")
    if legacy_prompted and not settings.get("proactive_security_prompted", False):
        settings["proactive_security_prompted"] = legacy_prompted.lower() in {"1", "true", "yes", "on"}
        migrated = True

    legacy_enabled = _legacy("ARMORER_PROACTIVE_SECURITY_ENABLED")
    if legacy_enabled and not settings.get("proactive_security_enabled", False):
        settings["proactive_security_enabled"] = legacy_enabled.lower() in {"1", "true", "yes", "on"}
        migrated = True

    if migrated:
        guard.save_guard_settings(settings)
        env = cfg.load_env()
        changed = False
        for key in _LEGACY_PROACTIVE_ENV_KEYS:
            if key in env:
                env.pop(key, None)
                changed = True
        if changed:
            cfg._write_env(env)
    return guard


def _proactive_settings(config_manager: Optional[ConfigManager] = None) -> dict[str, Any]:
    return _guard_proactive_settings(_user_guard(config_manager))


def _guard_proactive_settings(guard: Any) -> dict[str, Any]:
    getter = getattr(guard, "get_proactive_security_settings", None)
    if callable(getter):
        try:
            data = getter()
            if isinstance(data, dict):
                return data
        except Exception:
            pass

    fallback: dict[str, Any] = {}
    if hasattr(guard, "get_guard_settings"):
        try:
            raw = guard.get_guard_settings()
            if isinstance(raw, dict):
                fallback = raw
        except Exception:
            fallback = {}

    return {
        "proactive_security_enabled": bool(fallback.get("proactive_security_enabled", False)),
        "proactive_security_prompted": bool(fallback.get("proactive_security_prompted", False)),
        "telegram_alert_chat_id": str(fallback.get("telegram_alert_chat_id", "") or "").strip(),
        "telegram_admin_chat_ids": list(fallback.get("telegram_admin_chat_ids", []) or []),
        "telegram_admin_user_ids": list(fallback.get("telegram_admin_user_ids", []) or []),
        "telegram_allow_unconfigured_admins": bool(fallback.get("telegram_allow_unconfigured_admins", False)),
    }


def _guard_save_proactive_settings(guard: Any, updates: dict[str, Any]) -> dict[str, Any]:
    saver = getattr(guard, "save_proactive_security_settings", None)
    if callable(saver):
        return saver(updates)

    settings = {}
    if hasattr(guard, "get_guard_settings"):
        try:
            current = guard.get_guard_settings()
            if isinstance(current, dict):
                settings = current
        except Exception:
            settings = {}

    if "proactive_security_enabled" in updates:
        settings["proactive_security_enabled"] = bool(updates.get("proactive_security_enabled", False))
    if "proactive_security_prompted" in updates:
        settings["proactive_security_prompted"] = bool(updates.get("proactive_security_prompted", False))
    if "telegram_alert_chat_id" in updates:
        settings["telegram_alert_chat_id"] = str(updates.get("telegram_alert_chat_id", "") or "").strip()
    if "telegram_admin_chat_ids" in updates:
        raw = updates.get("telegram_admin_chat_ids", [])
        if isinstance(raw, str):
            raw = [item.strip() for item in raw.split(",") if item.strip()]
        settings["telegram_admin_chat_ids"] = [str(item).strip() for item in raw if str(item).strip()]
    if "telegram_admin_user_ids" in updates:
        raw = updates.get("telegram_admin_user_ids", [])
        if isinstance(raw, str):
            raw = [item.strip() for item in raw.split(",") if item.strip()]
        settings["telegram_admin_user_ids"] = [str(item).strip() for item in raw if str(item).strip()]
    if "telegram_allow_unconfigured_admins" in updates:
        settings["telegram_allow_unconfigured_admins"] = bool(updates.get("telegram_allow_unconfigured_admins", False))

    if hasattr(guard, "save_guard_settings"):
        try:
            guard.save_guard_settings(settings)
        except Exception:
            pass
    return _guard_proactive_settings(guard)


def _telegram_recent_targets_file() -> Path:
    return Path.home() / ".armorer" / "telegram_recent_targets.json"


def _load_recent_telegram_targets_cache(min_updated_at: Optional[float] = None) -> List[Dict[str, str]]:
    path = _telegram_recent_targets_file()
    if not path.exists():
        return []
    try:
        raw = json.loads(path.read_text())
    except Exception:
        return []
    if not isinstance(raw, list):
        return []
    targets: List[Dict[str, str]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        chat_id = str(item.get("chat_id") or "").strip()
        if not chat_id:
            continue
        if not re.fullmatch(r"-?\d+", chat_id):
            continue
        updated_at = float(item.get("updated_at", 0.0) or 0.0)
        if min_updated_at is not None and updated_at < float(min_updated_at):
            continue
        user_id = str(item.get("user_id") or "").strip()
        if user_id and not re.fullmatch(r"\d+", user_id):
            user_id = ""
        title = str(item.get("title") or "").strip()
        if "MagicMock" in title:
            title = ""
        targets.append(
            {
                "chat_id": chat_id,
                "chat_type": str(item.get("chat_type") or "unknown").strip(),
                "title": title or "private chat",
                "user_id": user_id,
            }
        )
    return targets


def _wait_for_telegram_targets_from_live_bridge(
    started_at: float,
    timeout_seconds: float = 15.0,
) -> tuple[List[Dict[str, str]], bool]:
    deadline = time.time() + timeout_seconds
    with console.status("[bold green3]Waiting for a new Telegram message..."):
        while time.time() < deadline:
            fresh_targets = _load_recent_telegram_targets_cache(min_updated_at=started_at)
            if fresh_targets:
                return fresh_targets, True
            time.sleep(1.0)
    cached_targets = _load_recent_telegram_targets_cache()
    return cached_targets, False


def _discover_recent_telegram_targets(gateway: TelegramGateway) -> List[Dict[str, str]]:
    updates = gateway.get_updates(timeout=1, allowed_updates=["message", "edited_message", "callback_query"])
    targets: Dict[str, Dict[str, str]] = {}
    for update in updates:
        event = gateway.normalize_event(update)
        if not event:
            continue
        payload = event.raw.get("message") or event.raw.get("edited_message") or {}
        if not isinstance(payload, dict):
            payload = {}
        chat = payload.get("chat") if isinstance(payload.get("chat"), dict) else {}
        sender = payload.get("from") if isinstance(payload.get("from"), dict) else {}
        chat_id = str(chat.get("id") or event.channel_id or "").strip()
        if not chat_id:
            continue
        chat_type = str(chat.get("type") or "unknown").strip()
        title = (
            str(chat.get("title") or "").strip()
            or (f"@{chat.get('username')}" if chat.get("username") else "")
            or (f"@{sender.get('username')}" if sender.get("username") else "")
            or "private chat"
        )
        user_id = str(sender.get("id") or event.user_id or "").strip()
        targets[chat_id] = {
            "chat_id": chat_id,
            "chat_type": chat_type,
            "title": title,
            "user_id": user_id,
        }
    return list(targets.values())


def _print_telegram_bot_setup_steps() -> None:
    console.print(
        Panel(
            "[bold]Create a Telegram bot with BotFather[/bold]\n"
            "1. Open Telegram and search for [bold]@BotFather[/bold].\n"
            "2. Start the chat and send [bold]/newbot[/bold].\n"
            "3. Choose a display name for the bot.\n"
            "4. Choose a username that ends in [bold]bot[/bold], for example [bold]armorer_guard_bot[/bold].\n"
            "5. Copy the HTTP API token BotFather returns.\n"
            "6. Open the new bot chat and send [bold]/start[/bold] so Armorer can discover your chat.\n"
            "7. Return here and paste the token.",
            title="Telegram Bot Setup",
            border_style="#2f7d5a",
            expand=False,
        )
    )


def _print_telegram_chat_id_fallback_steps() -> None:
    console.print(
        Panel(
            "Armorer could not detect a recent chat automatically.\n\n"
            "Fallback options to get your Telegram chat ID:\n"
            "1. Message your Armorer bot from the exact chat you want to use.\n"
            "2. In Telegram, open [bold]@userinfobot[/bold] or [bold]@RawDataBot[/bold].\n"
            "3. Forward a message from that same chat to the bot, or follow its instructions.\n"
            "4. Copy the reported [bold]chat_id[/bold].\n\n"
            "For a single-user private setup, the recommended choice is to use that same chat ID for proactive security alerts.",
            title="Telegram Chat ID Fallback",
            border_style="#2f7d5a",
            expand=False,
        )
    )


def _telegram_target_label(target: Dict[str, str]) -> str:
    parts = [target.get("chat_id", "").strip(), target.get("chat_type", "").strip(), target.get("title", "").strip()]
    user_id = target.get("user_id", "").strip()
    if user_id:
        parts.append(f"user {user_id}")
    return " · ".join(part for part in parts if part)


def _print_private_telegram_id_note(
    discovered_targets: List[Dict[str, str]],
    selected_admin_chat_ids: List[str],
    selected_admin_user_ids: List[str],
) -> None:
    selected_chats = {str(chat_id or "").strip() for chat_id in selected_admin_chat_ids if str(chat_id or "").strip()}
    selected_users = {str(user_id or "").strip() for user_id in selected_admin_user_ids if str(user_id or "").strip()}
    for target in discovered_targets:
        chat_id = str(target.get("chat_id") or "").strip()
        user_id = str(target.get("user_id") or "").strip()
        chat_type = str(target.get("chat_type") or "").strip().lower()
        if not chat_id or chat_id not in selected_chats:
            continue
        if chat_type != "private" or not user_id or user_id != chat_id or user_id not in selected_users:
            continue
        console.print(
            "[dim]Note: for some Telegram private bot chats, the detected user ID matches the chat ID. "
            "That is expected for this DM and Armorer is using the detected user ID, not copying the chat ID by mistake.[/dim]"
        )
        return


def _recommended_admin_chat_ids(
    alert_chat: str,
    current_admin_chat_ids: List[str],
    discovered_targets: List[Dict[str, str]],
) -> List[str]:
    discovered_chat_ids = {
        str(target.get("chat_id") or "").strip()
        for target in discovered_targets
        if str(target.get("chat_id") or "").strip()
    }
    defaults: List[str] = []
    if alert_chat:
        defaults.append(alert_chat)
    for chat_id in current_admin_chat_ids:
        normalized = str(chat_id or "").strip()
        if not normalized or normalized in defaults:
            continue
        if discovered_chat_ids and normalized not in discovered_chat_ids:
            continue
        defaults.append(normalized)
    return defaults


def _recommended_admin_user_ids(
    current_admin_user_ids: List[str],
    discovered_targets: List[Dict[str, str]],
    selected_admin_chat_ids: List[str],
) -> List[str]:
    selected_chats = {str(chat_id or "").strip() for chat_id in selected_admin_chat_ids if str(chat_id or "").strip()}
    discovered_user_ids: List[str] = []
    for target in discovered_targets:
        chat_id = str(target.get("chat_id") or "").strip()
        user_id = str(target.get("user_id") or "").strip()
        if not user_id:
            continue
        if selected_chats and chat_id not in selected_chats:
            continue
        if user_id not in discovered_user_ids:
            discovered_user_ids.append(user_id)
    defaults: List[str] = []
    for user_id in current_admin_user_ids:
        normalized = str(user_id or "").strip()
        if not normalized or normalized in defaults:
            continue
        if discovered_user_ids and normalized not in discovered_user_ids:
            continue
        defaults.append(normalized)
    if not defaults:
        defaults = discovered_user_ids[:1]
    return defaults


def _has_advanced_telegram_admin_settings(
    current_admin_chat_ids: List[str],
    current_admin_user_ids: List[str],
    recommended_admin_chat_ids: List[str],
) -> bool:
    normalized_current_chats = [str(chat_id or "").strip() for chat_id in current_admin_chat_ids if str(chat_id or "").strip()]
    normalized_recommended = [str(chat_id or "").strip() for chat_id in recommended_admin_chat_ids if str(chat_id or "").strip()]
    return bool(current_admin_user_ids) or normalized_current_chats != normalized_recommended


def _configure_armorer_telegram(config_manager: ConfigManager) -> None:
    guard = _user_guard(config_manager)
    proactive = _guard_proactive_settings(guard)
    current_token = config_manager.get_armorer_telegram_bot_token()
    current_alert_chat = str(proactive.get("telegram_alert_chat_id") or "").strip()
    current_admin_chat_ids = list(proactive.get("telegram_admin_chat_ids", []) or [])
    current_admin_user_ids = list(proactive.get("telegram_admin_user_ids", []) or [])

    console.print(
        Panel(
            "[bold]Telegram is recommended for proactive security.[/bold]\n"
            "Use it as an out-of-band channel for security alerts, guarded remote actions, and operator approvals.",
            border_style="#2f7d5a",
            expand=False,
        )
    )

    token_to_use = current_token
    if current_token:
        if not _ui_confirm("Reuse the existing ARMORER_TELEGRAM_BOT_TOKEN?", default=True):
            token_to_use = None
    if not token_to_use:
        _print_telegram_bot_setup_steps()
        token_to_use = _ui_text("Enter ARMORER_TELEGRAM_BOT_TOKEN:")
        token_to_use = str(token_to_use or "").strip()
        if not token_to_use:
            console.print("[yellow]Telegram setup skipped: no bot token provided.[/yellow]")
            return
        config_manager.save_to_vault(
            ConfigManager.ARMORER_TELEGRAM_BOT_TOKEN_KEY,
            token_to_use,
            description="Armorer Telegram Bot Token",
            aliases=[ConfigManager.LEGACY_TELEGRAM_BOT_TOKEN_KEY],
        )

    gateway = TelegramGateway(bot_token=token_to_use)
    try:
        me = gateway.get_me()
    except Exception as exc:
        console.print(f"[red]✗ Telegram bot validation failed:[/red] {exc}")
        return

    bot_name = str(me.get("username") or me.get("first_name") or "unknown").strip()
    console.print(f"[green]✓ Telegram bot is reachable:[/green] [bold]{bot_name}[/bold]")

    discovered_targets: List[Dict[str, str]] = []
    core_running = _inspect_named_container("armorer-core")["running"]
    if core_running:
        discovery_started_at = time.time()
        console.print(
            Panel(
                "Armorer Core is already polling Telegram.\n"
                "1. Open your bot chat in Telegram.\n"
                "2. Send a message such as [bold]/start[/bold] or [bold]hello[/bold].\n"
                "3. Armorer will now wait for a [bold]new[/bold] message and read the recent-chat cache from the live bridge instead of calling Telegram directly.\n"
                "This avoids poller conflicts while Core is running.",
                border_style="#2f7d5a",
                expand=False,
            )
        )
        discovered_targets, saw_fresh_message = _wait_for_telegram_targets_from_live_bridge(
            started_at=discovery_started_at
        )
        if not discovered_targets:
            console.print(
                "[yellow]⚠ No new Telegram chats were seen after setup started. "
                "No recent chat was available in the live bridge cache either. "
                "Send a message to the bot, wait a moment, then rerun Telegram setup or enter the chat ID manually.[/yellow]"
            )
        elif not saw_fresh_message:
            console.print(
                "[yellow]⚠ No new Telegram chats were seen after setup started. "
                "Using the most recent chat cached by the live bridge instead.[/yellow]"
            )
    else:
        console.print(
            Panel(
                "Next step:\n"
                "1. Open your bot chat in Telegram.\n"
                "2. Send a message such as [bold]/start[/bold] or [bold]hello[/bold].\n"
                "3. Armorer will inspect recent Telegram updates directly because Core is not polling right now.",
                border_style="#2f7d5a",
                expand=False,
            )
        )
        try:
            discovered_targets = _discover_recent_telegram_targets(gateway)
        except Exception as exc:
            console.print(f"[yellow]⚠ Could not fetch recent Telegram chats:[/yellow] {exc}")
            discovered_targets = []

    alert_chat = current_alert_chat
    if discovered_targets:
        labels = {_telegram_target_label(target): target for target in discovered_targets}
        choices: List[Any] = list(labels.keys())
        if current_alert_chat:
            choices.append(f"Keep current alert chat ({current_alert_chat})")
        choices.append("Enter chat ID manually")
        selected = _ui_select("Choose the Telegram chat for proactive security alerts:", choices=choices)
        if selected in labels:
            alert_chat = labels[selected]["chat_id"]
        elif selected == "Enter chat ID manually":
            alert_chat = str(_ui_text("Enter Telegram chat ID for alerts:", default=current_alert_chat or None) or "").strip()
    else:
        _print_telegram_chat_id_fallback_steps()
        if current_alert_chat and _ui_confirm(f"Keep current Telegram alert chat ({current_alert_chat})?", default=True):
            alert_chat = current_alert_chat
        else:
            alert_chat = str(_ui_text("Enter Telegram chat ID for alerts (optional):", default=current_alert_chat or None) or "").strip()

    default_admin_chat_ids = _recommended_admin_chat_ids(
        alert_chat=alert_chat,
        current_admin_chat_ids=current_admin_chat_ids,
        discovered_targets=discovered_targets,
    )
    default_admin_user_ids = _recommended_admin_user_ids(
        current_admin_user_ids=current_admin_user_ids,
        discovered_targets=discovered_targets,
        selected_admin_chat_ids=default_admin_chat_ids,
    )
    advanced_admin_config = _ui_confirm(
        "Configure advanced Telegram access controls? "
        "(Most users should keep the recommended default: use the same private chat for alerts and admin access.)",
        default=_has_advanced_telegram_admin_settings(
            current_admin_chat_ids=current_admin_chat_ids,
            current_admin_user_ids=current_admin_user_ids,
            recommended_admin_chat_ids=default_admin_chat_ids,
        ),
    )

    admin_chat_ids = default_admin_chat_ids[:]
    admin_user_ids: List[str] = default_admin_user_ids[:]
    _print_private_telegram_id_note(
        discovered_targets=discovered_targets,
        selected_admin_chat_ids=admin_chat_ids,
        selected_admin_user_ids=admin_user_ids,
    )
    if advanced_admin_config:
        admin_chats_input = _ui_text(
            "Advanced: admin chat IDs for controlling Armorer and approving guarded actions:",
            default=_join_csv_values(default_admin_chat_ids) or None,
        )
        admin_chat_ids = _split_csv_values(admin_chats_input)
        if not admin_chat_ids and default_admin_chat_ids:
            admin_chat_ids = default_admin_chat_ids

        default_admin_user_ids = _recommended_admin_user_ids(
            current_admin_user_ids=current_admin_user_ids,
            discovered_targets=discovered_targets,
            selected_admin_chat_ids=admin_chat_ids,
        )
        admin_users_input = _ui_text(
            "Advanced: admin user IDs (optional, for stricter per-user control):",
            default=_join_csv_values(default_admin_user_ids) or None,
        )
        admin_user_ids = _split_csv_values(admin_users_input)

    _guard_save_proactive_settings(
        guard,
        {
            "telegram_alert_chat_id": alert_chat,
            "telegram_admin_chat_ids": admin_chat_ids,
            "telegram_admin_user_ids": admin_user_ids,
            "telegram_allow_unconfigured_admins": False,
        }
    )

    if alert_chat:
        try:
            gateway.send_message(
                alert_chat,
                "Armorer proactive security channel configured successfully.\n"
                "You can use this chat for alerts and guarded operator actions.",
            )
            console.print("[green]✓ Sent a Telegram test message.[/green]")
        except Exception as exc:
            console.print(f"[yellow]⚠ Telegram test message failed:[/yellow] {exc}")

    console.print("[green]✓ Telegram proactive security settings saved.[/green]")
    console.print(
        Panel(
            "Next steps:\n"
            "1. Run [bold]uv run armorer core restart[/bold] if Armorer Core is already running.\n"
            "2. Send a message to the bot from the configured admin chat.\n"
            "3. Armorer should reply in Telegram and require confirmations for high-risk actions.",
            title="Telegram Activation",
            border_style="#2f7d5a",
            expand=False,
        )
    )


def _telegram_proactive_security_ready(config_manager: ConfigManager) -> bool:
    proactive = _proactive_settings(config_manager)
    return bool(config_manager.get_armorer_telegram_bot_token()) and bool(
        proactive.get("telegram_alert_chat_id") or proactive.get("telegram_admin_chat_ids")
    )


def _proactive_security_subject(trigger: str, target_agent: Optional[str] = None) -> str:
    subject = str(target_agent or "").strip()
    if subject:
        return subject
    try:
        parts = shlex.split(trigger or "")
    except Exception:
        parts = str(trigger or "").split()
    if len(parts) >= 2:
        return str(parts[1]).strip() or "this agent"
    return "this agent"


def _maybe_onboard_proactive_security(
    config_manager: ConfigManager,
    trigger: str,
    target_agent: Optional[str] = None,
) -> None:
    if not sys.stdin.isatty():
        return

    subject = _proactive_security_subject(trigger, target_agent)
    guard = _user_guard(config_manager)
    proactive = _guard_proactive_settings(guard)
    prompted = bool(proactive.get("proactive_security_prompted", False))
    enabled = bool(proactive.get("proactive_security_enabled", False))
    telegram_ready = _telegram_proactive_security_ready(config_manager)

    if prompted and (not enabled or telegram_ready):
        return

    if prompted and enabled and not telegram_ready:
        console.print(
            Panel(
                f"[bold]Proactive security for {subject} is enabled, but Telegram is not configured.[/bold]\n"
                "Telegram is required to receive alerts and approval requests for risky actions.",
                title="Action Required",
                border_style="#2f7d5a",
                expand=False,
            )
        )
        _configure_armorer_telegram(config_manager)
        if not _telegram_proactive_security_ready(config_manager):
            console.print("[yellow]Proactive security remains incomplete until Telegram setup is finished.[/yellow]")
        return

    console.print(
        Panel(
            f"[bold]Armorer can protect {subject} with proactive security.[/bold]\n"
            "It watches monitor targets plus session/runtime activity, then sends Telegram alerts and guarded approval requests.\n"
            f"You are starting through: [bold]{trigger}[/bold]",
            title="Proactive Security",
            border_style="#2f7d5a",
            expand=False,
        )
    )

    if not _ui_confirm(
        f"Enable proactive security for {subject} now? (Telegram alerts + approval requests)",
        default=True,
    ):
        _guard_save_proactive_settings(
            guard,
            {
                "proactive_security_prompted": True,
                "proactive_security_enabled": False,
            }
        )
        console.print("[dim]Skipped for now. You can enable it later with [bold]armorer config[/bold].[/dim]")
        return

    if not telegram_ready:
        console.print(
            Panel(
                "Telegram setup is required before proactive alerts can work.\n"
                "Armorer will configure the bot and admin chat now.",
                title="Telegram Required",
                border_style="#2f7d5a",
                expand=False,
            )
        )
        _configure_armorer_telegram(config_manager)
        telegram_ready = _telegram_proactive_security_ready(config_manager)
        if not telegram_ready:
            _guard_save_proactive_settings(
                guard,
                {
                    "proactive_security_prompted": True,
                    "proactive_security_enabled": False,
                }
            )
            console.print("[yellow]Proactive security was not enabled because Telegram setup was not completed.[/yellow]")
            return

    _guard_save_proactive_settings(
        guard,
        {
            "proactive_security_prompted": True,
            "proactive_security_enabled": True,
        }
    )
    console.print(f"[green]✓ Proactive security enabled for {subject}.[/green]")

def _ensure_armorer_core():
    """Ensure the Armorer Core background service is running and healthy."""
    # If we are already in Docker, we don't manage the core (to avoid suicide)
    if os.path.exists('/.dockerenv'):
        return

    core_name = "armorer-core"

    # In DEV mode, we always recreate to ensure code changes are picked up
    is_dev = os.getenv("ARMORER_DEV") == "1"

    # 1. Check if running and healthy
    container_state = _inspect_named_container(core_name)
    if not is_dev and container_state["running"]:
        return

    # 2. Recreate or Start
    if container_state["exists"]:
        remove_result = subprocess.run(
            ["docker", "rm", "-f", core_name],
            capture_output=True,
            text=True,
        )
        if remove_result.returncode != 0:
            console.print("[bold red]❌ Failed to remove stale Core container:[/bold red]")
            _print_plain_process_details((remove_result.stderr or remove_result.stdout or "Unknown error").strip())
            raise SystemExit(1)

    # 3. Launch/Recreate NEW Core
    project_root = Path.cwd()
    host_root = os.getenv("HOST_PROJECT_ROOT", str(project_root))
    
    # Resolve config path on HOST (for volume mounting)
    # If passed from self-dockerize, use that. Otherwise use local home.
    host_config = os.getenv("HOST_ARMORER_CONFIG", str(Path.home() / ".armorer"))
    host_installed = str(Path(host_root) / "installed")
    host_source_dir = Path(host_root) / "src"
        
    if not _ensure_self_docker_image(project_root, force_rebuild=is_dev):
        raise SystemExit(1)
    
    # Fetch keys using ConfigManager (checks env, .env, and Keychain)
    config_manager = ConfigManager()
    proactive = _proactive_settings(config_manager)
    docker_api_version = _detect_docker_api_version()
    
    with console.status("[bold #7cf1c4]Starting Armorer Core Service..."):
        cmd = [
            "docker", "run", "-d", "--name", core_name,
            "-v", "/var/run/docker.sock:/var/run/docker.sock",
            "-v", f"{host_installed}:/app/installed:rw",
            "-v", f"{host_config}:/root/.armorer:rw",
            "-e", f"HOST_PROJECT_ROOT={host_root}",
            "-e", f"MODEL_PROVIDER={config_manager.get_key('MODEL_PROVIDER') or 'openai'}",
            "-e", f"Armorer_MODEL={config_manager.get_key('Armorer_MODEL') or ''}",
            "-e", f"OPENAI_API_KEY={config_manager.get_key('OPENAI_API_KEY') or ''}",
            "-e", f"OPENROUTER_API_KEY={config_manager.get_key('OPENROUTER_API_KEY') or ''}",
            "-e", f"ANTHROPIC_API_KEY={config_manager.get_key('ANTHROPIC_API_KEY') or ''}",
            "-e", f"GEMINI_API_KEY={config_manager.get_key('GEMINI_API_KEY') or ''}",
            "-e", f"ARMORER_TELEGRAM_BOT_TOKEN={config_manager.get_armorer_telegram_bot_token() or ''}",
            "-e", f"TELEGRAM_ALERT_CHAT_ID={proactive.get('telegram_alert_chat_id') or ''}",
            "-e", f"ARMORER_TELEGRAM_ADMIN_CHAT_IDS={_join_csv_values(proactive.get('telegram_admin_chat_ids', []) or [])}",
            "-e", f"ARMORER_TELEGRAM_ADMIN_USER_IDS={_join_csv_values(proactive.get('telegram_admin_user_ids', []) or [])}",
            "-e", f"ARMORER_TELEGRAM_ALLOW_UNCONFIGURED_ADMINS={'true' if proactive.get('telegram_allow_unconfigured_admins') else 'false'}",
            "-e", f"ARMORER_CONFIRM_TTL_S={config_manager.get_key('ARMORER_CONFIRM_TTL_S') or ''}",
            "-e", "HF_HOME=/root/.armorer/huggingface",
            "-e", "TORCH_HOME=/root/.armorer/torch",
            "-e", "BYPASS_TOOL_CONSENT=true",
        ]

        if (host_source_dir / "armorer" / "core.py").exists():
            cmd.extend(["-v", f"{host_source_dir}:/app/src:ro"])

        if docker_api_version:
            cmd.extend(["-e", f"DOCKER_API_VERSION={docker_api_version}"])

        
        # Pass OLLAMA_BASE_URL if it exists
        ollama_url = config_manager.get_key("OLLAMA_BASE_URL")
        if ollama_url:
            # Translate localhost to host.docker.internal for Docker-to-Host communication
            import platform
            if "localhost" in ollama_url.lower() or "127.0.0.1" in ollama_url.lower():
                if platform.system() in ["Darwin", "Windows"]:
                    ollama_url = ollama_url.replace("localhost", "host.docker.internal").replace("127.0.0.1", "host.docker.internal")
            cmd.extend(["-e", f"OLLAMA_BASE_URL={ollama_url}"])

        # Entrypoint and Image
        cmd += [
            "-e", "PYTHONPATH=/app/src",
            "--entrypoint", "python",
            "armorer-cli", "src/armorer/core.py"
        ]



        run_result = subprocess.run(cmd, capture_output=True)
        if run_result.returncode != 0:
            console.print("[bold red]❌ Failed to start Core container:[/bold red]")
            _print_plain_process_details((run_result.stderr.decode() if run_result.stderr else "Unknown error").strip())
            raise SystemExit(1)
        console.print("[dim]🛡️  Armorer Core Service is active.[/dim]")


def _inspect_named_container(container_name: str) -> dict[str, str | bool]:
    result = subprocess.run(
        [
            "docker",
            "ps",
            "-a",
            "--filter",
            f"name=^/{container_name}$",
            "--format",
            "{{.Names}}\t{{.Status}}",
        ],
        capture_output=True,
        text=True,
    )
    output = (result.stdout or "").strip()
    if not output:
        return {"exists": False, "running": False, "status": ""}
    for line in output.splitlines():
        parts = line.split("\t", 1)
        if not parts:
            continue
        name = parts[0].strip()
        status = parts[1].strip() if len(parts) > 1 else ""
        if name == container_name:
            return {"exists": True, "running": status.startswith("Up"), "status": status}
    return {"exists": False, "running": False, "status": ""}


def _chat_command_impl():
    """Start an interactive session with the Armorer Core."""
    load_dotenv(override=True)
    _ensure_armorer_core()
    _check_notifications()

    # Preferred UI: Textual chat client
    if sys.stdin.isatty():
        try:
            from armorer.ui.chat_textual import ArmorerChatApp
            ArmorerChatApp().run()
            return
        except Exception as e:
            console.print(f"[dim]Textual chat unavailable, falling back to classic chat: {e}[/dim]")

    _print_logo()
    
    # Calculate a safe center width
    terminal_width = console.width or 80
    ui_width = min(terminal_width, 100)
    
    console.print(Align.center(Rule("Armorer Secure Session", style="#2f7d5a", characters="─"), width=ui_width))
    console.print()
    
    welcome_text = Text("Welcome. I am the Armorer Core.\nYou are connected via the CLI Interface.\n\n", justify="center")
    welcome_text.append("Type 'exit' to end session.", style="dim")
    
    console.print(Align.center(
        Panel(
            welcome_text,
            border_style="#2f7d5a", 
            title="🛡️ Armorer v0.1", 
            width=min(ui_width, 80),
            padding=(1, 2)
        ),
        width=ui_width
    ))
    console.print()
    
    config_dir = Path.home() / ".armorer"
    inbox = config_dir / "inbox"
    outbox = config_dir / "outbox"
    inbox.mkdir(exist_ok=True)
    outbox.mkdir(exist_ok=True)
    chat_session_id = f"cli-{uuid.uuid4()}"

    while True:
        try:
            console.print(Rule(style="dim black"), width=ui_width)
            user_input = questionary.text("👤 You:").ask()
            if user_input is None or user_input.lower() in ["exit", "quit", "bye"]: break
            if not user_input.strip(): continue
                
            task_id = str(uuid.uuid4())
            task = {"id": task_id, "session_id": chat_session_id, "prompt": user_input, "source": "cli", "timestamp": time.time()}
            
            with open(inbox / f"{task_id}.json", "w") as f:
                json.dump(task, f)
            
            with console.status("[bold #7cf1c4]🛡️  Armorer is thinking...") as status:
                # Poll for result and status updates
                result_path = outbox / f"{task_id}.json"
                status_path = config_dir / "status" / f"{task_id}.json"
                inbox_path = inbox / f"{task_id}.json"
                
                max_wait = 300 # 5 minutes for long operations
                waited = 0
                last_status_msg = None
                warned_slow = False
                
                while not result_path.exists() and waited < max_wait:
                    # Check for intermediate status updates from the Core
                    if status_path.exists():
                        try:
                            with open(status_path, "r") as sf:
                                status_data = json.load(sf)
                                current_msg = status_data.get("message")
                                if current_msg != last_status_msg:
                                    status.update(current_msg)
                                    last_status_msg = current_msg
                        except: pass
                    if waited >= 90 and not warned_slow:
                        warned_slow = True
                        console.print(f"[yellow]Still waiting for Armorer Core on task `{task_id}`. The request is still active.[/yellow]")
                    if waited >= 180 and inbox_path.exists():
                        time.sleep(0.5)
                        waited += 0.5
                        continue
                        
                    time.sleep(0.5)
                    waited += 0.5
                
                if result_path.exists():
                    with open(result_path, "r") as f:
                        result = json.load(f)
                    
                    # Parse the structured response from the agent
                    raw_response = result.get("response", "{}")
                    try:
                        resp_data = json.loads(raw_response)
                        message = _unwrap_message_text(resp_data.get("message", ""))
                        requires_confirmation = resp_data.get("requires_confirmation", False)
                        ui_action = resp_data.get("ui_action") if isinstance(resp_data.get("ui_action"), dict) else None
                    except:
                        message = _unwrap_message_text(raw_response)
                        requires_confirmation = False
                        ui_action = None

                    os.remove(result_path)
                    
                    console.print()
                    console.print(Panel(
                        Markdown(message),
                        title="[bold #7cf1c4]🛡️  Armorer Core[/bold #7cf1c4]",
                        border_style="#2f7d5a",
                        padding=(1, 2)
                    ))
                    console.print()

                    if ui_action:
                        atype = str(ui_action.get("type", "")).strip().lower()
                        if atype == "select":
                            options = [str(opt) for opt in ui_action.get("options", [])]
                            if options:
                                prompt = str(ui_action.get("message", "Select an option:"))
                                selected = questionary.select(prompt, choices=options).ask()
                                if selected:
                                    user_input = f"UI selection: {selected}"
                                    console.print(Rule(style="dim black"), width=ui_width)
                                    console.print(f"👤 You: {user_input}")
                                    task_id = str(uuid.uuid4())
                                    task = {"id": task_id, "session_id": chat_session_id, "prompt": user_input, "source": "cli", "timestamp": time.time()}
                                    with open(inbox / f"{task_id}.json", "w") as f:
                                        json.dump(task, f)
                                    continue
                        elif atype == "confirm":
                            prompt = str(ui_action.get("message", "Confirm?"))
                            confirmed = questionary.confirm(prompt, default=bool(ui_action.get("default", True))).ask()
                            user_input = "UI confirmation: yes" if confirmed else "UI confirmation: no"
                            console.print(Rule(style="dim black"), width=ui_width)
                            console.print(f"👤 You: {user_input}")
                            task_id = str(uuid.uuid4())
                            task = {"id": task_id, "session_id": chat_session_id, "prompt": user_input, "source": "cli", "timestamp": time.time()}
                            with open(inbox / f"{task_id}.json", "w") as f:
                                json.dump(task, f)
                            continue
                        elif atype == "text":
                            prompt = str(ui_action.get("message", "Input required:"))
                            default_value = str(ui_action.get("default", "") or "")
                            entered = questionary.text(prompt, default=default_value or None).ask()
                            user_input = f"UI input: {entered or default_value}"
                            console.print(Rule(style="dim black"), width=ui_width)
                            console.print(f"👤 You: {user_input}")
                            task_id = str(uuid.uuid4())
                            task = {"id": task_id, "session_id": chat_session_id, "prompt": user_input, "source": "cli", "timestamp": time.time()}
                            with open(inbox / f"{task_id}.json", "w") as f:
                                json.dump(task, f)
                            continue
                        elif atype == "track_job":
                            job_id = str(ui_action.get("job_id", "")).strip()
                            job_message = str(ui_action.get("message", "Background job started.")).strip()
                            jobs_dir = config_dir / "jobs"
                            jobs_dir.mkdir(exist_ok=True)
                            job_path = jobs_dir / f"{job_id}.json"
                            console.print(f"[#7cf1c4]{job_message}[/#7cf1c4]")
                            if job_id:
                                with console.status(f"[bold #7cf1c4]{job_message}") as status:
                                    waited = 0.0
                                    last_status_msg = None
                                    while waited < 1800:
                                        if job_path.exists():
                                            try:
                                                job = json.loads(job_path.read_text())
                                                try:
                                                    from armorer.tools.orchestrator import reconcile_job_state
                                                    job = reconcile_job_state(job_id, data=job, persist=True)
                                                except Exception:
                                                    pass
                                                current_msg = str(job.get("message", "") or "")
                                                phase = str(job.get("phase", "") or "")
                                                rendered = f"{phase}: {current_msg}".strip(": ")
                                                if rendered and rendered != last_status_msg:
                                                    status.update(rendered)
                                                    last_status_msg = rendered
                                                if str(job.get("status", "")).strip() in {"completed", "failed"}:
                                                    recent = list(job.get("recent_output") or [])
                                                    console.print()
                                                    console.print(Panel(
                                                        Markdown((current_msg or "Background job finished.") + ("\n\n```text\n" + "\n".join(str(x) for x in recent[-8:]) + "\n```" if recent else "")),
                                                        title="[bold #7cf1c4]🛡️  Job Update[/bold #7cf1c4]",
                                                        border_style="#2f7d5a",
                                                        padding=(1, 2)
                                                    ))
                                                    console.print()
                                                    break
                                            except Exception as e:
                                                console.print(f"[red]Failed to read job status:[/red] {e}")
                                                break
                                        time.sleep(1.0)
                                        waited += 1.0
                            continue

                    
                    # Smart Client: Deterministic trigger
                    if requires_confirmation:
                        confirm = questionary.select(
                            "Select action:",
                            choices=["Yes, proceed with redaction", "No, cancel"]
                        ).ask()
                        
                        if confirm and "Yes" in confirm:
                            console.print(Rule(style="dim black"), width=ui_width)
                            console.print("👤 You: Yes")
                            
                            # Auto-submit confirmation task
                            task_id = str(uuid.uuid4())
                            task = {"id": task_id, "session_id": chat_session_id, "prompt": "Yes", "source": "cli", "timestamp": time.time()}
                            with open(inbox / f"{task_id}.json", "w") as f: json.dump(task, f)
                            
                            # RE-ENTER WAIT LOOP (Simple recursion)
                            with console.status("[bold #7cf1c4]🛡️  Armorer is working...") as status:
                                result_path = outbox / f"{task_id}.json"
                                status_path = config_dir / "status" / f"{task_id}.json"
                                waited = 0
                                last_status_msg = None
                                while not result_path.exists() and waited < 120:
                                    if status_path.exists():
                                        try:
                                            with open(status_path, "r") as sf:
                                                status_data = json.load(sf)
                                                current_msg = status_data.get("message")
                                                if current_msg != last_status_msg:
                                                    status.update(current_msg)
                                                    last_status_msg = current_msg
                                        except: pass
                                    time.sleep(0.5); waited += 0.5
                                
                                if result_path.exists():
                                    with open(result_path, "r") as f: res = json.load(f)
                                    final_resp = res.get("response", "")
                                    try:
                                        final_resp = _unwrap_message_text(json.loads(final_resp).get("message", final_resp))
                                    except: pass
                                    
                                    os.remove(result_path)
                                    console.print(f"\n[bold #7cf1c4]🛡️  Armorer Core:[/bold #7cf1c4]")
                                    console.print(f"{final_resp}\n")

                else:
                    console.print("[red]Error: Core Service timed out. Check 'armorer core logs'.[/red]")
            
        except KeyboardInterrupt: break


@app.command()
def chat():
    """
    Start an interactive session with the Armorer Core.
    """
    _chat_command_impl()


@app.command(name="/chat", hidden=True)
def slash_chat():
    """
    Alias for chat.
    """
    _chat_command_impl()

def _resolve_setup_cmd(service_name: str, install_dir: Path, setup_parts: list):
    """
    Figure out the right service + args to run a CLI command (e.g. ['openclaw', 'setup'])
    inside the compose stack.  Returns (service, docker_flags, cmd_args).

    Strategy:
      1. If current service has an explicit entrypoint → use it, pass subcommand args.
      2. Look for a CLI-oriented sibling service with an entrypoint (prefer 'cli' in name).
      3. Extract the base interpreter from the current service's command field.
      4. Fallback: pass the full command as-is.
    """
    import yaml

    sub_args = setup_parts[1:]  # e.g. ["setup"]

    compose_path = install_dir / "docker-compose.yml"
    if not compose_path.exists():
        compose_path = install_dir / "docker-compose.yaml"
    if not compose_path.exists():
        return service_name, [], setup_parts

    try:
        with open(compose_path) as f:
            data = yaml.safe_load(f)
        services = data.get("services", {})

        # 1. Current service already has an explicit entrypoint
        if services.get(service_name, {}).get("entrypoint"):
            return service_name, [], sub_args

        # 2. Find a sibling service with an entrypoint (prefer "cli" in name)
        cli_svc = None
        fallback_svc = None
        for svc_name, svc_def in services.items():
            if svc_name == service_name:
                continue
            if svc_def.get("entrypoint"):
                if "cli" in svc_name.lower():
                    cli_svc = svc_name
                    break
                elif not fallback_svc:
                    fallback_svc = svc_name

        if cli_svc:
            return cli_svc, [], sub_args
        if fallback_svc:
            return fallback_svc, [], sub_args

        # 3. Extract base interpreter from this service's command
        #    e.g. command: ["node", "dist/index.js", "gateway", ...]
        #    → --entrypoint node, args = ["dist/index.js"] + sub_args
        cmd = services.get(service_name, {}).get("command", [])
        if isinstance(cmd, list) and len(cmd) >= 2:
            if cmd[0] in ("node", "python", "python3", "ruby", "java", "bun", "deno"):
                return service_name, ["--entrypoint", cmd[0]], [cmd[1]] + sub_args
    except Exception:
        pass

    # 4. Ultimate fallback
    return service_name, [], setup_parts


def _handle_run_failure(service_name: str, install_dir: Path, extra_args: list) -> bool:
    """Compatibility wrapper; interactive failures should call _attempt_agentic_run_repair directly."""
    return _attempt_agentic_run_repair(
        agent=service_name,
        service_name=service_name,
        install_dir=install_dir,
        extra_args=extra_args,
        mode="interactive",
    )


def _repair_memory_path() -> Path:
    p = Path.home() / ".armorer" / "repair_memory.json"
    p.parent.mkdir(parents=True, exist_ok=True)
    return p


def _load_repair_memory() -> Dict[str, Any]:
    p = _repair_memory_path()
    if not p.exists():
        return {"entries": {}}
    try:
        data = json.loads(p.read_text())
        if isinstance(data, dict) and isinstance(data.get("entries"), dict):
            return data
    except Exception:
        pass
    return {"entries": {}}


def _save_repair_memory(memory: Dict[str, Any]) -> None:
    _repair_memory_path().write_text(json.dumps(memory, indent=2))


def _extract_error_signature(error_text: str) -> str:
    t = (error_text or "").lower()
    if "password authentication failed for user \"supabase_auth_admin\"" in t:
        return "supabase_auth_password_mismatch"
    if "dependency failed to start" in t and "redis" in t and "exited (0)" in t:
        return "redis_dependency_exited_zero"
    if "no docker-compose file found" in t:
        return "compose_file_missing"
    first = next((ln.strip() for ln in (error_text or "").splitlines() if ln.strip()), "unknown_error")
    digest = hashlib.sha1(first.encode("utf-8", errors="ignore")).hexdigest()[:12]
    return f"generic_{digest}"


def _signature_default_action(signature: str) -> Optional[Dict[str, Any]]:
    if signature == "supabase_auth_password_mismatch":
        return {"kind": "compose_down", "args": ["-v"], "label": "Reset stale DB volumes"}
    if signature == "redis_dependency_exited_zero":
        return {"kind": "compose_down", "args": [], "label": "Clean stale compose state"}
    return None


def _record_repair_memory(
    agent: str,
    signature: str,
    diagnosis: str,
    action: Optional[Dict[str, Any]] = None,
) -> None:
    memory = _load_repair_memory()
    entries = memory.setdefault("entries", {})
    key = f"{agent}::{signature}"
    entry = entries.get(key, {})
    entry["agent"] = agent
    entry["signature"] = signature
    entry["hits"] = int(entry.get("hits", 0)) + 1
    entry["last_seen"] = int(time.time())
    entry["last_diagnosis"] = (diagnosis or "")[:2000]
    if action:
        entry["action"] = action
        entry["auto_apply"] = True
    entries[key] = entry
    _save_repair_memory(memory)


def _apply_memory_action(install_dir: Path, action: Dict[str, Any]) -> bool:
    if not action or not isinstance(action, dict):
        return False
    kind = action.get("kind")
    if kind == "compose_down":
        args = action.get("args") or []
        res = subprocess.run(
            ["docker", "compose", "down"] + list(args),
            cwd=install_dir,
            capture_output=True,
            text=True,
        )
        return res.returncode == 0
    return False


def _apply_learned_repairs_before_run(agent: str, install_dir: Path) -> None:
    memory = _load_repair_memory()
    entries = list(memory.get("entries", {}).values())
    matches = [e for e in entries if e.get("agent") == agent and e.get("auto_apply") and e.get("action")]
    # Apply only fixes that have appeared more than once (frequent pattern)
    matches = [e for e in matches if int(e.get("hits", 0)) >= 2]
    matches.sort(key=lambda x: int(x.get("hits", 0)), reverse=True)
    for entry in matches[:2]:
        action = entry.get("action", {})
        if _apply_memory_action(install_dir, action):
            label = action.get("label") or action.get("kind", "repair")
            console.print(f"[dim]Applied learned pre-run repair: {label}[/dim]")


def _parse_compose_ps_entries(install_dir: Path) -> List[Dict[str, Any]]:
    try:
        res = subprocess.run(
            ["docker", "compose", "ps", "-a", "--format", "json"],
            cwd=install_dir,
            capture_output=True,
            text=True,
            timeout=10,
        )
        if res.returncode != 0 or not res.stdout.strip():
            return []
        raw = res.stdout.strip()
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, list):
                return [p for p in parsed if isinstance(p, dict)]
            if isinstance(parsed, dict):
                return [parsed]
        except json.JSONDecodeError:
            rows = []
            for line in raw.splitlines():
                try:
                    item = json.loads(line)
                    if isinstance(item, dict):
                        rows.append(item)
                except json.JSONDecodeError:
                    continue
            return rows
    except Exception:
        return []
    return []


def _is_expected_zero_exit(service_name: str, exit_code: int) -> bool:
    name = (service_name or "").lower()
    if "cli" in name:
        return True
    if exit_code != 0:
        return False
    expected = ("migrate", "init", "setup", "seed", "job", "cli")
    return any(tok in name for tok in expected)


def _detect_stack_instability(install_dir: Path) -> Optional[str]:
    rows = _parse_compose_ps_entries(install_dir)
    if not rows:
        return "No compose services detected after startup."
    bad: List[str] = []
    for row in rows:
        svc = row.get("Service", row.get("Name", "unknown"))
        state = str(row.get("State", "")).lower()
        status = str(row.get("Status", ""))
        health = str(row.get("Health", "")).lower()
        exit_code = int(row.get("ExitCode", 0) or 0)
        if "restarting" in state:
            bad.append(f"{svc}: restarting ({status})")
            continue
        if "unhealthy" in health:
            bad.append(f"{svc}: unhealthy ({status})")
            continue
        if "exited" in state and not _is_expected_zero_exit(str(svc), exit_code):
            bad.append(f"{svc}: exited({exit_code}) ({status})")
    if bad:
        return "\n".join(bad[:8])
    return None


def _collect_compose_profiles(install_dir: Path) -> List[str]:
    compose_path = install_dir / "docker-compose.yml"
    if not compose_path.exists():
        compose_path = install_dir / "docker-compose.yaml"
    if not compose_path.exists():
        return []
    try:
        data = yaml.safe_load(compose_path.read_text()) or {}
        services = data.get("services", {})
        profiles: List[str] = []
        for svc in services.values():
            if not isinstance(svc, dict):
                continue
            prof = svc.get("profiles")
            if isinstance(prof, str):
                profiles.append(prof)
            elif isinstance(prof, list):
                profiles.extend([p for p in prof if isinstance(p, str)])
        out: List[str] = []
        seen = set()
        for p in profiles:
            if p not in seen:
                seen.add(p)
                out.append(p)
        return out
    except Exception:
        return []


def _is_profile_only_compose(install_dir: Path) -> bool:
    compose_path = install_dir / "docker-compose.yml"
    if not compose_path.exists():
        compose_path = install_dir / "docker-compose.yaml"
    if not compose_path.exists():
        return False
    try:
        data = yaml.safe_load(compose_path.read_text()) or {}
        services = data.get("services", {})
        if not isinstance(services, dict) or not services:
            return False
        for svc in services.values():
            if not isinstance(svc, dict):
                return False
            if not svc.get("profiles"):
                return False
        return True
    except Exception:
        return False


def _infer_agent_id(raw: str) -> str:
    text = (raw or "").strip()
    spec = resolve_playbook(text)
    if spec and getattr(spec, "id", None):
        return str(spec.id).strip().lower()
    if text.startswith("http://") or text.startswith("https://"):
        name = text.rstrip("/").split("/")[-1]
        if name.endswith(".git"):
            name = name[:-4]
        return name.lower()
    return text.lower()


def _instances_for_agent(registry: AppRegistry, agent_key: str) -> List[AppMetadata]:
    needle = _infer_agent_id(agent_key)
    out: List[AppMetadata] = []
    for app in registry.list_apps():
        app_id = (app.agent_id or app.name or "").lower()
        if app_id == needle:
            out.append(app)
    return out


def _resolve_registered_app(registry: AppRegistry, agent: str) -> Optional[AppMetadata]:
    app_meta = registry.get_app(agent)
    if app_meta:
        return app_meta
    matches = _instances_for_agent(registry, agent)
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1 and sys.stdin.isatty():
        selected = _ui_select(
            f"Multiple '{_infer_agent_id(agent)}' instances found. Select one:",
            choices=[m.name for m in matches],
        )
        if selected:
            return registry.get_app(selected)
    return None


def _next_instance_alias(registry: AppRegistry, agent_id: str) -> str:
    """Generate next unique alias for an agent family.

    Default style is '<agent>_<n>' (e.g., openclaw_2). Set
    ARMORER_ALIAS_STYLE=generic to use 'agent_<n>'.
    """
    style = (os.getenv("ARMORER_ALIAS_STYLE") or "base").strip().lower()
    existing_names = {app.name for app in registry.list_apps()}
    family = _instances_for_agent(registry, agent_id)
    n = max(2, len(family) + 1)
    while True:
        candidate = f"agent_{n}" if style == "generic" else f"{agent_id}_{n}"
        if candidate not in existing_names:
            return candidate
        n += 1


def _openclaw_default_model(provider: str) -> str:
    return {
        "openai": "gpt-5.4",
        "anthropic": "claude-opus-4-1-20250805",
        "gemini": "gemini-3.1-pro-preview",
        "openrouter": "openrouter/auto",
        "ollama": "llama3",
        "bedrock": "anthropic.claude-opus-4-5-20251101-v1:0",
    }.get(provider, "gpt-5.4")


_PROVIDER_MODEL_SUGGESTIONS: Dict[str, List[str]] = {
    # Refreshed from official provider docs on 2026-03-09.
    "openai": [
        "gpt-5.4",
        "gpt-5.4-pro",
        "gpt-5-mini",
        "gpt-5-nano",
        "gpt-4.1",
    ],
    "anthropic": [
        "claude-opus-4-1-20250805",
        "claude-sonnet-4-20250514",
        "claude-3-7-sonnet-latest",
        "claude-3-5-haiku-latest",
    ],
    "gemini": [
        "gemini-3-pro-preview",
        "gemini-3.1-pro-preview",
        "gemini-3-flash-preview",
        "gemini-3.1-flash-lite-preview",
        "gemini-2.5-pro",
        "gemini-2.5-flash",
    ],
    "openrouter": [
        "openrouter/auto",
        "anthropic/claude-opus-4.6",
        "anthropic/claude-sonnet-4.5",
        "openai/gpt-5.1",
        "google/gemini-3-pro-preview",
    ],
    "bedrock": [
        "anthropic.claude-opus-4-5-20251101-v1:0",
        "anthropic.claude-opus-4-1-20250805-v1:0",
        "anthropic.claude-sonnet-4-5-20250929-v1:0",
        "anthropic.claude-haiku-4-5-20251001-v1:0",
        "anthropic.claude-sonnet-4-20250514-v1:0",
    ],
}


def _provider_model_suggestions(provider: str) -> List[str]:
    return list(_PROVIDER_MODEL_SUGGESTIONS.get(str(provider or "").strip().lower(), []))


def _provider_model_help(provider: str) -> Optional[str]:
    provider = str(provider or "").strip().lower()
    if provider == "ollama":
        return "Enter your Ollama model ID manually. Ollama installs are local, so Armorer does not try to guess the right model."
    suggestions = _provider_model_suggestions(provider)
    if not suggestions:
        return None
    return "Suggested current model IDs from the provider's official docs. You can also enter a custom model ID."


def _select_model_id_for_provider(
    provider: str,
    current_model: str,
    *,
    select_fn,
    text_fn,
) -> str:
    provider = str(provider or "").strip().lower()
    current_model = str(current_model or "").strip()
    default_model = _openclaw_default_model(provider)

    if provider == "ollama":
        entered = text_fn(
            "Enter Ollama model ID",
            default=current_model or default_model,
        )
        entered = str(entered or "").strip()
        return entered or current_model or default_model

    suggestions = _provider_model_suggestions(provider)
    custom_label = "Enter custom model ID"
    choices: List[str] = []
    keep_label = None
    if current_model and current_model not in suggestions:
        keep_label = f"Keep current model ({current_model})"
        choices.append(keep_label)
    choices.extend(suggestions)
    choices.append(custom_label)

    default_choice = current_model if current_model in suggestions else (keep_label or (suggestions[0] if suggestions else custom_label))
    selected = select_fn(
        "Choose a model ID",
        choices=choices,
        default=default_choice,
    )
    selected = str(selected or "").strip()
    if not selected:
        return current_model or default_model
    if keep_label and selected == keep_label:
        return current_model
    if selected == custom_label:
        entered = text_fn(
            f"Enter {provider} model ID",
            default=current_model or default_model,
        )
        entered = str(entered or "").strip()
        return entered or current_model or default_model
    return selected


def _ollama_model_choices() -> list[str]:
    return [
        "llama3",
        "armorer-qwen3.5-9b",
        "armorer-qwen-small",
        "armorer-qwen",
        "armorer-rnj",
        "armorer-devstral",
        "armorer-granite",
        "Custom",
    ]


def _print_credential_help(key_name: str) -> None:
    info = CREDENTIAL_HELP.get(key_name)
    if not info:
        return
    console.print(
        Panel(
            f"[bold]{info['title']}[/bold]\n"
            f"{info['summary']}\n"
            f"[dim]Where to get it: {info['where']}[/dim]",
            border_style="#2f7d5a",
            expand=False,
        )
    )


def _print_setup_section(title: str, body: str) -> None:
    console.print(Panel(body, title=title, border_style="#2f7d5a", expand=False))


def _prompt_secret_with_help(
    cfg: ConfigManager,
    key_name: str,
    prompt_label: str | None = None,
    default: str | None = None,
    description: str = "",
    scope: str | None = None,
) -> str:
    existing_value = (
        cfg.get_scoped_secret(scope, key_name) if scope else (cfg.find_vault_key(key_name) or cfg.get_key(key_name))
    ) or ""
    if not existing_value:
        _print_credential_help(key_name)
    return (
        _ui_text(
            prompt_label or key_name,
            default=existing_value or default,
        )
        or existing_value
        or ""
    )


def _prepare_openclaw_skills(
    app_meta: AppMetadata,
    cfg: ConfigManager,
    skill_catalog: Dict[str, OpenClawSkill],
    selected_skills: List[str],
    staged_secrets: Dict[str, str],
) -> tuple[List[str], Dict[str, str], Dict[str, Dict[str, Any]]]:
    ready_skills: List[str] = []
    new_secrets: Dict[str, str] = {}
    skill_settings: Dict[str, Dict[str, Any]] = {}
    selected_skill_objs = [skill_catalog[name] for name in selected_skills if name in skill_catalog]

    def env_lookup(name: str) -> Optional[str]:
        return staged_secrets.get(name) or new_secrets.get(name) or cfg.find_vault_key(name) or cfg.get_key(name)

    runtime_install = ensure_openclaw_skill_runtime_dependencies(install_dir=Path(app_meta.install_path), selected_skills=selected_skill_objs)
    for warning in runtime_install.get("warnings", []):
        console.print(f"[yellow]{warning}[/yellow]")

    for skill_name in selected_skills:
        skill = skill_catalog.get(skill_name)
        if not skill:
            console.print(f"[yellow]Skipping unknown skill '{skill_name}'.[/yellow]")
            continue

        required_env = list(dict.fromkeys([skill.primary_env, *skill.required_env]))
        for env_key in [name for name in required_env if name]:
            if env_lookup(env_key):
                continue
            entered = _prompt_secret_with_help(
                cfg,
                env_key,
                description=f"{skill_name} credential for {app_meta.name}",
            )
            if entered:
                new_secrets[env_key] = entered
                cfg.save_to_vault(env_key, entered, description=f"{skill_name} credential for {app_meta.name}")

        result = check_openclaw_skill(
            skill,
            env_lookup=env_lookup,
            bin_lookup=lambda name: runtime_openclaw_bin_exists(Path(app_meta.install_path), name),
        )
        if result.ready:
            ready_skills.append(skill_name)
            entry: Dict[str, Any] = {"enabled": True}
            if skill.primary_env and env_lookup(skill.primary_env):
                entry["apiKey"] = env_lookup(skill.primary_env)
            extra_env = {
                env_key: env_lookup(env_key)
                for env_key in skill.required_env
                if env_lookup(env_key)
            }
            if extra_env:
                entry["env"] = extra_env
            skill_settings[skill_name] = entry
            continue

        reason_parts: List[str] = []
        if result.missing_env:
            reason_parts.append(f"missing credentials: {', '.join(result.missing_env)}")
        if result.missing_bins:
            reason_parts.append(f"missing binaries: {', '.join(result.missing_bins)}")
        if result.install_help:
            reason_parts.append(f"available installers: {', '.join(result.install_help)}")
        reason = " | ".join(reason_parts) if reason_parts else "unknown setup failure"
        console.print(f"[yellow]Skill '{skill_name}' was not enabled because Armorer could not prepare it: {reason}[/yellow]")

    return ready_skills, new_secrets, skill_settings


def _configure_openclaw_instance(app_meta: AppMetadata, install_dir: Path) -> tuple[OpenClawInstanceConfig, Dict[str, str]]:
    state = app_meta.app_config_state if isinstance(app_meta.app_config_state, dict) else {}
    current = load_openclaw_instance_config(install_dir, state)
    cfg = ConfigManager(env_path=str(install_dir / ".env"))
    access_mode = current.access_mode

    _print_setup_section("Model/Auth", "Choose your main model provider and default model. Armorer keeps gateway settings separate.")

    provider = _ui_select(
        "Which AI provider do you want to connect first?",
        choices=["openai", "anthropic", "gemini", "openrouter", "ollama", "Skip for now"],
        default=current.primary_provider if current.primary_provider in {"openai", "anthropic", "gemini", "openrouter", "ollama"} else None,
    )
    if provider == "Skip for now" or not provider:
        provider = current.primary_provider

    model_help = _provider_model_help(provider)
    if model_help:
        console.print(f"[dim]{model_help}[/dim]")
    model = _select_model_id_for_provider(
        provider,
        current.default_model,
        select_fn=_ui_select,
        text_fn=_ui_text,
    )

    _print_setup_section("Channels", "Enable the chat connections you want to configure now. Use the space bar to toggle selections.")
    while True:
        selected_channels = _ui_checkbox(
            "Which chat connections do you want to set up now? Use the space bar to select or clear options.",
            choices=["telegram", "discord", "slack"],
        )
        if selected_channels is None:
            enabled_channels = list(current.enabled_channels)
            break
        if selected_channels:
            enabled_channels = list(selected_channels)
            break
        if _ui_confirm(
            "You did not select any chat connections. Continue without enabling any channels?",
            default=not current.enabled_channels,
        ):
            enabled_channels = []
            break

    _print_setup_section("Web", "OpenClaw can configure web_search separately from the main model provider.")
    web_provider = _ui_select(
        "Which web search provider should OpenClaw use?",
        choices=["disabled", "brave", "perplexity", "gemini", "grok", "kimi"],
        default=current.web_search_provider if current.web_search_provider in {"disabled", "brave", "perplexity", "gemini", "grok", "kimi"} else "disabled",
    ) or current.web_search_provider

    openclaw_skills = discover_openclaw_skills(install_dir)
    skill_catalog = {skill.key: skill for skill in openclaw_skills}
    _print_setup_section("Skills", "Enable only the OpenClaw-native skills you want available to the agent.")
    selected_skills = _ui_checkbox(
        "Which OpenClaw skills should be enabled?",
        choices=[
            {"name": f"{skill.key} - {skill.description}", "value": skill.key}
            for skill in openclaw_skills
        ],
    ) or current.enabled_skills

    secrets_to_apply: Dict[str, str] = {}
    provider_key_name = {
        "openai": "OPENAI_API_KEY",
        "anthropic": "ANTHROPIC_API_KEY",
        "gemini": "GEMINI_API_KEY",
        "openrouter": "OPENROUTER_API_KEY",
        "ollama": "OLLAMA_BASE_URL",
    }.get(provider, "")
    if provider_key_name:
        entered = _prompt_secret_with_help(
            cfg,
            provider_key_name,
            prompt_label=f"{provider_key_name if provider != 'ollama' else 'OLLAMA_BASE_URL'} ({'URL' if provider == 'ollama' else 'key'})",
            default="http://localhost:11434/v1/" if provider == "ollama" else None,
            description=f"{provider} credential for {app_meta.name}",
        )
        if entered:
            secrets_to_apply[provider_key_name] = entered
            if provider != "ollama":
                cfg.save_to_vault(provider_key_name, entered, description=f"{provider} credential for {app_meta.name}")

    channel_prompts = {
        "telegram": ["TELEGRAM_BOT_TOKEN"],
        "discord": ["DISCORD_BOT_TOKEN"],
        "slack": ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"],
    }
    for channel in enabled_channels:
        for key in channel_prompts.get(channel, []):
            entered = _prompt_secret_with_help(
                cfg,
                key,
                prompt_label=key,
                description=f"{channel} credential for {app_meta.name}",
                scope=app_meta.name,
            )
            if entered:
                secrets_to_apply[key] = entered
                cfg.save_scoped_secret(
                    app_meta.name,
                    key,
                    entered,
                    description=f"{channel} credential for {app_meta.name}",
                )

    bind_channels_now = True
    if enabled_channels:
        bind_channels_now = _ui_confirm(
            "Do you want Armorer to bind and verify the selected channels now?",
            default=True,
        )

    web_provider_key = {
        "brave": "BRAVE_API_KEY",
        "perplexity": "PERPLEXITY_API_KEY",
        "gemini": "GEMINI_API_KEY",
        "grok": "XAI_API_KEY",
        "kimi": "MOONSHOT_API_KEY",
    }.get(web_provider, "")
    if web_provider_key:
        entered = _prompt_secret_with_help(
            cfg,
            web_provider_key,
            prompt_label=f"{web_provider_key} (for web_search)",
            description=f"{web_provider} web search credential for {app_meta.name}",
        )
        if entered:
            secrets_to_apply[web_provider_key] = entered
            cfg.save_to_vault(web_provider_key, entered, description=f"{web_provider} web credential for {app_meta.name}")

    prepared_skills, skill_secrets, skill_settings = _prepare_openclaw_skills(
        app_meta,
        cfg,
        skill_catalog,
        list(selected_skills),
        secrets_to_apply,
    )
    secrets_to_apply.update(skill_secrets)

    trusted_proxies: List[str] = list(current.trusted_proxies)

    return (
        OpenClawInstanceConfig(
            access_mode=access_mode,
            primary_provider=provider,
            default_model=model,
            enabled_channels=list(enabled_channels),
            enabled_skills=prepared_skills,
            trusted_proxies=trusted_proxies,
            skill_settings=skill_settings,
            web_search_provider=web_provider,
        ),
        {
            **secrets_to_apply,
            "__ARMORER_BIND_CHANNELS__": "true" if bind_channels_now else "false",
        },
    )


def _ensure_runtime_path_env_defaults(install_dir: Path) -> None:
    compose_path = install_dir / "docker-compose.yml"
    if not compose_path.exists():
        compose_path = install_dir / "docker-compose.yaml"
    if not compose_path.exists():
        return
    try:
        compose_text = compose_path.read_text()
    except Exception:
        return
    agent_name = install_dir.name
    hints = load_agent_hints(agent_name)
    defaults = hints.get("env_defaults", {}) if isinstance(hints, dict) else {}
    if not isinstance(defaults, dict):
        defaults = {}
    needed = {k: v for k, v in defaults.items() if f"${{{k}" in compose_text}
    if not needed:
        return
    env_path = install_dir / ".env"
    if not env_path.exists():
        env_path.write_text("")
    try:
        lines = env_path.read_text().splitlines()
    except Exception:
        lines = []
    existing = {}
    for ln in lines:
        if not ln or ln.strip().startswith("#") or "=" not in ln:
            continue
        k, v = ln.split("=", 1)
        existing[k.strip()] = v.strip()

    if agent_name == "openclaw":
        try:
            existing = ensure_openclaw_instance_ports(install_dir)
        except Exception:
            pass

    added = []
    for key, val in needed.items():
        if existing.get(key):
            continue
        added.append(f"{key}={val}")
        try:
            (install_dir / val).resolve().mkdir(parents=True, exist_ok=True)
        except Exception:
            pass
    if added:
        with open(env_path, "a") as f:
            if lines and lines[-1].strip():
                f.write("\n")
            f.write("\n".join(added) + "\n")
        console.print("[dim]Applied runtime path defaults for compose volumes.[/dim]")

    create_files = hints.get("create_files", []) if isinstance(hints, dict) else []
    if isinstance(create_files, list):
        for item in create_files:
            if not isinstance(item, dict):
                continue
            rel_path = item.get("path")
            content = item.get("content")
            if not isinstance(rel_path, str) or content is None:
                continue
            rendered = rel_path
            for key, value in {**needed, **existing}.items():
                if isinstance(value, str):
                    rendered = rendered.replace(f"${{{key}}}", value)
            try:
                target = (install_dir / rendered).resolve() if rendered.startswith(".") else Path(rendered).expanduser()
                target.parent.mkdir(parents=True, exist_ok=True)
                created = False
                if not target.exists():
                    if isinstance(content, (dict, list)):
                        target.write_text(json.dumps(content, indent=2) + "\n")
                    else:
                        target.write_text(str(content))
                    created = True
                if agent_name == "openclaw" and target.name == "openclaw.json":
                    updated = ensure_openclaw_bootstrap_config(target, install_dir)
                    if created:
                        console.print(f"[dim]Created bootstrap file: {target.name}[/dim]")
                    elif updated:
                        console.print(f"[dim]Updated bootstrap file: {target.name}[/dim]")
                elif created:
                    console.print(f"[dim]Created bootstrap file: {target.name}[/dim]")
            except Exception:
                continue


def _ensure_runtime_local_images(install_dir: Path) -> None:
    compose_path = install_dir / "docker-compose.yml"
    if not compose_path.exists():
        compose_path = install_dir / "docker-compose.yaml"
    if not compose_path.exists():
        return
    try:
        data = yaml.safe_load(compose_path.read_text()) or {}
    except Exception:
        return
    hints = load_agent_hints(install_dir.name)
    hinted_local_images = set(hints.get("local_images", [])) if isinstance(hints, dict) else set()
    services = data.get("services", {})
    if not isinstance(services, dict):
        return
    for _svc, cfg in services.items():
        if not isinstance(cfg, dict):
            continue
        image = cfg.get("image")
        if not isinstance(image, str):
            continue
        if "${" in image:
            m = re.search(r":-\s*([^}]+)\}", image)
            if m:
                image = m.group(1).strip()
        if not image.endswith(":local") and image not in hinted_local_images:
            continue
        chk = subprocess.run(["docker", "image", "inspect", image], capture_output=True, text=True)
        if chk.returncode == 0:
            continue
        dockerfile = install_dir / "Dockerfile"
        if dockerfile.exists():
            console.print(f"[dim]Building missing local image: {image}[/dim]")
            subprocess.run(["docker", "build", "-t", image, "."], cwd=install_dir, capture_output=True, text=True)


def _build_runtime_env(install_dir: Path) -> Dict[str, str]:
    run_env = os.environ.copy()
    if not os.path.exists("/.dockerenv"):
        return run_env
    from dotenv import dotenv_values
    env_vars = dotenv_values(install_dir / ".env")
    for key, val in env_vars.items():
        if val and (val.startswith("/") or val.startswith("./") or val.startswith("../")):
            abs_p = (install_dir / val).resolve()
            host_p = _resolve_install_path(str(abs_p), to_host=True)
            run_env[key] = str(host_p)
    return run_env


def _looks_like_placeholder(value: str) -> bool:
    v = (value or "").strip().lower()
    if not v:
        return True
    return v in {"change-me", "changeme", "your-token", "your-api-key", "placeholder"} or "change-me" in v


def _parse_env_keys_from_file(path: Path) -> List[str]:
    if not path.exists():
        return []
    keys: List[str] = []
    try:
        for ln in path.read_text().splitlines():
            line = ln.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k = line.split("=", 1)[0].strip()
            if k:
                keys.append(k)
    except Exception:
        return []
    return keys


def _prefill_from_vault_checklist(agent: str, install_dir: Path, command_label: str, run_args: List[str]) -> None:
    if not sys.stdin.isatty():
        return
    normalized = " ".join([command_label] + (run_args or [])).lower()
    if not any(k in normalized for k in ("onboard", "configure", "setup")):
        return

    env_path = install_dir / ".env"
    if not env_path.exists():
        return

    try:
        from dotenv import dotenv_values
        existing = dotenv_values(env_path)
    except Exception:
        existing = {}

    key_set = set(_parse_env_keys_from_file(env_path))
    for candidate in (".env.example", ".env.sample", ".env.default"):
        key_set.update(_parse_env_keys_from_file(install_dir / candidate))

    secretish = [
        k for k in sorted(key_set)
        if any(t in k for t in ("KEY", "TOKEN", "SECRET", "PASSWORD"))
    ]
    if not secretish:
        return

    cfg = ConfigManager()
    candidates = []
    values_to_apply: Dict[str, str] = {}
    for key in secretish:
        current = existing.get(key)
        if current and not _looks_like_placeholder(str(current)):
            continue
        vault_val = cfg.find_vault_key(key)
        if vault_val:
            candidates.append(key)
            values_to_apply[key] = vault_val
    if not candidates:
        return

    if not _ui_confirm(
        f"Found {len(candidates)} matching Vault secret(s) for onboarding. Prefill now?",
        default=True,
    ):
        return

    choices = [
        {"name": f"{k}  [Vault match]", "value": k, "enabled": True}
        for k in candidates
    ]
    selected = _ui_checkbox(
        "Select secrets to prefill into local .env:",
        choices=choices,
    )
    if not selected:
        return

    lines = env_path.read_text().splitlines()
    index_by_key: Dict[str, int] = {}
    for i, ln in enumerate(lines):
        if "=" in ln and not ln.lstrip().startswith("#"):
            k = ln.split("=", 1)[0].strip()
            if k:
                index_by_key[k] = i

    for key in selected:
        val = values_to_apply.get(key, "")
        new_line = f"{key}={val}"
        if key in index_by_key:
            lines[index_by_key[key]] = new_line
        else:
            lines.append(new_line)

    env_path.write_text("\n".join(lines).rstrip() + "\n")
    console.print(f"[green]✓ Prefilled {len(selected)} value(s) from Vault into {env_path}[/green]")


def _describe_run_command(cmd_data: Dict[str, Any]) -> str:
    """Human-friendly explanation shown in run menus."""
    explicit = str(cmd_data.get("description", "") or "").strip()
    if explicit:
        return explicit

    label = str(cmd_data.get("label", "")).lower()
    command = str(cmd_data.get("command", "")).lower()
    text = f"{label} {command}"

    if "onboard" in text:
        return "First-time onboarding: connects accounts/channels and creates initial local state."
    if "configure" in text:
        return "Configuration wizard: sets provider/model and local CLI preferences."
    if "setup" in text:
        return "Initial project setup: prepares local config and required runtime values."
    if "status" in text:
        return "Shows current gateway/service status."
    if "doctor" in text or "health" in text:
        return "Runs diagnostics and reports problems with suggested fixes."
    if "tui" in text:
        return "Opens the interactive terminal UI."
    return "Runs this agent command inside the CLI service container."


def _truncate_menu_text(text: str, max_len: int) -> str:
    raw = " ".join(str(text or "").split())
    if max_len <= 0 or len(raw) <= max_len:
        return raw
    if max_len <= 3:
        return raw[:max_len]
    return raw[: max_len - 1].rstrip() + "…"


def _format_action_choice_title(label: str, desc: str, *, tag: str, width: int) -> str:
    max_width = max(56, min(width, 110))
    label_part = _truncate_menu_text(label, 26)
    desc_room = max(16, max_width - 30)
    desc_part = _truncate_menu_text(desc, desc_room)
    return f"{label_part:<26}  {desc_part}"


def _menu_section_separator(title: str) -> Any:
    label = f"━━ {str(title or '').strip()} ━━"
    return Separator(label)


def _run_command_menu_section(app_meta: AppMetadata, cmd_data: Dict[str, Any]) -> str:
    agent_id = (app_meta.agent_id or _infer_agent_id(app_meta.name)).strip().lower()
    label = str(cmd_data.get("label", "") or "").strip().lower()
    action = str(cmd_data.get("armorer_action", "") or "").strip().lower()
    category = str(cmd_data.get("category", "") or "").strip().lower()

    if agent_id == "openclaw":
        if "gateway" in label:
            return "Gateway"
        if "tui" in label or "interface" in label:
            return "Interface"
        if "help" in label or category == "help":
            return "Help"
        if action == "app_configure" or "config" in label or category == "setup":
            return "Configuration"
    if category == "setup":
        return "Setup"
    if category == "help":
        return "Help"
    return "Actions"


def _ordered_run_commands_for_menu(app_meta: AppMetadata, run_commands: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    agent_id = (app_meta.agent_id or _infer_agent_id(app_meta.name)).strip().lower()
    commands = list(run_commands or [])
    if agent_id != "openclaw":
        return commands

    def _openclaw_priority(cmd_data: Dict[str, Any]) -> tuple[int, str]:
        label = str(cmd_data.get("label", "") or "").strip().lower()
        action = str(cmd_data.get("armorer_action", "") or "").strip().lower()
        if "gateway" in label:
            return (0, label)
        if "tui" in label or "interface" in label:
            return (1, label)
        if "help" in label:
            return (2, label)
        if action == "app_configure":
            return (4, label)
        if "config" in label:
            return (3, label)
        return (5, label)

    return sorted(commands, key=_openclaw_priority)


def _decorate_run_command_for_menu(app_meta: AppMetadata, install_dir: Path, cmd_data: Dict[str, Any]) -> Dict[str, Any]:
    decorated = dict(cmd_data)
    agent_id = (app_meta.agent_id or _infer_agent_id(app_meta.name)).strip().lower()
    command = str(decorated.get("command", "") or "").strip().lower()
    if agent_id != "openclaw" or command != "gateway":
        return decorated

    is_running = _compose_service_is_running(install_dir, "openclaw-gateway")
    decorated["label"] = "Stop Gateway" if is_running else "Start Gateway"
    state = "running" if is_running else "stopped"
    action = "Stop" if is_running else "Start"
    decorated["description"] = (
        f"Status: {state}. {action} the OpenClaw gateway used for Telegram, Discord, Slack, and other channel traffic."
    )
    return decorated


def _collect_compose_diagnostics(install_dir: Path, seed_error: str = "") -> str:
    chunks: List[str] = []
    if seed_error:
        chunks.append(seed_error)
    try:
        config = subprocess.run(
            ["docker", "compose", "config"],
            cwd=install_dir,
            capture_output=True,
            text=True,
            timeout=20,
        )
        if config.returncode != 0:
            chunks.append(f"docker compose config error:\n{config.stderr}")
    except Exception as e:
        chunks.append(f"config-check exception: {e}")
    try:
        ps = subprocess.run(
            ["docker", "compose", "ps", "-a", "--format", "json"],
            cwd=install_dir,
            capture_output=True,
            text=True,
            timeout=20,
        )
        chunks.append(f"compose ps:\n{ps.stdout}")
    except Exception as e:
        chunks.append(f"ps exception: {e}")
    try:
        logs = subprocess.run(
            ["docker", "compose", "logs", "--tail", "160"],
            cwd=install_dir,
            capture_output=True,
            text=True,
            timeout=30,
        )
        chunks.append((logs.stdout or "") + (logs.stderr or ""))
    except Exception as e:
        chunks.append(f"logs exception: {e}")
    return "\n\n".join(c for c in chunks if c)


def _is_ignorable_cli_exit(container_name: str, status_text: str) -> bool:
    name = (container_name or "").lower()
    status = (status_text or "").lower()
    return "cli" in name and "exited" in status


def _attempt_agentic_run_repair(
    agent: str,
    service_name: str,
    install_dir: Path,
    extra_args: list,
    mode: str,
    max_attempts: int = 3,
) -> bool:
    """Autonomous run-time repair loop. Returns True if a fix was applied."""
    del extra_args
    console.print(f"\n[yellow]⚠ Run failure detected for {agent}. Starting autonomous repair...[/yellow]")

    from armorer.installers.dynamic import DynamicInstaller
    from armorer.profiles import RiskProfile, NetworkPolicy, FilesystemPolicy

    dummy_installer = DynamicInstaller(
        app_name=agent,
        profile=RiskProfile("REPAIR", "", NetworkPolicy.OPEN, FilesystemPolicy.SCOPED),
        mount_paths=[],
    )
    dummy_installer.install_dir = install_dir
    dummy_installer._compose_dir = install_dir

    compose_path = install_dir / "docker-compose.yml"
    if not compose_path.exists():
        compose_path = install_dir / "docker-compose.yaml"
    compose_content = compose_path.read_text() if compose_path.exists() else ""
    history: List[Dict[str, Any]] = []

    for attempt in range(1, max_attempts + 1):
        error_logs = _collect_compose_diagnostics(
            install_dir,
            seed_error=f"Run mode={mode}, service={service_name}, attempt={attempt}",
        )
        fix = dummy_installer._get_auto_fix(compose_content, error_logs, "", history)
        if not fix or fix.get("fix_type") == "skip":
            break

        diagnosis = str(fix.get("diagnosis", ""))
        if not dummy_installer._apply_fix(fix):
            history.append({"attempt": attempt, "diagnosis": diagnosis, "fix_type": fix.get("fix_type", "")})
            continue

        signature = _extract_error_signature(error_logs)
        action = _signature_default_action(signature)
        _record_repair_memory(agent=agent, signature=signature, diagnosis=diagnosis, action=action)
        history.append({"attempt": attempt, "diagnosis": diagnosis, "fix_type": fix.get("fix_type", "")})
        console.print(f"[#7cf1c4]↻ Applied repair attempt {attempt}/{max_attempts}. Retrying run...[/#7cf1c4]")
        return True

    console.print("[dim]Autonomous repair could not find a valid fix for this run failure.[/dim]")
    return False


def _recent_install_skip_update(app_meta: AppMetadata, install_dir: Path, cooldown_seconds: int = 600) -> bool:
    """Skip update prompts shortly after install to avoid noisy false positives."""
    now = time.time()
    installed_at = app_meta.installed_at
    if isinstance(installed_at, (int, float)) and (now - float(installed_at) < cooldown_seconds):
        return True
    for p in (
        install_dir,
        install_dir / ".git",
        install_dir / ".git" / "HEAD",
        install_dir / "docker-compose.yml",
        install_dir / "docker-compose.yaml",
    ):
        try:
            if p.exists() and (now - p.stat().st_mtime < cooldown_seconds):
                return True
        except Exception:
            continue
    return False


def _release_tag_sort_key(tag: str) -> Optional[tuple[int, ...]]:
    raw = str(tag or "").strip()
    if not raw:
        return None
    raw = raw.removeprefix("refs/tags/")
    version_text = raw[1:] if raw.lower().startswith("v") else raw
    core = version_text.split("-", 1)[0].strip()
    if not core or not re.fullmatch(r"\d+(?:\.\d+)*", core):
        return None
    return tuple(int(part) for part in core.split("."))


def _latest_local_release_tag(install_dir: Path) -> Optional[str]:
    result = subprocess.run(
        ["git", "describe", "--tags", "--abbrev=0"],
        cwd=install_dir,
        capture_output=True,
        text=True,
        timeout=5,
    )
    if result.returncode != 0:
        return None
    tag = str(result.stdout or "").strip()
    return tag or None


def _latest_remote_release_tag(install_dir: Path) -> Optional[str]:
    result = subprocess.run(
        ["git", "ls-remote", "--tags", "--refs", "origin"],
        cwd=install_dir,
        capture_output=True,
        text=True,
        timeout=10,
    )
    if result.returncode != 0:
        return None

    latest_tag = None
    latest_key = None
    for line in (result.stdout or "").splitlines():
        parts = line.strip().split()
        if len(parts) != 2:
            continue
        ref = parts[1]
        if not ref.startswith("refs/tags/"):
            continue
        tag = ref.removeprefix("refs/tags/")
        sort_key = _release_tag_sort_key(tag)
        if sort_key is None:
            continue
        if "-" in tag:
            continue
        if latest_key is None or sort_key > latest_key:
            latest_key = sort_key
            latest_tag = tag
    return latest_tag


def _has_newer_openclaw_release(install_dir: Path) -> bool:
    current_tag = _latest_local_release_tag(install_dir)
    latest_tag = _latest_remote_release_tag(install_dir)
    if not current_tag or not latest_tag:
        return False
    current_key = _release_tag_sort_key(current_tag)
    latest_key = _release_tag_sort_key(latest_tag)
    if current_key is None or latest_key is None:
        return False
    return latest_key > current_key


def _should_check_runtime_updates(run_args: List[str]) -> bool:
    if not sys.stdin.isatty():
        return False
    if _is_status_like_command(run_args or []):
        return False
    return True


def _is_repo_behind_upstream(install_dir: Path) -> bool:
    """True only when local branch is behind its configured upstream."""
    upstream = subprocess.run(
        ["git", "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
        cwd=install_dir,
        capture_output=True,
        text=True,
        timeout=5,
    )
    if upstream.returncode != 0 or not upstream.stdout.strip():
        return False

    fetch = subprocess.run(
        ["git", "fetch", "--prune", "--quiet"],
        cwd=install_dir,
        capture_output=True,
        text=True,
        timeout=12,
    )
    if fetch.returncode != 0:
        return False

    counts = subprocess.run(
        ["git", "rev-list", "--left-right", "--count", "HEAD...@{u}"],
        cwd=install_dir,
        capture_output=True,
        text=True,
        timeout=5,
    )
    if counts.returncode != 0:
        return False
    parts = counts.stdout.strip().split()
    if len(parts) != 2 or not all(p.isdigit() for p in parts):
        return False
    behind = int(parts[1])
    return behind > 0


def _pick_interactive_service(
    services_data: dict, services: list, extra_args: list
) -> str:
    """
    Intelligently choose which Docker Compose service to run interactively.

    Rules:
    1. If there's only one service, use it.
    2. If extra args are provided (e.g. `onboard`, `setup`), prefer a CLI
       service (one with an explicit entrypoint and no ports) since the args
       are subcommands.
    3. For platform repos (5+ services), suggest background mode.
    4. Otherwise ask the user with descriptions of each service.
    """
    if len(services) == 1:
        return services[0]

    # Platform detection: if there are many services, this is likely a platform
    if len(services) >= 5 and not extra_args:
        console.print(Panel(
            f"[bold yellow]🏗️  Platform Detected ({len(services)} services)[/bold yellow]\n"
            "This application has many services and is best run in background mode.\n"
            "Use [bold]armorer run <agent> --mode background[/bold] for full platform startup.",
            border_style="yellow", expand=False
        ))

    # Classify services into CLI-like vs server-like
    cli_services = []
    server_services = []
    for svc_name in services:
        svc_cfg = services_data.get(svc_name, {})
        has_entrypoint = bool(svc_cfg.get("entrypoint"))
        has_ports = bool(svc_cfg.get("ports"))
        has_tty = svc_cfg.get("tty", False) or svc_cfg.get("stdin_open", False)
        if has_entrypoint and (has_tty or not has_ports):
            cli_services.append(svc_name)
        else:
            server_services.append(svc_name)

    # If the user passed subcommand args, auto-select the CLI service
    if extra_args and cli_services:
        svc = cli_services[0]
        console.print(f"[dim]Auto-selected [bold]{svc}[/bold] for subcommand '{' '.join(extra_args)}'[/dim]")
        return svc

    # Build descriptive choices
    ordered = cli_services + server_services
    choice_labels = []
    for svc_name in ordered:
        svc_cfg = services_data.get(svc_name, {})
        # Build a short description from image/ports
        parts = []
        image = svc_cfg.get("image", "")
        if image:
            parts.append(f"image: {image.split('/')[-1]}")
        ports = svc_cfg.get("ports", [])
        if ports:
            port_strs = [str(p).split(":")[-1] if ":" in str(p) else str(p) for p in ports[:3]]
            parts.append(f"ports: {', '.join(port_strs)}")
        if svc_cfg.get("entrypoint"):
            parts.append("CLI")
        desc = ", ".join(parts) if parts else "service"
        choice_labels.append({"name": f"{svc_name}  ·  {desc}", "value": svc_name})

    choice = _ui_select("Which service to run interactively?", choices=choice_labels)
    if not choice:
        raise typer.Exit()
    return str(choice)


def _match_run_command(run_commands: List[Dict[str, Any]], extra_args: List[str]) -> Optional[Dict[str, Any]]:
    """Return the best matching cached run command for the provided args."""
    if not extra_args:
        return None
    joined = " ".join(extra_args).strip().lower()
    first = str(extra_args[0]).strip().lower()
    for cmd in run_commands:
        command = str(cmd.get("command", "")).strip().lower()
        label = str(cmd.get("label", "")).strip().lower()
        if command == joined or command == first or label == joined:
            return cmd
    return None


def _is_status_like_command(run_args: List[str]) -> bool:
    tokens = [str(arg).strip().lower() for arg in (run_args or []) if str(arg).strip()]
    if not tokens:
        return False
    if tokens[0] in {"status", "doctor", "health", "probe"}:
        return True
    if len(tokens) >= 2 and tokens[0] in {"gateway", "channels"} and tokens[1] in {"status", "probe"}:
        return True
    return False


def _compose_service_is_running(install_dir: Path, service_name: str) -> bool:
    result = subprocess.run(
        ["docker", "compose", "ps", "--status", "running", "-q", service_name],
        cwd=install_dir,
        capture_output=True,
        text=True,
    )
    return bool(result.stdout.strip())


def _resolve_exec_delegate_service(
    install_dir: Path,
    services_data: Dict[str, Any],
    service_name: str,
    run_args: List[str],
) -> Optional[Dict[str, Any]]:
    if not _is_status_like_command(run_args):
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
    if not _compose_service_is_running(install_dir, delegate):
        return None
    return {
        "service": delegate,
        "command": [str(token) for token in entrypoint] + list(run_args),
    }


def _run_compose_service_command(
    install_dir: Path,
    services_data: Dict[str, Any],
    service_name: str,
    run_args: List[str],
    run_env: Dict[str, str],
    *,
    label: str,
) -> subprocess.CompletedProcess:
    built = build_compose_service_command(
        install_dir,
        services_data,
        service_name,
        run_args,
        use_service_ports=True,
    )
    console.print(f"\n[#7cf1c4]▶ {label}: {' '.join(built['cmd'])}[/#7cf1c4]")
    return subprocess.run(
        built["cmd"],
        cwd=install_dir,
        env=run_env,
        stdin=sys.stdin,
        stdout=sys.stdout,
        stderr=sys.stderr,
    )


def _playbook_run_commands(spec: Any) -> List[Dict[str, Any]]:
    if not spec or not getattr(spec, "run_commands", None):
        return []
    return [
        {
            "label": c.label,
            "service": c.service,
            "command": c.command,
            "category": c.category or "run",
            "description": c.description or "",
        }
        for c in spec.run_commands
        if c.command and c.service
    ]


def _armorer_managed_run_commands(app_meta: AppMetadata) -> List[Dict[str, Any]]:
    agent_id = (app_meta.agent_id or _infer_agent_id(app_meta.name)).strip().lower()
    if agent_id != "openclaw":
        return []
    return [
        {
            "label": "Armorer Config",
            "service": "armorer",
            "command": "armorer-configure",
            "category": "setup",
            "description": "Recommended: configure models, channels, skills, and secrets through Armorer.",
            "armorer_action": "app_configure",
        }
    ]


def _merge_run_commands(app_meta: AppMetadata, playbook_commands: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    merged: List[Dict[str, Any]] = []
    seen: set[tuple[str, str, str]] = set()
    for cmd in _armorer_managed_run_commands(app_meta) + list(playbook_commands or []):
        if not isinstance(cmd, dict):
            continue
        normalized = dict(cmd)
        agent_id = (app_meta.agent_id or _infer_agent_id(app_meta.name)).strip().lower()
        if (
            agent_id == "openclaw"
            and str(normalized.get("service") or "").strip() == "openclaw-cli"
            and str(normalized.get("command") or "").strip() == "configure"
        ):
            normalized["label"] = "OpenClaw Config"
            normalized["description"] = "OpenClaw's own in-container configuration flow."
        key = (
            str(normalized.get("armorer_action") or "").strip().lower(),
            str(normalized.get("service") or "").strip().lower(),
            str(normalized.get("command") or "").strip().lower(),
        )
        if key in seen:
            continue
        seen.add(key)
        merged.append(normalized)
    return merged


def _dispatch_special_run_command(cmd_data: Dict[str, Any], agent: str) -> bool:
    action = str(cmd_data.get("armorer_action") or "").strip().lower()
    if action == "app_configure":
        _app_configure_impl(agent)
        return True
    return False


def _resolve_openclaw_gateway_action(
    ctx: typer.Context,
    registry: AppRegistry,
    app_meta: AppMetadata,
    agent: str,
    install_dir: Path,
    command_label: str,
    run_args: List[str],
) -> Optional[Dict[str, Any]]:
    if (app_meta.agent_id or _infer_agent_id(agent)) != "openclaw":
        return None
    if not run_args or run_args[0] != "gateway":
        return None

    del ctx, registry, command_label
    is_running = _compose_service_is_running(install_dir, "openclaw-gateway")
    cmd = ["docker", "compose", "stop", "openclaw-gateway"] if is_running else ["docker", "compose", "up", "-d", "openclaw-gateway"]
    action = "Stopping" if is_running else "Starting"
    result = subprocess.run(
        cmd,
        cwd=install_dir,
        capture_output=not sys.stdin.isatty(),
        text=True,
    )
    if result.returncode != 0:
        detail = ((result.stderr or "").strip() or (result.stdout or "").strip() or "unknown error")
        console.print(f"[red]{action} OpenClaw gateway failed: {detail}[/red]")
        raise typer.Exit(result.returncode or 1)

    state_text = "stopped" if is_running else "running"
    console.print(f"[green]OpenClaw gateway is now {state_text}.[/green]")
    return {"handled": True}


def _reconcile_openclaw_channels_on_run(app_meta: AppMetadata, install_dir: Path, run_args: Optional[List[str]] = None) -> None:
    if (app_meta.agent_id or app_meta.name) != "openclaw":
        return
    tokens = [str(arg).strip().lower() for arg in (run_args or []) if str(arg).strip()]
    if tokens[:1] == ["gateway"]:
        return
    if _is_status_like_command(run_args or []):
        return
    enabled_channels = list(getattr(app_meta, "channels_enabled", []) or [])
    if not enabled_channels:
        state = getattr(app_meta, "app_config_state", {}) if isinstance(getattr(app_meta, "app_config_state", {}), dict) else {}
        enabled_channels = [str(v) for v in state.get("enabled_channels", []) if str(v).strip()]
    if not enabled_channels:
        return

    cfg = ConfigManager(env_path=str(install_dir / ".env"))
    secrets_map: Dict[str, str] = {}
    channel_keys = {
        "telegram": ["TELEGRAM_BOT_TOKEN"],
        "discord": ["DISCORD_BOT_TOKEN"],
        "slack": ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"],
    }
    for channel in enabled_channels:
        for key_name in channel_keys.get(channel, []):
            value = cfg.get_scoped_secret(app_meta.name, key_name) or ""
            if value:
                secrets_map[key_name] = value

    bind_result = bind_openclaw_channels(install_dir, enabled_channels, secrets_map)
    channels_to_verify = list(bind_result.get("bound_channels", []) or [])
    verify_result = verify_openclaw_channels(install_dir, channels_to_verify) if channels_to_verify else {"statuses": {}, "warnings": []}
    for warning in list(bind_result.get("warnings", [])) + list(verify_result.get("warnings", [])):
        console.print(f"[yellow]{warning}[/yellow]")


@app.command(context_settings={"allow_extra_args": True, "ignore_unknown_options": True})
def run(ctx: typer.Context, agent: str, change: bool = False, mode: Optional[str] = None):
    load_dotenv(override=True); _check_notifications()
    config_manager = ConfigManager()
    registry = AppRegistry()
    app_meta = registry.get_app(agent)
    if not app_meta:
        matches = _instances_for_agent(registry, agent)
        if len(matches) == 1:
            app_meta = matches[0]
        elif len(matches) > 1:
            if sys.stdin.isatty():
                selected = _ui_select(
                    f"Multiple '{_infer_agent_id(agent)}' instances found. Select one:",
                    choices=[m.name for m in matches],
                )
                if not selected:
                    raise typer.Exit()
                app_meta = registry.get_app(selected)
            else:
                names = ", ".join(m.name for m in matches)
                console.print(f"[red]Error: Multiple instances found for '{agent}': {names}. Use an alias.[/red]")
                raise typer.Exit(1)
        if not app_meta:
            console.print(f"[red]Error: Agent '{agent}' not found.[/red]  Run [bold]armorer list[/bold] to see installed agents.")
            raise typer.Exit(1)
    _maybe_onboard_proactive_security(config_manager, f"run {app_meta.name}", target_agent=app_meta.name)
    known_spec = resolve_playbook(agent) or resolve_playbook(str(app_meta.install_path))
    playbook_commands = _merge_run_commands(app_meta, _playbook_run_commands(known_spec))
    if playbook_commands and app_meta.run_commands != playbook_commands:
        app_meta.run_commands = playbook_commands
        registry.add_app(app_meta)

    install_dir = _resolve_install_path(app_meta.install_path)
    run_args = list(ctx.args or [])
    _ensure_runtime_path_env_defaults(install_dir)
    if not _is_status_like_command(run_args):
        _ensure_runtime_local_images(install_dir)
    if not install_dir.exists():
        console.print(f"[red]Error: Install path no longer exists:[/red] {install_dir}")
        console.print("[dim]The agent may have been moved or deleted. You can uninstall and reinstall it.[/dim]")
        raise typer.Exit(1)
    _reconcile_openclaw_channels_on_run(app_meta, install_dir, run_args)

    # Check for updates (if git repo with upstream tracking)
    if (install_dir / ".git").exists() and _should_check_runtime_updates(run_args):
        update_available = False
        try:
            if not _recent_install_skip_update(app_meta, install_dir):
                with console.status("[bold #7cf1c4]Checking for agent updates..."):
                    agent_id = (app_meta.agent_id or _infer_agent_id(app_meta.name)).strip().lower()
                    if agent_id == "openclaw":
                        update_available = _has_newer_openclaw_release(install_dir)
                    else:
                        update_available = _is_repo_behind_upstream(install_dir)
        except Exception:
            pass

        if update_available:
            console.print("\n[bold yellow]✨ New version available![/bold yellow]")
            if not sys.stdin.isatty():
                console.print("[dim]Skipping update prompt in non-interactive mode.[/dim]")
            elif _ui_confirm(f"Would you like to update {app_meta.name} now?", default=True):
                console.print(f"[#7cf1c4]Updating {app_meta.name}...[/#7cf1c4]")
                subprocess.run(["git", "pull", "--ff-only"], cwd=install_dir)
                console.print("[green]✓ Updated successfully.[/green]\n")

    compose_file = install_dir / "docker-compose.yml"
    if not compose_file.exists() and not (install_dir / "docker-compose.yaml").exists():
        console.print(f"[red]Error: No docker-compose file found in:[/red] {install_dir}")
        raise typer.Exit(1)
    import yaml
    with open(compose_file if compose_file.exists() else (install_dir / "docker-compose.yaml")) as f:
        compose_data = yaml.safe_load(f) or {}
    services_data = compose_data.get("services", {})
    services = list(services_data.keys())
    if not services:
        console.print("[red]Error: No services found in docker-compose file.[/red]")
        raise typer.Exit(1)

    if ctx.args and not mode and not change:
        cmd_data = _match_run_command(app_meta.run_commands or [], ctx.args)
        if cmd_data:
            if _dispatch_special_run_command(cmd_data, app_meta.name):
                return
            service_name = cmd_data.get("service")
            run_args = cmd_data.get("command", "").split()
            command_label = cmd_data.get("label", "")
            console.print(
                f"[dim]Bypassing interactive menu and running shortcut for provided args: {' '.join(ctx.args)}[/dim]"
            )
        else:
            service_name = _pick_interactive_service(services_data, services, ctx.args)
            run_args = ctx.args
            command_label = "custom"
            console.print(
                f"[dim]Bypassing interactive menu and running custom command: {' '.join(ctx.args)}[/dim]"
            )

        gateway_resolution = _resolve_openclaw_gateway_action(
            ctx, registry, app_meta, agent, install_dir, command_label, run_args
        )
        if gateway_resolution:
            if gateway_resolution.get("handled"):
                return
            run_args = gateway_resolution.get("run_args", run_args)
            command_label = gateway_resolution.get("command_label", command_label)

        if not _is_status_like_command(run_args):
            _prefill_from_vault_checklist(agent, install_dir, command_label, run_args)
        run_env = _build_runtime_env(install_dir)
        _run_compose_service_command(
            install_dir,
            services_data,
            service_name,
            run_args,
            run_env,
            label="Armorer Running Direct",
        )
        return

    # Use provided mode if any, else use saved preference, else ask
    run_mode = mode or (None if change else app_meta.run_preference)
    
    if not run_mode:
        # Smart detection based on cached knowledge
        choices = []
        default_choice = None
        ui_width = max(60, min(console.width - 6, 108))
        
        onboarding_value = None
        recommended_value = None
        choice_to_command: Dict[str, Dict[str, Any]] = {}
        # 1. If we have verified run commands (e.g. "Setup Wizard", "Onboard"), offer them
        if app_meta.run_commands:
            last_section = None
            for raw_cmd in _ordered_run_commands_for_menu(app_meta, app_meta.run_commands):
                cmd = _decorate_run_command_for_menu(app_meta, install_dir, raw_cmd)
                label = str(cmd.get("label", ""))
                desc = _describe_run_command(cmd)
                choice_value = f"run::{label}"
                label_l = label.lower()
                tag = "setup" if any(k in label_l for k in ("setup", "onboard", "configure", "init")) else "run"
                section = _run_command_menu_section(app_meta, cmd)
                if section != last_section:
                    choices.append(_menu_section_separator(section))
                    last_section = section
                choice_title = _format_action_choice_title(label, desc, tag=tag, width=ui_width)
                choices.append({"name": choice_title, "value": choice_value})
                choice_to_command[choice_value] = cmd
                if "onboard" in label.lower() and onboarding_value is None:
                    onboarding_value = choice_value
                if str(cmd.get("armorer_action") or "").strip().lower() == "app_configure" and recommended_value is None:
                    recommended_value = choice_value
            choices.append(_menu_section_separator("Other"))

        # Always provide explicit utility actions
        choices.extend(
            [
                {
                    "name": _format_action_choice_title(
                        "Custom command",
                        "Pick service and run any command manually.",
                        tag="custom",
                        width=ui_width,
                    ),
                    "value": "action::custom",
                },
                {
                    "name": _format_action_choice_title(
                        "Stop services",
                        "Stop running services for this installation.",
                        tag="control",
                        width=ui_width,
                    ),
                    "value": "action::stop",
                },
            ]
        )
        
        # Determine default
        default_choice = "action::custom"
        if onboarding_value:
            default_choice = onboarding_value
        elif recommended_value:
            default_choice = recommended_value

        console.print(f"\n[dim]Tip: You can also run custom commands directly: [bold]armorer run {agent} -- <command>[/bold][/dim]")
        recommended_cmd = choice_to_command.get(default_choice, {}) if str(default_choice).startswith("run::") else {}
        if recommended_cmd:
            recommended_desc = _describe_run_command(recommended_cmd) or "Recommended action."
            console.print(f"[dim]Recommended: [bold]{recommended_cmd.get('label', 'Action')}[/bold] · {recommended_desc}[/dim]")

        mode_choice = _ui_select(
            f"Select action for {agent}:",
            choices=choices,
            default=default_choice,
        )
        
        if not mode_choice: raise typer.Exit()
        
        if str(mode_choice).startswith("run::"):
            # Execute cached command directly
            cmd_data = choice_to_command.get(str(mode_choice))
            if not cmd_data:
                cmd_label = str(mode_choice).replace("run::", "", 1)
                cmd_data = next(c for c in app_meta.run_commands if c.get("label") == cmd_label)
            if _dispatch_special_run_command(cmd_data, app_meta.name):
                return
            
            service_name = cmd_data.get("service")
            run_args = cmd_data.get("command", "").split()

            gateway_resolution = _resolve_openclaw_gateway_action(
                ctx, registry, app_meta, agent, install_dir, cmd_data.get("label", ""), run_args
            )
            if gateway_resolution:
                if gateway_resolution.get("handled"):
                    return
                run_args = gateway_resolution.get("run_args", run_args)
            
            _prefill_from_vault_checklist(agent, install_dir, cmd_data.get("label", ""), run_args)
            run_env = _build_runtime_env(install_dir)

            _run_compose_service_command(
                install_dir,
                services_data,
                service_name,
                run_args,
                run_env,
                label="Armorer Running Shortcut",
            )
            return # Exit after running shortcut

        if mode_choice == "action::custom":
            run_mode = "interactive"
        elif mode_choice == "action::stop":
            subprocess.run(["docker", "compose", "down"], cwd=install_dir)
            return
        else:
            run_mode = "interactive"
        
        if _ui_confirm("Remember preference?", default=False):
            app_meta.run_preference = run_mode
            registry.add_app(app_meta)
    
    repair_budget = 3
    _apply_learned_repairs_before_run(agent, install_dir)
    known_spec = resolve_playbook(agent) or resolve_playbook(str(app_meta.install_path))
    while True:
        if run_mode == "background" or run_mode == "headless":
            # If in Docker, we need to translate relative volume paths back to host paths
            run_env = os.environ.copy()
            if os.path.exists('/.dockerenv'):
                # Load .env and translate paths
                from dotenv import dotenv_values
                env_vars = dotenv_values(install_dir / ".env")
                for key, val in env_vars.items():
                    if val and (val.startswith("/") or val.startswith("./") or val.startswith("../")):
                        # It's a path, translate it to host perspective
                        abs_p = (install_dir / val).resolve()
                        host_p = _resolve_install_path(str(abs_p), to_host=True)
                        run_env[key] = str(host_p)

            up_cmd = ["docker", "compose", "up", "-d"]
            if known_spec and known_spec.startup_services:
                up_cmd.extend(known_spec.startup_services)
            try:
                result = subprocess.run(
                    up_cmd,
                    cwd=install_dir,
                    env=run_env,
                    capture_output=True,
                    text=True,
                    timeout=120,
                )
            except subprocess.TimeoutExpired:
                # Some compose projects can wait on long health/migration chains.
                # If core services are already running, continue to stabilization checks.
                result = subprocess.CompletedProcess(up_cmd, 0, "", "compose up timed out after 120s")
            if result.returncode != 0 and "no service selected" in ((result.stderr or "") + "\n" + (result.stdout or "")).lower():
                profiles = _collect_compose_profiles(install_dir)
                if profiles:
                    profile_cmd = ["docker", "compose"]
                    for prof in profiles:
                        profile_cmd.extend(["--profile", prof])
                    profile_cmd.extend(["up", "-d"])
                    if known_spec and known_spec.startup_services:
                        profile_cmd.extend(known_spec.startup_services)
                    try:
                        result = subprocess.run(
                            profile_cmd,
                            cwd=install_dir,
                            env=run_env,
                            capture_output=True,
                            text=True,
                            timeout=120,
                        )
                    except subprocess.TimeoutExpired:
                        result = subprocess.CompletedProcess(profile_cmd, 0, "", "compose up with profiles timed out after 120s")
                    if result.returncode == 0:
                        console.print(f"[dim]Started with compose profiles: {', '.join(profiles)}[/dim]")
            if result.returncode == 0:
                if _is_profile_only_compose(install_dir):
                    console.print(
                        Panel(
                            f"Agent [bold]{agent}[/bold] is ready (profile-only compose; run on-demand commands).",
                            border_style="green",
                        )
                    )
                    break
                instability = None
                # Give services a small stabilization window before declaring success
                for _ in range(4):
                    instability = _detect_stack_instability(install_dir)
                    if not instability:
                        break
                    time.sleep(3)
                if not instability:
                    console.print(Panel(f"Agent [bold]{agent}[/bold] active in background.", border_style="green"))
                    break
                console.print(f"[yellow]Runtime instability detected:[/yellow]\n{instability}")
            else:
                console.print("[yellow]docker compose up failed:[/yellow]")
                _print_plain_process_details((result.stderr or "").strip()[:300])

            if repair_budget > 0 and _attempt_agentic_run_repair(
                agent=agent,
                service_name=agent,
                install_dir=install_dir,
                extra_args=ctx.args,
                mode="background",
                max_attempts=1,
            ):
                repair_budget -= 1
                continue
            raise typer.Exit(result.returncode if result.returncode != 0 else 1)
        else:
            # 1. Offer cached shortcuts if available
            if app_meta.run_commands:
                console.print(Panel(
                    "[bold #7cf1c4]🚀 Command Shortcuts[/bold #7cf1c4]\n"
                    "Armorer found these pre-defined commands for this agent.",
                    border_style="#2f7d5a", expand=False
                ))
                
                shortcut_labels = [c.get("label") for c in app_meta.run_commands]
                default_shortcut = next((lbl for lbl in shortcut_labels if isinstance(lbl, str) and "onboard" in lbl.lower()), None)
                shortcut_choices = shortcut_labels + [Separator(), "Run custom command / Pick service", "Back"]
                sc_choice = _ui_select("Select an action:", choices=shortcut_choices, default=default_shortcut)
                
                if not sc_choice or sc_choice == "Back": return
                
                if sc_choice != "Run custom command / Pick service":
                    cmd_data = next(c for c in app_meta.run_commands if c.get("label") == sc_choice)
                    if _dispatch_special_run_command(cmd_data, app_meta.name):
                        return
                    service_name = cmd_data.get("service")
                    # Replace command if arguments provided, or use cached
                    run_args = ctx.args if ctx.args else cmd_data.get("command", "").split()

                    gateway_resolution = _resolve_openclaw_gateway_action(
                        ctx, registry, app_meta, agent, install_dir, cmd_data.get("label", ""), run_args
                    )
                    if gateway_resolution:
                        if gateway_resolution.get("handled"):
                            return
                        run_args = gateway_resolution.get("run_args", run_args)

                    if not _is_status_like_command(run_args):
                        _prefill_from_vault_checklist(agent, install_dir, cmd_data.get("label", ""), run_args)
                    run_env = _build_runtime_env(install_dir)
                    
                    # Execute the shortcut
                    _run_compose_service_command(
                        install_dir,
                        services_data,
                        service_name,
                        run_args,
                        run_env,
                        label="Armorer Running Shortcut",
                    )
                    return

            # 2. Standard interactive flow (if no shortcut selected)
            service_name = _pick_interactive_service(services_data, services, ctx.args)

            # Stop any background containers first to avoid port conflicts
            running = subprocess.run(
                ["docker", "compose", "ps", "-q"],
                cwd=install_dir, capture_output=True, text=True,
            )
            if running.stdout.strip():
                console.print("[dim]Stopping background services to free ports...[/dim]")
                subprocess.run(["docker", "compose", "down"], cwd=install_dir,
                               capture_output=True)

            if not _is_status_like_command(list(ctx.args or [])):
                _prefill_from_vault_checklist(agent, install_dir, "custom", ctx.args)
            run_env = _build_runtime_env(install_dir)
            result = _run_compose_service_command(
                install_dir,
                services_data,
                service_name,
                ctx.args,
                run_env,
                label="Armorer Running Interactive",
            )
            if result.returncode == 0:
                break
            
            # Check for user interrupt (Ctrl+C) or SIGKILL
            if result.returncode in (130, 137):
                console.print("\n[yellow]○ Run interrupted by user.[/yellow]")
                raise typer.Exit(0)

        # If we reach here, the container exited with an error
        if repair_budget > 0 and _attempt_agentic_run_repair(
            agent=agent,
            service_name=service_name if 'service_name' in locals() else "app",
            install_dir=install_dir,
            extra_args=ctx.args,
            mode="interactive",
            max_attempts=1,
        ):
            repair_budget -= 1
            continue
        raise typer.Exit(result.returncode)


@app.command()
def scan(agent: str):
    """Perform a deep security audit on an installed agent."""
    registry = AppRegistry()
    app_meta = registry.get_app(agent)
    if not app_meta:
        console.print(f"[red]Error: Agent '{agent}' not found.[/red]")
        raise typer.Exit(1)
        
    from armorer.scanner import VulnerabilityScanner
    install_dir = _resolve_install_path(app_meta.install_path)
    scanner = VulnerabilityScanner(target_dir=str(install_dir))
    
    with console.status(f"[bold #7cf1c4]🛡️  Scanning {agent}..."):
        result = scanner.scan()
    
    scanner.render_report(result, agent)

@app.command()
def install(
    ctx: typer.Context,
    agent: str,
    yes: bool = False,
    skip_scan: bool = False,
    alias: Optional[str] = typer.Option(None, "--alias", "-a", help="Instance alias for this installation."),
    use: Optional[str] = typer.Option(None, "--use", help="Run an existing instance alias instead of installing."),
):
    os.environ["BYPASS_TOOL_CONSENT"] = "true"
    load_dotenv(override=True)
    _check_notifications()
    _print_logo()
    config_manager = ConfigManager()

    from armorer.scanner import VulnerabilityScanner
    from armorer.installers.dynamic import DynamicInstaller

    registry = AppRegistry()
    agent_id = _infer_agent_id(agent)
    if use:
        existing = registry.get_app(use)
        if not existing:
            console.print(f"[red]Error: Alias '{use}' not found.[/red]")
            raise typer.Exit(1)
        if yes or not sys.stdin.isatty():
            run(ctx, use, mode="background")
        else:
            run(ctx, use)
        return

    existing_instances = _instances_for_agent(registry, agent)
    instance_name = (alias or "").strip() if alias else ""
    if instance_name and registry.get_app(instance_name):
        console.print(f"[red]Error: Alias '{instance_name}' already exists.[/red]")
        raise typer.Exit(1)

    if existing_instances and not instance_name:
        default_alias = _next_instance_alias(registry, agent_id)
        interactive = (not yes) and sys.stdin.isatty()
        if interactive:
            choices = [
                "Run existing instance",
                "Install new instance",
            ]
            action = _ui_select(
                f"An instance of '{agent_id}' already exists. What do you want to do?",
                choices=choices,
                default="Run existing instance",
            )
            if action == "Run existing instance":
                pick_choices = [app.name for app in existing_instances]
                selected = _ui_select("Select instance to run:", choices=pick_choices, default=pick_choices[0])
                if selected:
                    run(ctx, selected)
                return

            proposed = _ui_text("Alias for new instance:", default=default_alias)
            instance_name = (proposed or default_alias).strip()
            if registry.get_app(instance_name):
                console.print(f"[red]Error: Alias '{instance_name}' already exists.[/red]")
                raise typer.Exit(1)
        else:
            instance_name = default_alias
            console.print(f"[dim]Existing '{agent_id}' instance detected. Using alias '{instance_name}'.[/dim]")

    if not instance_name:
        instance_name = agent_id or agent

    # Security scan (Interactive or via Flag)
    scan_result = None
    should_scan = not skip_scan
    
    if not yes and not skip_scan:
        should_scan = _ui_confirm("Perform a security scan before installing?", default=True)
    
    if should_scan:
        with console.status("[bold #7cf1c4]🛡️  Scanning for vulnerabilities..."):
            scanner = VulnerabilityScanner()
            scan_result = scanner.scan()
        
        if scan_result and scan_result.issues:
            scanner.render_report(scan_result, agent)
            if not yes:
                if not _ui_confirm("Vulnerabilities found. Do you still want to proceed?", default=False):
                    raise typer.Exit()

    # Default profile for agentic installation
    # We default to OPEN network (to fetch images/docs) and SCOPED filesystem (safe default)
    # The user confirms the final plan anyway.
    profile = RiskProfile(
        name="AGENTIC_DEFAULT",
        description="Standard profile for assisted installation",
        network_policy=NetworkPolicy.OPEN,
        filesystem_policy=FilesystemPolicy.SCOPED,
    )

    # Run installer (it shows its own step-by-step UI)
    installer = DynamicInstaller(
        app_name=agent,
        profile=profile,
        mount_paths=[os.getcwd()],
        options={"confirm": not yes, "run_after_install": True, "instance_name": instance_name},
    )
    installer.install()
    app_name = installer.instance_name

    if not yes and _infer_agent_id(agent) == "openclaw" and sys.stdin.isatty():
        registry = AppRegistry()
        installed_app = _resolve_registered_app(registry, app_name)
        if installed_app:
            install_dir = _resolve_install_path(installed_app.install_path)
            if install_dir.exists():
                config_state, secrets_map = _configure_openclaw_instance(installed_app, install_dir)
                bind_channels = secrets_map.pop("__ARMORER_BIND_CHANNELS__", "true").lower() == "true"
                result = apply_openclaw_config(
                    installed_app.name,
                    config_patch=asdict(config_state),
                    secrets=secrets_map,
                    bind_channels=bind_channels,
                )
                _render_openclaw_apply_result(result)

    if not yes:
        _maybe_onboard_proactive_security(config_manager, f"install {app_name}", target_agent=app_name)

    console.print()
    console.print(Panel(
        f"[bold green]✅ {app_name}[/bold green] installed successfully!",
        border_style="green",
    ))

    # Offer to launch the agent
    if yes:
        # Installer already performed startup/stabilization when run_after_install=True.
        compose_cwd = getattr(installer, "_docker_compose_cwd", installer.install_dir)
        install_dir = _resolve_install_path(compose_cwd)
        if _is_profile_only_compose(install_dir):
            console.print(Panel(f"Agent [bold]{app_name}[/bold] is ready (profile-only compose).", border_style="green"))
        else:
            console.print(Panel(f"Agent [bold]{app_name}[/bold] is running in the background.", border_style="green"))
    else:
        if _infer_agent_id(agent) == "openclaw":
            launch = _ui_select(
                "What would you like to do next?",
                choices=[
                    "Open Armorer Chat for guided setup",
                    f"Launch {app_name} now",
                    "Nothing for now",
                ],
                default="Open Armorer Chat for guided setup",
            )
            if launch == "Open Armorer Chat for guided setup":
                _chat_command_impl()
            elif launch == f"Launch {app_name} now":
                run(ctx, app_name)
        else:
            launch = _ui_confirm(
                f"Would you like to launch {app_name} now?", default=True
            )
            if launch:
                run(ctx, app_name)

@app.command(name="list")
def list_apps():
    """Show all installed agents and their current status."""
    registry = AppRegistry()
    apps = registry.list_apps()

    if not apps:
        console.print("[yellow]No agents installed yet.[/yellow]  Run [bold]armorer install <agent>[/bold] to get started.")
        return

    # Batch-query docker for all compose projects at once
    container_statuses: dict[str, str] = {}
    try:
        result = subprocess.run(
            ["docker", "ps", "-a", "--format", "{{.Names}}\t{{.Status}}"],
            capture_output=True, text=True,
        )
        for line in result.stdout.strip().splitlines():
            if "\t" in line:
                name, status = line.split("\t", 1)
                container_statuses[name] = status
    except Exception:
        pass

    table = Table(title="🛡️  Installed Agents", border_style="#2f7d5a", show_lines=True)
    table.add_column("Alias", style="bold white", no_wrap=True)
    table.add_column("Agent", style="#7cf1c4", no_wrap=True)
    table.add_column("Status", no_wrap=True)
    table.add_column("Health", no_wrap=True)
    table.add_column("Path", style="dim")

    for app_meta in apps:
        # Determine container status by checking compose project containers
        agent_statuses = []
        agent_health = []
        for cname, cstatus in container_statuses.items():
            # docker compose names containers as <project>-<service>-<n>
            if cname.startswith(f"{app_meta.name}-") or cname == app_meta.name:
                if _is_ignorable_cli_exit(cname, cstatus):
                    continue
                agent_statuses.append(cstatus)
                lower = cstatus.lower()
                if "unhealthy" in lower:
                    agent_health.append("unhealthy")
                elif "healthy" in lower:
                    agent_health.append("healthy")
                elif "health: starting" in lower or "starting" in lower:
                    agent_health.append("starting")

        install_path = _resolve_install_path(app_meta.install_path)
        if not agent_statuses:
            # Try docker compose ps for this specific project.
            # Compose may output either:
            # 1) a single JSON array, or
            # 2) line-delimited JSON objects.
            try:
                res = subprocess.run(
                    ["docker", "compose", "ps", "--format", "json"],
                    cwd=install_path,
                    capture_output=True, text=True, timeout=5,
                )
                if res.returncode == 0 and res.stdout.strip():
                    parsed_entries = []
                    raw = res.stdout.strip()
                    try:
                        parsed = json.loads(raw)
                        if isinstance(parsed, list):
                            parsed_entries = [p for p in parsed if isinstance(p, dict)]
                        elif isinstance(parsed, dict):
                            parsed_entries = [parsed]
                    except json.JSONDecodeError:
                        for line in raw.splitlines():
                            try:
                                info = json.loads(line)
                                if isinstance(info, dict):
                                    parsed_entries.append(info)
                            except json.JSONDecodeError:
                                continue

                    for info in parsed_entries:
                        state = info.get("State", info.get("status", ""))
                        health = info.get("Health", "")
                        if state:
                            agent_statuses.append(state)
                        if isinstance(health, str) and health:
                            agent_health.append(health.lower())
            except Exception:
                pass

        if not agent_statuses:
            status_str = "[dim]○ Not running[/dim]"
        elif all("running" in s.lower() or "up" in s.lower() for s in agent_statuses):
            status_str = f"[green]● Running[/green]  [dim]({len(agent_statuses)} container{'s' if len(agent_statuses) > 1 else ''})[/dim]"
        elif any("running" in s.lower() or "up" in s.lower() for s in agent_statuses):
            running = sum(1 for s in agent_statuses if "running" in s.lower() or "up" in s.lower())
            status_str = f"[yellow]◐ Partial[/yellow]  [dim]({running}/{len(agent_statuses)} up)[/dim]"
        else:
            status_str = f"[red]○ Stopped[/red]  [dim]({len(agent_statuses)} container{'s' if len(agent_statuses) > 1 else ''})[/dim]"

        running_count = sum(1 for s in agent_statuses if "running" in s.lower() or "up" in s.lower())
        if not agent_statuses:
            health_str = "[dim]-[/dim]"
        elif any("unhealthy" in h for h in agent_health):
            health_str = "[red]Unhealthy[/red]"
        elif any("starting" in h for h in agent_health):
            health_str = "[yellow]Starting[/yellow]"
        elif running_count == 0:
            health_str = "[red]Down[/red]"
        elif running_count < len(agent_statuses):
            health_str = "[yellow]Degraded[/yellow]"
        elif any("healthy" in h for h in agent_health):
            health_str = "[green]Healthy[/green]"
        else:
            health_str = "[green]Running[/green]"

        table.add_row(
            app_meta.name,
            (app_meta.agent_id or app_meta.name),
            status_str,
            health_str,
            str(install_path),
        )

    console.print()
    console.print(table)
    console.print()

@app.command()
def stop(agent: str):
    registry = AppRegistry()
    app = registry.get_app(agent)
    if not app:
        matches = _instances_for_agent(registry, agent)
        if len(matches) == 1:
            app = matches[0]
        elif len(matches) > 1 and sys.stdin.isatty():
            selected = questionary.select(
                f"Multiple '{_infer_agent_id(agent)}' instances found. Select one to stop:",
                choices=[m.name for m in matches],
            ).ask()
            if selected:
                app = registry.get_app(selected)
        if not app:
            console.print(f"[red]Error: Agent '{agent}' not found.[/red]  Run [bold]armorer list[/bold] to see installed agents.")
            raise typer.Exit(1)
    install_dir = _resolve_install_path(app.install_path)
    if not install_dir.exists():
        console.print(f"[red]Error: Install path no longer exists:[/red] {install_dir}")
        raise typer.Exit(1)
    subprocess.run(["docker", "compose", "stop"], cwd=install_dir)

@app.command()
def uninstall(
    agent: str,
    force: bool = typer.Option(False, "--force", "-f", help="Force removal even if docker compose down fails or files are missing"),
):
    registry = AppRegistry()
    app = registry.get_app(agent)
    if not app:
        matches = _instances_for_agent(registry, agent)
        if len(matches) == 1:
            app = matches[0]
        elif len(matches) > 1 and sys.stdin.isatty():
            selected = questionary.select(
                f"Multiple '{_infer_agent_id(agent)}' instances found. Select one to uninstall:",
                choices=[m.name for m in matches],
            ).ask()
            if selected:
                app = registry.get_app(selected)
        if not app:
            console.print(f"[red]Error: Agent '{agent}' not found.[/red]  Run [bold]armorer list[/bold] to see installed agents.")
            raise typer.Exit(1)

    if not force and not questionary.confirm(f"Delete {app.name} and all its data?").ask():
        return

    install_dir = _resolve_install_path(app.install_path)
    
    # 1. Attempt Graceful Shutdown
    if install_dir.exists():
        console.print(f"[dim]Stopping containers in {install_dir}...[/dim]")
        # Run visible 'down' so errors are seen
        res = subprocess.run(["docker", "compose", "down", "-v"], cwd=install_dir)
        
        if res.returncode != 0:
            console.print("[bold red]❌ 'docker compose down' failed.[/bold red]")
            if not force:
                console.print("[yellow]Aborting uninstall to prevent orphaned containers.[/yellow]")
                console.print("Run with [bold]--force[/bold] to delete files anyway and attempt forced cleanup.")
                raise typer.Exit(1)
            else:
                console.print("[yellow]⚠ Forcing uninstall despite errors...[/yellow]")

    # 2. Backup Cleanup: Find orphaned containers by label
    # Even if 'down' succeeded, we double-check to be sure nothing is left behind
    # Label key: com.docker.compose.project.working_dir or com.docker.compose.project
    # We look for containers where the working_dir label matches our install_dir
    try:
        orphans = []
        # Get all containers with labels
        ps_res = subprocess.run(
            ["docker", "ps", "-a", "--format", "{{.ID}}\t{{.Names}}\t{{.Label \"com.docker.compose.project.working_dir\"}}\t{{.Label \"com.docker.compose.project\"}}"],
            capture_output=True, text=True
        )
        
        if ps_res.returncode == 0:
            for line in ps_res.stdout.splitlines():
                parts = line.split("\t")
                if len(parts) >= 4:
                    cid, cname, working_dir, project = parts
                    # Check if it matches our install
                    # Logic 1: Exact working directory match
                    if str(install_dir) in working_dir:
                        orphans.append((cid, cname))
                    # Logic 2: Project name matches app name (fallback, clearer for known projects like 'autogpt_platform')
                    elif project == app.name or (app.agent_id.lower() == "autogpt" and project == "autogpt_platform"):
                        orphans.append((cid, cname))

        if orphans:
            console.print(f"[yellow]Found {len(orphans)} orphaned containers:[/yellow]")
            for cid, cname in orphans:
                console.print(f"  - {cname} ({cid})")
            
            if force or questionary.confirm("Remove these orphaned containers?").ask():
                ids = [o[0] for o in orphans]
                subprocess.run(["docker", "rm", "-f"] + ids, check=False)
                console.print("[green]✓ Orphaned containers removed.[/green]")

    except Exception as e:
        console.print(f"[yellow]⚠ Warning: Backup cleanup failed: {e}[/yellow]")

    # 3. Delete Files
    if install_dir.exists():
        shutil.rmtree(install_dir, ignore_errors=True)
        console.print(f"[dim]Removed {install_dir}[/dim]")

    # 4. Remove from Registry
    registry.remove_app(app.name)
    console.print(f"[green]✓ {app.name} uninstalled successfully.[/green]")


@app.command()
def cleanup(
    pattern: str = typer.Argument(..., help="Search term (container name, project label, or working directory)"),
    force: bool = typer.Option(False, "--force", "-f", help="Force removal"),
):
    """Find and remove orphaned containers matching a pattern."""
    console.print(f"[dim]Searching for containers matching '{pattern}'...[/dim]")
    
    try:
        orphans = []
        # Get all containers with labels
        ps_res = subprocess.run(
            ["docker", "ps", "-a", "--format", "{{.ID}}\t{{.Names}}\t{{.Label \"com.docker.compose.project.working_dir\"}}\t{{.Label \"com.docker.compose.project\"}}"],
            capture_output=True, text=True
        )
        
        if ps_res.returncode == 0:
            for line in ps_res.stdout.splitlines():
                parts = line.split("\t")
                if len(parts) >= 4:
                    cid, cname, working_dir, project = parts
                    
                    # Check if it matches pattern
                    if (pattern.lower() in cname.lower() or 
                        pattern.lower() in project.lower() or 
                        pattern.lower() in working_dir.lower()):
                        orphans.append((cid, cname, project))

        if not orphans:
            console.print(f"[yellow]No containers found matching '{pattern}'[/yellow]")
            return

        console.print(f"[yellow]Found {len(orphans)} matching containers:[/yellow]")
        for cid, cname, project in orphans:
            p_label = f" [dim](project: {project})[/dim]" if project else ""
            console.print(f"  - {cname} ({cid}){p_label}")
        
        if force or questionary.confirm("Remove these containers?").ask():
            ids = [o[0] for o in orphans]
            subprocess.run(["docker", "rm", "-f"] + ids, check=False)
            console.print("[green]✓ Containers removed.[/green]")

    except Exception as e:
        console.print(f"[red]Error during cleanup: {e}[/red]")
        raise typer.Exit(1)


@app.command()
def config():

    """Manage Armorer configuration and model settings."""
    _print_logo()
    config_manager = ConfigManager()
    guard = _user_guard(config_manager)
    proactive = _guard_proactive_settings(guard)
    telegram_ready = bool(config_manager.get_armorer_telegram_bot_token()) and bool(
        proactive.get("telegram_alert_chat_id") or proactive.get("telegram_admin_chat_ids")
    )
    proactive_enabled = bool(proactive.get("proactive_security_enabled", False))
    proactive_prompted = bool(proactive.get("proactive_security_prompted", False))

    console.print(
        Panel(
            "If Armorer is managing agents for you, [bold]Telegram is the recommended proactive security channel[/bold].\n"
            "It gives you out-of-band alerts and a safer operator path for approvals and interventions.",
            border_style="#2f7d5a",
            expand=False,
        )
    )

    if not telegram_ready:
        console.print(
            Panel(
                "[bold]Telegram is not configured yet.[/bold]\n"
                "Armorer recommends setting it up now so alerts and guarded approvals have an out-of-band path.",
                title="Recommended Setup",
                border_style="#2f7d5a",
                expand=False,
            )
        )
        if _ui_confirm("Start Telegram setup now?", default=True):
            _configure_armorer_telegram(config_manager)
            proactive = _proactive_settings(config_manager)
            telegram_ready = bool(config_manager.get_armorer_telegram_bot_token()) and bool(
                proactive.get("telegram_alert_chat_id") or proactive.get("telegram_admin_chat_ids")
            )
    
    while True:
        choices = [
            "Change Model",
            "Update API Keys",
            f"Configure Telegram ({'Configured' if telegram_ready else 'Recommended'})",
            "View Current Config",
            "Back",
        ]
        choice = questionary.select("Settings:", choices=choices).ask()
        if not choice or choice == "Back": break
        
        if choice == "Change Model":
            provider = questionary.select("Select Provider:", choices=["openai", "anthropic", "gemini", "bedrock", "openrouter", "ollama"]).ask()
            if not provider:
                continue
            config_manager.set_key("MODEL_PROVIDER", provider)
            current_model = config_manager.get_key("Armorer_MODEL") or _openclaw_default_model(provider)
            model_help = _provider_model_help(provider)
            if model_help:
                console.print(f"[dim]{model_help}[/dim]")
            model = _select_model_id_for_provider(
                provider,
                current_model,
                select_fn=lambda message, choices, default=None: questionary.select(
                    message,
                    choices=choices,
                    default=default,
                ).ask(),
                text_fn=lambda message, default=None: questionary.text(
                    f"{message}{f' (default: {default})' if default else ''}:"
                ).ask(),
            )
            config_manager.set_key("Armorer_MODEL", model)
            
            if provider == "ollama":
                base_url = questionary.text("Enter Ollama Base URL (default: http://localhost:11434/v1/):").ask()
                if not base_url:
                    base_url = "http://localhost:11434/v1/"
                
                # Check connectivity
                with console.status(f"[bold #7cf1c4]Testing connectivity to {base_url}..."):
                    try:
                        import httpx
                        # Try to list models (OpenAI compatible endpoint)
                        resp = httpx.get(f"{base_url.rstrip('/')}/models", timeout=5.0)
                        if resp.status_code == 200:
                            console.print(f"[green]✓ Ollama is reachable![/green]")
                        else:
                            console.print(f"[yellow]⚠ Ollama endpoint returned {resp.status_code}. Proceeding anyway.[/yellow]")
                    except Exception:
                        console.print(f"[yellow]⚠ Could not reach Ollama at {base_url}. Make sure it is running (`ollama serve`). Proceeding anyway.[/yellow]")
                
                config_manager.set_key("OLLAMA_BASE_URL", base_url)
                


            console.print(f"[green]✓ Provider set to [bold]{provider}[/bold], model: [bold]{model}[/bold][/green]")
        
        elif choice == "Update API Keys":
            provider = questionary.select("Which provider?", choices=["openai", "anthropic", "gemini", "bedrock", "openrouter", "ollama"]).ask()
            if provider:
                key_name = f"{provider.upper()}_API_KEY"
                key_val = questionary.password(f"Enter {key_name}:").ask()
                if key_val:
                    config_manager.save_to_vault(key_name, key_val, description=f"{provider.capitalize()} API Key")
                    console.print(f"[green]✓ {key_name} updated in vault.[/green]")

        elif choice.startswith("Configure Telegram"):
            _configure_armorer_telegram(config_manager)
            proactive = _proactive_settings(config_manager)
            telegram_ready = bool(config_manager.get_armorer_telegram_bot_token()) and bool(
                proactive.get("telegram_alert_chat_id") or proactive.get("telegram_admin_chat_ids")
            )

        elif choice == "View Current Config":
            table = Table(title="Current Configuration", border_style="#2f7d5a")
            table.add_column("Key", style="bold")
            table.add_column("Value")
            
            env = config_manager.load_env()
            table.add_row("MODEL_PROVIDER", env.get("MODEL_PROVIDER", os.getenv("MODEL_PROVIDER", "openai")))
            table.add_row("Armorer_MODEL", env.get("Armorer_MODEL", os.getenv("Armorer_MODEL", "gpt-4o")))
            
            # Check vault for keys (mask them)
            for p in ["OPENAI", "ANTHROPIC", "GEMINI", "BEDROCK", "OPENROUTER", "OLLAMA"]:
                k = f"{p}_API_KEY"
                if p == "OLLAMA":
                     val = "ollama (internal default)"
                else:
                     val = config_manager.find_vault_key(k)
                     val = "********" if val else "[red]Missing[/red]"
                table.add_row(k, val)
            
            if env.get("MODEL_PROVIDER") == "ollama":
                table.add_row("OLLAMA_BASE_URL", env.get("OLLAMA_BASE_URL", "http://localhost:11434/v1/"))

            # Telegram proactive security status
            table.add_section()
            proactive = _proactive_settings(config_manager)
            telegram_token = config_manager.get_armorer_telegram_bot_token()
            telegram_alert_chat = proactive.get("telegram_alert_chat_id") or ""
            telegram_admin_chats = _join_csv_values(proactive.get("telegram_admin_chat_ids", []) or [])
            telegram_admin_users = _join_csv_values(proactive.get("telegram_admin_user_ids", []) or [])
            allow_unconfigured = "true" if proactive.get("telegram_allow_unconfigured_admins") else "false"
            table.add_row("ARMORER_TELEGRAM_BOT_TOKEN", "********" if telegram_token else "[red]Not set[/red]")
            table.add_row("TELEGRAM_ALERT_CHAT_ID", telegram_alert_chat or "[yellow]Not set[/yellow]")
            table.add_row("ARMORER_TELEGRAM_ADMIN_CHAT_IDS", telegram_admin_chats or "[yellow]Not set[/yellow]")
            table.add_row("ARMORER_TELEGRAM_ADMIN_USER_IDS", telegram_admin_users or "[yellow]Not set[/yellow]")
            table.add_row("ARMORER_TELEGRAM_ALLOW_UNCONFIGURED_ADMINS", allow_unconfigured)
            table.add_row("ARMORER_PROACTIVE_SECURITY_ENABLED", str(proactive_enabled).lower())
            table.add_row("ARMORER_PROACTIVE_SECURITY_PROMPTED", str(proactive_prompted).lower())
            table.add_row("PROACTIVE_SECURITY_SETTINGS_FILE", str(guard.settings_file))
                
            console.print(table)


def _app_configure_impl(
    agent: str,
    provider: Optional[str] = None,
    model: Optional[str] = None,
    channel: Optional[List[str]] = None,
    skill: Optional[List[str]] = None,
    web_search_provider: Optional[str] = None,
    secret: Optional[List[str]] = None,
    pairing_code: Optional[List[str]] = None,
    bind_now: Optional[bool] = None,
):
    """Configure an installed application inside Armorer."""
    load_dotenv(override=True)
    _check_notifications()

    registry = AppRegistry()
    app_meta = _resolve_registered_app(registry, agent)
    if not app_meta:
        console.print(f"[red]Error: Agent '{agent}' not found.[/red]  Run [bold]armorer list[/bold] to see installed agents.")
        raise typer.Exit(1)

    install_dir = _resolve_install_path(app_meta.install_path)
    if not install_dir.exists():
        console.print(f"[red]Error: Install path no longer exists:[/red] {install_dir}")
        raise typer.Exit(1)

    if (app_meta.agent_id or app_meta.name) != "openclaw":
        console.print(f"[yellow]App-native Armorer configuration is not implemented yet for '{app_meta.name}'.[/yellow]")
        raise typer.Exit(1)

    provided_channels = _normalize_cli_multi_option(channel)
    provided_skills = _normalize_cli_multi_option(skill)
    secrets_map = _parse_secret_options(secret)
    pairing_codes = _parse_pairing_code_options(pairing_code)
    config_patch: Dict[str, Any] = {}
    if provider is not None:
        config_patch["primary_provider"] = provider
    if model is not None:
        config_patch["default_model"] = model
    if provided_channels is not None:
        config_patch["enabled_channels"] = provided_channels
    if provided_skills is not None:
        config_patch["enabled_skills"] = provided_skills
    if web_search_provider is not None:
        config_patch["web_search_provider"] = web_search_provider

    if config_patch or secrets_map or pairing_codes:
        if provider is not None and model is None:
            current = load_openclaw_instance_config(
                install_dir,
                app_meta.app_config_state if isinstance(app_meta.app_config_state, dict) else {},
            )
            if provider != current.primary_provider:
                config_patch["default_model"] = _default_model(provider)

        result = apply_openclaw_config(
            app_meta.name,
            config_patch=config_patch,
            secrets=secrets_map,
            bind_channels=True if bind_now is None else bind_now,
            pairing_codes=pairing_codes,
        )
        _render_openclaw_apply_result(result)
        return

    config_state, interactive_secrets = _configure_openclaw_instance(app_meta, install_dir)
    bind_channels = interactive_secrets.pop("__ARMORER_BIND_CHANNELS__", "true").lower() == "true"
    result = apply_openclaw_config(
        app_meta.name,
        config_patch=asdict(config_state),
        secrets=interactive_secrets,
        bind_channels=bind_channels,
    )
    if bind_channels and result.get("ok") and config_state.enabled_channels:
        pairing_result = _prompt_openclaw_pairing_followup(install_dir, list(config_state.enabled_channels))
        if pairing_result.get("statuses") or pairing_result.get("warnings"):
            result["pairing_approval"] = pairing_result
            result["warnings"] = list(result.get("warnings") or []) + list(pairing_result.get("warnings") or [])
    _render_openclaw_apply_result(result)


@app_mgmt.command("config")
@app_mgmt.command("configure")
def app_configure(
    agent: str,
    provider: Optional[str] = typer.Option(None, "--provider", help="Set the model provider."),
    model: Optional[str] = typer.Option(None, "--model", help="Set the model id."),
    channel: Optional[List[str]] = typer.Option(None, "--channel", help="Enable channels. Repeatable. Use 'none' to clear all."),
    skill: Optional[List[str]] = typer.Option(None, "--skill", help="Enable skills. Repeatable. Use 'none' to clear all."),
    web_search_provider: Optional[str] = typer.Option(None, "--web-search-provider", help="Set the web search provider or 'disabled'."),
    secret: Optional[List[str]] = typer.Option(None, "--secret", help="Provide KEY=VALUE secrets or runtime config values. Repeatable."),
    pairing_code: Optional[List[str]] = typer.Option(None, "--pairing-code", help="Provide CHANNEL=CODE pairing approvals after binding. Repeatable."),
    bind_now: Optional[bool] = typer.Option(None, "--bind-now/--skip-bind", help="Bind and verify selected channels immediately after applying config."),
):
    _app_configure_impl(
        agent=agent,
        provider=provider,
        model=model,
        channel=channel,
        skill=skill,
        web_search_provider=web_search_provider,
        secret=secret,
        pairing_code=pairing_code,
        bind_now=bind_now,
    )


@skill_app.command("install")
def skill_install(
    target: Literal["codex", "claude", "all"] = typer.Option(
        "all",
        "--target",
        help="Which coding-agent skill directory to install into.",
    ),
    scope: Literal["user", "project"] = typer.Option(
        "user",
        "--scope",
        help="Install into the user's global skill directory or the current project's local skill directory.",
    ),
    source: Optional[str] = typer.Option(
        None,
        "--source",
        help="Path to a skill directory or SKILL.md. Defaults to Armorer's bundled skills/armorer package.",
    ),
    force: bool = typer.Option(
        False,
        "--force",
        "-f",
        help="Replace an existing installed skill if the destination already exists.",
    ),
):
    """Install the Armorer skill for Codex, Claude Code, or both."""
    skill_dir = _resolve_skill_source(source, expected_skill_name="armorer")
    frontmatter = _parse_skill_frontmatter(skill_dir)
    targets = ["codex", "claude"] if target == "all" else [target]

    installed: List[tuple[str, Path]] = []
    for item in targets:
        dest_dir = _install_skill_dir(
            skill_dir=skill_dir,
            target=item,
            scope=scope,
            force=force,
        )
        installed.append((item, dest_dir))

    rows = "\n".join(
        f"- [bold]{item}[/bold]: {path}"
        for item, path in installed
    )
    reload_hint = "Restart the target coding agent to pick up the new skill."
    if scope == "project":
        reload_hint = "Restart or reopen the target coding agent in this project to pick up the new skill."
    console.print(
        Panel(
            f"[bold green]Installed skill '{frontmatter['name']}'[/bold green]\n{rows}\n\n[dim]{reload_hint}[/dim]",
            border_style="green",
        )
    )


# --- Core Management ---
core_app = typer.Typer(help="Manage the Armorer Core Service")
app.add_typer(core_app, name="core")

@core_app.command("status")
def core_status():
    state = _inspect_named_container("armorer-core")
    status = str(state["status"] or "").strip()
    console.print(Rule("Armorer Core Status", style="#2f7d5a"))
    if not status: console.print("[yellow]Core is not installed.[/yellow]")
    else: console.print(f"{'[green]● Active[/green]' if 'Up' in status else '[red]○ Inactive[/red]'} ({status})")

@core_app.command("logs")
def core_logs():
    subprocess.run(["docker", "logs", "--tail", "50", "-f", "armorer-core"])

@core_app.command("restart")
def core_restart():
    console.print("[dim]Restarting Armorer Core Service...[/dim]")
    state = _inspect_named_container("armorer-core")
    if state["exists"]:
        remove_result = subprocess.run(["docker", "rm", "-f", "armorer-core"], capture_output=True, text=True)
        if remove_result.returncode != 0:
            console.print("[red]✗ Failed to remove existing Armorer Core container.[/red]")
            _print_plain_process_details((remove_result.stderr or remove_result.stdout or "Unknown error").strip())
            raise typer.Exit(1)
    _ensure_armorer_core()
    result = subprocess.run(
        ["docker", "ps", "--filter", "name=^/armorer-core$", "--format", "{{.Names}}\t{{.Status}}"],
        capture_output=True,
        text=True,
    )
    status = result.stdout.strip()
    if status:
        console.print(f"[green]✓ Restart completed:[/green] {status}")
    else:
        console.print("[red]✗ Restart did not start the Armorer Core container.[/red]")


@core_app.command("clear-queue")
def core_clear_queue(
    include_outbox: bool = typer.Option(True, "--include-outbox/--keep-outbox", help="Also remove old outbox response files."),
    include_status: bool = typer.Option(True, "--include-status/--keep-status", help="Also remove old status files."),
):
    result = clear_chat_backlog(include_outbox=include_outbox, include_status=include_status)
    console.print(f"[green]✓ {result['message']}[/green]")


@core_app.command("clear-jobs")
def core_clear_jobs(
    include_finished: bool = typer.Option(True, "--include-finished/--keep-finished", help="Remove completed job records."),
    include_failed: bool = typer.Option(True, "--include-failed/--keep-failed", help="Remove failed job records."),
    include_queued: bool = typer.Option(True, "--include-queued/--keep-queued", help="Remove queued job records."),
    include_running: bool = typer.Option(False, "--include-running/--keep-running", help="Also remove running job records."),
):
    result = clear_job_records(
        include_finished=include_finished,
        include_failed=include_failed,
        include_queued=include_queued,
        include_running=include_running,
    )
    console.print(f"[green]✓ {result['message']}[/green]")
    if result["kept"]:
        console.print(f"[dim]Kept: {', '.join(result['kept'])}[/dim]")

if __name__ == "__main__":
    app()
