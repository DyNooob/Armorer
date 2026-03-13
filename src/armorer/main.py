import typer
import os
import subprocess
import shlex
import yaml
import json
import hashlib
import re
import shutil
import sys
import questionary
import datetime
import uuid
import time
import secrets
import tempfile
from pathlib import Path
from typing import List, Optional, Dict, Any, Tuple
from contextlib import contextmanager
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
from armorer.config import ConfigManager, resolve_armorer_config_dir
from armorer.agent import BaseAgent
from armorer.knowledge.hints import load_agent_hints
from armorer.catalog import resolve_playbook
from armorer.messaging import InboxOutboxRelay, SignalCoreBridge, TelegramCoreBridge, create_messaging_gateway
from armorer.messaging.bridge import (
    _sanitize_bridge_user_text,
    build_local_cli_task_metadata,
    format_queue_cleanup_note,
)

app = typer.Typer(help="🛡️ Armorer: Secure AI Agent Orchestrator", no_args_is_help=True)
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


def _ui_choice(title: str, value: Any, *, checked: bool = False) -> Any:
    if _HAS_INQUIRERPY:
        item = {"name": title, "value": value}
        if checked:
            item["enabled"] = True
        return item
    return questionary.Choice(title=title, value=value, checked=checked)


def _ui_choice_value(choice: Any) -> Any:
    if isinstance(choice, dict):
        return choice.get("value")
    return getattr(choice, "value", choice)


def _armorer_config_dir() -> Path:
    return resolve_armorer_config_dir()


def _is_sensitive_text_ui_action(action: Dict[str, Any]) -> bool:
    if str(action.get("type", "")).strip().lower() != "text":
        return False
    if bool(action.get("sensitive")):
        return True
    haystacks = [
        str(action.get("message", "") or ""),
        str(action.get("label", "") or ""),
        str(action.get("placeholder", "") or ""),
    ]
    sensitive_terms = ("token", "secret", "password", "api key", "api_key")
    if any(term in text.lower() for text in haystacks for term in sensitive_terms):
        return True
    default = str(action.get("default", "") or "").strip()
    if not default:
        return False
    low_default = default.lower()
    if low_default.startswith(("sk-", "xoxb-", "ghp_", "gho_", "ghu_", "ghs_", "pat_", "api_", "tok_")):
        return True
    if re.fullmatch(r"(?i)AIza[0-9A-Za-z\-_]{20,}", default):
        return True
    if ":" in default:
        left, right = default.split(":", 1)
        if left.isdigit() and len(right.strip()) >= 8:
            return True
    compact = default.strip()
    if " " not in compact and len(compact) >= 24 and all(ch.isalnum() or ch in "._:-" for ch in compact):
        return True
    return False


def _redact_ui_followup_for_display(action: Dict[str, Any], followup: str) -> str:
    text = str(followup or "")
    if not text or not _is_sensitive_text_ui_action(action):
        return text
    if text.strip().lower() == "ui input: skip":
        return "UI input: skip"
    if text.lower().startswith("ui input:"):
        return "UI input: [redacted]"
    return "[redacted]"


def _ui_action_prompt_message(action: Dict[str, Any]) -> str:
    raw_message = action.get("message")
    if raw_message is None:
        return "Input required"
    message = str(raw_message).strip()
    return message or "Input required"


def _check_self_dockerize():
    """Secure-by-default: run Armorer inside Docker unless explicitly disabled."""
    if os.path.exists('/.dockerenv'):
        return
    raw_pref = str(os.getenv("ARMORER_SANDBOX", "")).strip().lower()
    # Explicit opt-out for host execution.
    if raw_pref in {"0", "false", "off", "no", "host"}:
        return

    import sys
    # Arguments to pass through
    args = sys.argv[1:]
    project_root = Path.cwd()
    armorer_config = _armorer_config_dir()
    armorer_config.mkdir(parents=True, exist_ok=True)

    try:
        exec_cmd: Optional[List[str]] = None
        with console.status("[bold cyan]🛡️  Armorer is entering the sandbox (secure default)..."):
            force_rebuild = str(os.getenv("ARMORER_SANDBOX_REBUILD", "")).strip().lower() in {"1", "true", "yes", "on"}
            sandbox_name = os.getenv("ARMORER_SANDBOX_NAME", "armorer-sandbox")

            def _container_state(name: str) -> Optional[str]:
                inspect = subprocess.run(
                    ["docker", "inspect", "-f", "{{.State.Status}}", name],
                    capture_output=True,
                    text=True,
                )
                if inspect.returncode != 0:
                    return None
                return (inspect.stdout or "").strip() or None

            image_present = subprocess.run(
                ["docker", "image", "inspect", "armorer-cli"],
                capture_output=True,
                text=True,
            ).returncode == 0
            if force_rebuild:
                subprocess.run(["docker", "rm", "-f", sandbox_name], capture_output=True, text=True)
            if force_rebuild or not image_present:
                console.print("[dim]Preparing sandbox image 'armorer-cli'...[/dim]")
                subprocess.run(["docker", "build", "-t", "armorer-cli", "."], cwd=project_root, check=True)
            else:
                console.print("[dim]Reusing existing sandbox image 'armorer-cli'.[/dim]")

            state = _container_state(sandbox_name)
            if state != "running":
                if state is not None:
                    subprocess.run(["docker", "rm", "-f", sandbox_name], capture_output=True, text=True)
                run_cmd = [
                    "docker", "run", "-d",
                    "--name", sandbox_name,
                    "--restart", "unless-stopped",
                    "-v", "/var/run/docker.sock:/var/run/docker.sock",
                    "-v", f"{project_root}:/app",
                    "-v", f"{armorer_config}:/root/.armorer",
                    "-w", "/app",
                    "-e", f"HOST_PROJECT_ROOT={project_root}",
                    "-e", f"HOST_ARMORER_CONFIG={armorer_config}",
                    "-e", "BYPASS_TOOL_CONSENT=true",
                    "-e", "PYTHONPATH=/app/src",
                    "--entrypoint", "sh",
                    "armorer-cli",
                    "-lc", "while true; do sleep 3600; done",
                ]
                subprocess.run(run_cmd, check=True, capture_output=True, text=True)
                console.print(f"[dim]Started persistent sandbox container '{sandbox_name}'.[/dim]")
            else:
                console.print(f"[dim]Using persistent sandbox container '{sandbox_name}'.[/dim]")

            exec_cmd = ["docker", "exec"]
            if sys.stdin.isatty():
                exec_cmd.append("-it")
            elif sys.stdout.isatty():
                exec_cmd.append("-t")
            else:
                exec_cmd.append("-i")
            exec_cmd.extend([sandbox_name, "python", "src/armorer/main.py"])
            exec_cmd.extend(args)
        console.print()
        if exec_cmd:
            os.execvp("docker", exec_cmd)
    except Exception as e:
        safe_detail = _sanitize_bridge_user_text(str(e).strip() or e.__class__.__name__)[:300]
        console.print(f"[bold red]Failed to start Dockerized Armorer: {safe_detail}[/bold red]")
        console.print("[bold red]Refusing insecure host fallback. Set ARMORER_SANDBOX=0 only if you intentionally want host mode.[/bold red]")
        raise SystemExit(1)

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
    console.print(Align.center(Text(logo_text, style="bold cyan"), width=width))
    console.print(Align.center(Text("S E C U R E   A G E N T   O R C H E S T R A T O R", style="dim cyan"), width=width))
    console.print()

def _resolve_install_path(path: str, to_host: bool = False) -> Path:
    """
    Translate paths between host and container.
    If to_host=True: Translates /app/installed/x -> /host/path/installed/x
    If to_host=False: Translates /host/path/installed/x -> /app/installed/x
    """
    p = Path(path)
    if not os.path.exists('/.dockerenv'):
        raw = str(p)
        # Recover stale container-style registry paths when running on host.
        if raw.startswith("/app/installed/"):
            tail = raw.split("/app/installed/", 1)[1]
            candidates = [
                Path.cwd() / "installed" / tail,
                Path.home() / "workplace" / "SecureNeural" / "Armorer" / "installed" / tail,
            ]
            for cand in candidates:
                if cand.exists():
                    return cand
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
            rel = p.relative_to(host_root)
            return Path("/app") / rel
        
        # Fallback: if it's in an 'installed' folder, use the internal mount
        if "installed/" in str(p):
            parts = str(p).split("installed/", 1)
            return Path("/app/installed") / parts[1]
            
    return p


def _try_persist_registry_app_metadata(
    registry: AppRegistry,
    app_meta: AppMetadata,
    *,
    context: str,
    warn: bool = True,
) -> bool:
    try:
        registry.add_app(app_meta)
        return True
    except OSError as exc:
        if warn:
            console.print(f"[dim]Skipping registry metadata update during {context}: {exc}[/dim]")
        return False


def _check_notifications(max_display: int = 8):
    """Check for and display unread security notifications."""
    events_file = _armorer_config_dir() / "events.json"
    if not events_file.exists():
        return
    try:
        cache_key = hashlib.sha256(str(events_file).encode("utf-8")).hexdigest()[:16]
        cache_path = Path(tempfile.gettempdir()) / f"armorer-notify-state-{cache_key}.json"
        last_shown_ts = 0.0
        shown_event_hashes: set[str] = set()
        if cache_path.exists():
            try:
                cache_row = json.loads(cache_path.read_text())
                if isinstance(cache_row, dict):
                    last_shown_ts = float(cache_row.get("last_shown_ts") or 0.0)
                    hashes = cache_row.get("shown_event_hashes")
                    if isinstance(hashes, list):
                        shown_event_hashes = {str(x).strip() for x in hashes if str(x).strip()}
                else:
                    last_shown_ts = 0.0
            except Exception:
                last_shown_ts = 0.0
                shown_event_hashes = set()

        def _event_cache_fingerprint(event: dict, row_index: int) -> str:
            if not isinstance(event, dict):
                return ""
            try:
                ts_raw = event.get("timestamp")
                ts_value = float(ts_raw or 0.0)
                has_numeric_ts = bool(ts_raw)
            except Exception:
                ts_value = 0.0
                has_numeric_ts = False
            ts_token = f"{ts_value:.6f}" if (has_numeric_ts and ts_value) else f"idx:{max(0, int(row_index))}"
            payload = "|".join(
                [
                    str(event.get("type") or "").strip().upper(),
                    str(event.get("agent") or "").strip(),
                    str(event.get("description") or "").strip(),
                    ts_token,
                ]
            )
            if not payload.strip("|"):
                return ""
            return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:24]

        with open(events_file, "r") as f:
            events = json.load(f)
        if not isinstance(events, list):
            return

        all_unread_indexes = [
            idx
            for idx, event in enumerate(events)
            if isinstance(event, dict) and bool(event.get("unread"))
        ]
        if not all_unread_indexes:
            return

        unread_indexes: list[int] = []
        unread_hashes_this_run: set[str] = set()
        for idx in all_unread_indexes:
            event = events[idx] if isinstance(events[idx], dict) else {}
            event_hash = _event_cache_fingerprint(event, idx)
            if event_hash and event_hash in shown_event_hashes:
                continue
            try:
                event_ts = float(event.get("timestamp") or 0.0)
            except Exception:
                event_ts = 0.0
            if last_shown_ts and event_ts and event_ts <= last_shown_ts:
                continue
            unread_indexes.append(idx)
            if event_hash:
                unread_hashes_this_run.add(event_hash)

        limit = max(1, int(max_display or 0))
        display_indexes: list[int] = []
        seen: set[tuple[str, str, str]] = set()
        for idx in reversed(unread_indexes):
            event = events[idx] if isinstance(events[idx], dict) else {}
            key = (
                str(event.get("type") or "").strip().upper(),
                str(event.get("agent") or "").strip(),
                str(event.get("description") or "").strip(),
            )
            if key in seen:
                continue
            seen.add(key)
            display_indexes.append(idx)
            if len(display_indexes) >= limit:
                break
        display_indexes.reverse()
        suppressed = len(all_unread_indexes) - len(display_indexes)

        if display_indexes:
            console.print()
            if suppressed > 0:
                console.print(
                    f"[yellow]{suppressed} older or duplicate unread security events suppressed; "
                    f"showing latest {len(display_indexes)}.[/yellow]"
                )

            for idx in display_indexes:
                event = events[idx] if isinstance(events[idx], dict) else {}
                event_type = str(event.get("type") or "ALERT").upper()
                color = "red" if event_type == "ALERT" else "yellow"
                agent = str(event.get("agent") or "unknown")
                description = str(event.get("description") or "No description provided.")
                try:
                    dt = datetime.datetime.fromtimestamp(float(event.get("timestamp"))).strftime("%H:%M:%S")
                except Exception:
                    dt = "unknown"
                console.print(
                    Panel(
                        f"[bold {color}]{event_type}[/bold {color}] - {agent}\n{description}",
                        title=f"Security Event @ {dt}",
                        border_style=color,
                        expand=False,
                    )
                )

        latest_displayed_ts = 0.0
        for idx in display_indexes:
            event = events[idx] if isinstance(events[idx], dict) else {}
            try:
                event_ts = float(event.get("timestamp") or 0.0)
            except Exception:
                event_ts = 0.0
            if event_ts > latest_displayed_ts:
                latest_displayed_ts = event_ts

        for idx in all_unread_indexes:
            row = events[idx]
            if isinstance(row, dict):
                row["unread"] = False

        persisted = False
        try:
            with open(events_file, "w") as f:
                json.dump(events, f, indent=4)
            persisted = True
        except Exception:
            persisted = False

        if latest_displayed_ts > 0 or unread_hashes_this_run:
            merged_hashes = shown_event_hashes | unread_hashes_this_run
            ordered_hashes = sorted(merged_hashes)
            if len(ordered_hashes) > 256:
                ordered_hashes = ordered_hashes[-256:]
            try:
                cache_path.write_text(
                    json.dumps(
                        {
                            "last_shown_ts": latest_displayed_ts,
                            "shown_event_hashes": ordered_hashes,
                            "updated_at": time.time(),
                            "persisted": persisted,
                        },
                        sort_keys=True,
                    )
                )
            except Exception:
                pass
        if display_indexes:
            console.print()
    except Exception:
        pass

def _is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except Exception:
        return False


def _list_running_telegram_gateway_pids(exclude_pid: Optional[int] = None) -> list[int]:
    current_pid = int(exclude_pid or 0)
    try:
        result = subprocess.run(
            ["ps", "-axo", "pid=,args="],
            capture_output=True,
            text=True,
        )
    except Exception:
        return []
    if result.returncode != 0:
        return []

    pids: list[int] = []
    for raw_line in (result.stdout or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        pid_text, _, args = line.partition(" ")
        try:
            pid = int(pid_text.strip())
        except Exception:
            continue
        normalized_args = " ".join(args.split())
        if "-m armorer.main gateway telegram" not in normalized_args:
            continue
        if current_pid and pid == current_pid:
            continue
        pids.append(pid)
    return pids


def _list_running_host_core_pids(exclude_pid: Optional[int] = None) -> list[int]:
    current_pid = int(exclude_pid or 0)
    try:
        result = subprocess.run(
            ["ps", "-axo", "pid=,args="],
            capture_output=True,
            text=True,
        )
    except Exception:
        return []
    if result.returncode != 0:
        return []

    pids: list[int] = []
    for raw_line in (result.stdout or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        pid_text, _, args = line.partition(" ")
        try:
            pid = int(pid_text.strip())
        except Exception:
            continue
        normalized_args = " ".join(args.split())
        if "src/armorer/core.py" not in normalized_args:
            continue
        if current_pid and pid == current_pid:
            continue
        pids.append(pid)
    return pids


@contextmanager
def _advisory_lock(lock_path: Path):
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    handle = lock_path.open("a+")
    try:
        try:
            import fcntl

            fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        except Exception:
            pass
        yield
    finally:
        try:
            try:
                import fcntl

                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
            except Exception:
                pass
            handle.close()
        except Exception:
            pass

def _ensure_host_core_process() -> bool:
    """Ensure a host Python Armorer core process is running."""
    config_dir = _armorer_config_dir()
    config_dir.mkdir(parents=True, exist_ok=True)
    pid_file = config_dir / "core-host.pid"
    log_file = config_dir / "core-host.log"
    lock_file = config_dir / "core-host.lock"

    with _advisory_lock(lock_file):
        if pid_file.exists():
            try:
                pid = int(pid_file.read_text().strip() or "0")
            except Exception:
                pid = 0
            if _is_pid_alive(pid):
                return True
            try:
                pid_file.unlink()
            except Exception:
                pass

        running_pids = _list_running_host_core_pids()
        if running_pids:
            try:
                pid_file.write_text(str(running_pids[0]))
            except Exception:
                pass
            return True

        env = os.environ.copy()
        env.setdefault("PYTHONPATH", str(Path.cwd() / "src"))
        with open(log_file, "a") as logh:
            proc = subprocess.Popen(
                [sys.executable, "src/armorer/core.py"],
                stdout=logh,
                stderr=logh,
                stdin=subprocess.DEVNULL,
                env=env,
                start_new_session=True,
                cwd=str(Path.cwd()),
            )
        pid_file.write_text(str(proc.pid))
    return True

def _ensure_telegram_gateway_autostart():
    """Start Telegram gateway in the background when configured."""
    if os.path.exists("/.dockerenv"):
        return
    if os.getenv("ARMORER_DISABLE_GATEWAY_AUTOSTART") == "1":
        return

    cm = ConfigManager()
    enabled = (cm.get_key("ARMORER_GATEWAY_TELEGRAM_ENABLED") or "true").strip().lower()
    if enabled in {"0", "false", "off", "no"}:
        return

    token = cm.get_key("TELEGRAM_BOT_TOKEN") or os.getenv("TELEGRAM_BOT_TOKEN")
    if not token:
        return

    config_dir = _armorer_config_dir()
    try:
        config_dir.mkdir(parents=True, exist_ok=True)
    except PermissionError:
        console.print("[dim]Skipping Telegram gateway autostart: Armorer config dir is not writable.[/dim]")
        return
    pid_file = config_dir / "gateway-telegram.pid"
    log_file = config_dir / "gateway-telegram.log"
    lock_file = config_dir / "gateway-telegram.lock"

    with _advisory_lock(lock_file):
        if pid_file.exists():
            try:
                pid = int(pid_file.read_text().strip() or "0")
            except Exception:
                pid = 0
            if _is_pid_alive(pid):
                return
            try:
                pid_file.unlink()
            except Exception:
                pass

        running_pids = _list_running_telegram_gateway_pids()
        if running_pids:
            try:
                pid_file.write_text(str(running_pids[0]))
            except Exception:
                pass
            return

        env = os.environ.copy()
        env["ARMORER_DISABLE_GATEWAY_AUTOSTART"] = "1"
        env["TELEGRAM_BOT_TOKEN"] = token
        env.setdefault("PYTHONPATH", str(Path.cwd() / "src"))

        try:
            with open(log_file, "a") as logh:
                proc = subprocess.Popen(
                    [sys.executable, "-m", "armorer.main", "gateway", "telegram"],
                    stdout=logh,
                    stderr=logh,
                    stdin=subprocess.DEVNULL,
                    env=env,
                    start_new_session=True,
                    cwd=str(Path.cwd()),
                )
            pid_file.write_text(str(proc.pid))
        except PermissionError:
            console.print("[dim]Skipping Telegram gateway autostart: Armorer config dir is not writable.[/dim]")
            return
    console.print("[dim]📡 Telegram gateway auto-started.[/dim]")


def _write_otel_collector_config(config_dir: Path) -> Path:
    otel_dir = config_dir / "otel"
    otel_dir.mkdir(parents=True, exist_ok=True)
    events_dir = config_dir / "otel_events"
    events_dir.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(events_dir, 0o777)
    except Exception:
        pass
    cfg_path = otel_dir / "collector-config.yaml"
    cfg = """
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318
processors:
  batch: {}
exporters:
  file/armorer:
    path: /var/lib/armorer-otel/otel-events.jsonl
service:
  pipelines:
    logs:
      receivers: [otlp]
      processors: [batch]
      exporters: [file/armorer]
    traces:
      receivers: [otlp]
      processors: [batch]
      exporters: [file/armorer]
    metrics:
      receivers: [otlp]
      processors: [batch]
      exporters: [file/armorer]
""".strip()
    cfg_path.write_text(cfg + "\n")
    return cfg_path


def _ensure_otel_bridge_autostart():
    """Ensure local OTEL collector bridge is running for runtime guard ingestion."""
    if os.path.exists("/.dockerenv"):
        return
    if os.getenv("ARMORER_DISABLE_OTEL_AUTOSTART") == "1":
        return

    cm = ConfigManager()
    enabled = (cm.get_key("ARMORER_OTEL_COLLECTOR_ENABLED") or "true").strip().lower()
    if enabled in {"0", "false", "off", "no"}:
        return

    config_dir = _armorer_config_dir()
    try:
        cfg_path = _write_otel_collector_config(config_dir)
    except PermissionError:
        console.print("[dim]Skipping OTEL bridge autostart: Armorer config dir is not writable.[/dim]")
        return
    events_dir = config_dir / "otel_events"
    port = int((cm.get_key("ARMORER_OTEL_COLLECTOR_PORT") or "4318").strip() or "4318")
    image = (cm.get_key("ARMORER_OTEL_COLLECTOR_IMAGE") or "otel/opentelemetry-collector-contrib:0.120.0").strip()
    name = "armorer-otel-collector"

    ps = subprocess.run(
        ["docker", "ps", "--filter", f"name={name}", "--format", "{{.Names}}"],
        capture_output=True,
        text=True,
    )
    if name in (ps.stdout or ""):
        return

    subprocess.run(["docker", "rm", "-f", name], capture_output=True)
    run_cmd = [
        "docker", "run", "-d",
        "--name", name,
        "--restart", "unless-stopped",
        "--user", "0:0",
        "-p", f"127.0.0.1:{port}:4318",
        "-v", f"{cfg_path}:/etc/otelcol-contrib/config.yaml:ro",
        "-v", f"{events_dir}:/var/lib/armorer-otel",
        image,
        "--config=/etc/otelcol-contrib/config.yaml",
    ]
    result = subprocess.run(run_cmd, capture_output=True, text=True)
    if result.returncode != 0:
        console.print(f"[yellow]⚠️ OTEL bridge autostart failed: {(result.stderr or result.stdout).strip()}[/yellow]")
        return

    cm.set_key("ARMORER_OTEL_ENDPOINT", f"http://127.0.0.1:{port}")
    console.print("[dim]📈 OTEL collector bridge auto-started.[/dim]")

def _ensure_armorer_core():
    """Ensure the Armorer Core background service is running and healthy."""
    # If we are already in Docker, we don't manage the core (to avoid suicide)
    if os.path.exists('/.dockerenv'):
        return

    core_name = "armorer-core"
    
    # In DEV mode, we always recreate to ensure code changes are picked up
    is_dev = os.getenv("ARMORER_DEV") == "1"
    
    # 1. Check if host fallback process is already alive
    host_pid = _armorer_config_dir() / "core-host.pid"
    if host_pid.exists():
        try:
            host_core_pid = int(host_pid.read_text().strip() or "0")
        except Exception:
            host_core_pid = 0
        if _is_pid_alive(host_core_pid):
            _ensure_otel_bridge_autostart()
            _ensure_telegram_gateway_autostart()
            return

    # 2. Check if containerized core is running and healthy
    if not is_dev:
        result = subprocess.run(["docker", "ps", "--filter", f"name={core_name}", "--format", "{{.Status}}"], capture_output=True, text=True)
        if result.returncode == 0 and result.stdout.strip() and "Up" in result.stdout:
            _ensure_otel_bridge_autostart()
            _ensure_telegram_gateway_autostart()
            return

    # 3. Recreate or Start
    subprocess.run(["docker", "rm", "-f", core_name], capture_output=True)

    # 3. Launch/Recreate NEW Core
    project_root = Path.cwd()
    host_root = os.getenv("HOST_PROJECT_ROOT", str(project_root))
    
    # Resolve config path on HOST (for volume mounting)
    # If passed from self-dockerize, use that. Otherwise use local home.
    host_config = os.getenv("HOST_ARMORER_CONFIG", str(_armorer_config_dir()))
    host_installed = str(Path(host_root) / "installed")
        
    # Check if image already exists (first build can be slow)
    image_check = subprocess.run(
        ["docker", "image", "inspect", "armorer-cli"],
        capture_output=True
    )
    if image_check.returncode != 0:
        console.print("[bold cyan]📦 Building Armorer image (first time — this may take a few minutes)...[/bold cyan]")
        build_result = subprocess.run(
            ["docker", "build", "-t", "armorer-cli", "."],
            cwd=project_root,
        )
        if build_result.returncode != 0:
            console.print("[yellow]⚠ Docker image build failed. Falling back to host core process.[/yellow]")
            _ensure_host_core_process()
            _ensure_otel_bridge_autostart()
            _ensure_telegram_gateway_autostart()
            return
    elif is_dev:
        # In explicit DEV mode, rebuild to pick up local code changes.
        with console.status("[bold cyan]Updating Armorer image..."):
            build_result = subprocess.run(
                ["docker", "build", "-t", "armorer-cli", "."],
                cwd=project_root,
                capture_output=True,
            )
            if build_result.returncode != 0:
                console.print("[yellow]⚠ Docker image rebuild failed. Falling back to host core process.[/yellow]")
                _ensure_host_core_process()
                _ensure_otel_bridge_autostart()
                _ensure_telegram_gateway_autostart()
                return
    else:
        console.print("[dim]Reusing existing armorer-cli image.[/dim]")
    
    # Detect host Docker API version to prevent incompatibility errors
    docker_version = "1.41" # Safe default
    try:
        ver_res = subprocess.run(["docker", "version", "--format", "{{.Server.APIVersion}}"], capture_output=True, text=True)
        if ver_res.returncode == 0:
            docker_version = ver_res.stdout.strip()
    except: pass

    # Fetch keys using ConfigManager (checks env, .env, and Keychain)
    config_manager = ConfigManager()
    
    with console.status("[bold cyan]Starting Armorer Core Service..."):
        cmd = [
            "docker", "run", "-d", "--name", core_name,
            "-v", "/var/run/docker.sock:/var/run/docker.sock",
            "-v", f"{host_installed}:/app/installed:rw",
            "-v", f"{host_config}:/root/.armorer:rw",
            "-e", f"DOCKER_API_VERSION={docker_version}",
            "-e", f"HOST_PROJECT_ROOT={host_root}",
            "-e", f"MODEL_PROVIDER={config_manager.get_key('MODEL_PROVIDER') or 'openai'}",
            "-e", f"Armorer_MODEL={config_manager.get_key('Armorer_MODEL') or ''}",
            "-e", f"OPENAI_API_KEY={config_manager.get_key('OPENAI_API_KEY') or ''}",
            "-e", f"OPENROUTER_API_KEY={config_manager.get_key('OPENROUTER_API_KEY') or ''}",
            "-e", f"ANTHROPIC_API_KEY={config_manager.get_key('ANTHROPIC_API_KEY') or ''}",
            "-e", f"GEMINI_API_KEY={config_manager.get_key('GEMINI_API_KEY') or ''}",
            "-e", f"LANGFUSE_ENABLED={config_manager.get_key('LANGFUSE_ENABLED') or 'false'}",
            "-e", f"LANGFUSE_BASE_URL={config_manager.get_key('LANGFUSE_BASE_URL') or 'https://cloud.langfuse.com'}",
            "-e", f"LANGFUSE_PUBLIC_KEY={config_manager.find_vault_key('LANGFUSE_PUBLIC_KEY') or ''}",
            "-e", f"LANGFUSE_SECRET_KEY={config_manager.find_vault_key('LANGFUSE_SECRET_KEY') or ''}",
            "-e", f"TELEGRAM_ALERT_CHAT_ID={config_manager.get_key('TELEGRAM_ALERT_CHAT_ID') or ''}",
            "-e", "BYPASS_TOOL_CONSENT=true",
        ]
        # Mirror host project path inside the core container so docker-compose can
        # run with host-resolvable working directories when using host docker.sock.
        if os.path.isabs(host_root):
            cmd.extend(["-v", f"{host_root}:{host_root}:rw"])

        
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



        try:
            run_result = subprocess.run(cmd, capture_output=True, timeout=25)
        except subprocess.TimeoutExpired:
            console.print("[yellow]⚠ Core container startup timed out. Falling back to host core process.[/yellow]")
            _ensure_host_core_process()
            _ensure_otel_bridge_autostart()
            _ensure_telegram_gateway_autostart()
            return
        if run_result.returncode != 0:
            console.print("[yellow]⚠ Failed to start core container. Falling back to host core process.[/yellow]")
            err = run_result.stderr.decode() if run_result.stderr else (run_result.stdout.decode() if run_result.stdout else "Unknown error")
            console.print(f"[dim]{err.strip()}[/dim]")
            _ensure_host_core_process()
            _ensure_otel_bridge_autostart()
            _ensure_telegram_gateway_autostart()
            return
        console.print("[dim]🛡️  Armorer Core Service is active.[/dim]")
    _ensure_otel_bridge_autostart()
    _ensure_telegram_gateway_autostart()


@app.command()
def chat():
    """
    Start an interactive session with the Armorer Core.
    """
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
            safe_detail = _sanitize_bridge_user_text(str(e).strip() or e.__class__.__name__)[:300]
            console.print(f"[dim]Textual chat unavailable, falling back to classic chat: {safe_detail}[/dim]")

    _print_logo()
    
    # Calculate a safe center width
    terminal_width = console.width or 80
    ui_width = min(terminal_width, 100)
    
    console.print(Align.center(Rule("Armorer Secure Session", style="cyan", characters="─"), width=ui_width))
    console.print()
    
    welcome_text = Text("Welcome. I am the Armorer Core.\nYou are connected via the CLI Interface.\n\n", justify="center")
    welcome_text.append("Type 'exit' to end session.", style="dim")
    
    console.print(Align.center(
        Panel(
            welcome_text,
            border_style="cyan", 
            title="🛡️ Armorer v0.1", 
            width=min(ui_width, 80),
            padding=(1, 2)
        ),
        width=ui_width
    ))
    console.print()
    
    config_dir = _armorer_config_dir()
    cm = ConfigManager()
    relay = InboxOutboxRelay(
        config_dir=config_dir,
        signing_key=cm.get_key("ARMORER_TASK_SIGNING_KEY"),
    )
    cli_metadata = build_local_cli_task_metadata()

    while True:
        try:
            console.print(Rule(style="dim black"), width=ui_width)
            user_input = questionary.text("👤 You:").ask()
            if user_input is None or user_input.lower() in ["exit", "quit", "bye"]: break
            if not user_input.strip(): continue
            task_id = relay.submit_task(prompt=user_input, source="cli", metadata=cli_metadata)
            _print_classic_chat_cleanup_note(relay, ui_width=ui_width)
            _run_classic_chat_task(relay, task_id, ui_width=ui_width, metadata=cli_metadata)

        except KeyboardInterrupt:
            break
        except Exception as e:
            safe_detail = _sanitize_bridge_user_text(str(e).strip() or e.__class__.__name__)[:300]
            console.print(f"[red]Failed to contact Armorer Core: {safe_detail}[/red]")


def _parse_chat_response_result(result: Dict[str, Any]) -> Tuple[str, bool, Optional[Dict[str, Any]]]:
    raw_result = result.get("raw")
    if isinstance(raw_result, dict):
        raw_response = raw_result.get("response", "{}")
        resp_data: Any = None
        if isinstance(raw_response, dict):
            resp_data = raw_response
        else:
            try:
                resp_data = json.loads(raw_response)
            except Exception:
                resp_data = None
        if isinstance(resp_data, dict):
            raw_message = resp_data.get("message")
            if raw_message is None or (isinstance(raw_message, str) and not raw_message.strip()):
                raw_message = resp_data.get("error")
            if raw_message is None or (isinstance(raw_message, str) and not raw_message.strip()):
                raw_message = result.get("message") or "Input required."
            message = str(raw_message)
            requires_confirmation = bool(resp_data.get("requires_confirmation", False))
            ui_action = resp_data.get("ui_action") if isinstance(resp_data.get("ui_action"), dict) else None
            return message, requires_confirmation, ui_action
        if isinstance(resp_data, str):
            message = resp_data.strip()
            if message:
                return message, False, None
            return str(result.get("message") or "Input required."), False, None
        if isinstance(resp_data, (int, float, bool)):
            return str(resp_data), False, None
        if isinstance(resp_data, list):
            return json.dumps(resp_data), False, None
        raw_text = str(raw_response or "").strip()
        if raw_text in {"", "{}", "null"}:
            return str(result.get("message") or "Input required."), False, None
        return raw_text, False, None
    return str(result.get("message") or "Timed out waiting for Armorer Core response."), False, None


def _wait_for_chat_result(relay: InboxOutboxRelay, task_id: str, busy_message: str = "[bold cyan]🛡️  Armorer is thinking...") -> Dict[str, Any]:
    with console.status(busy_message) as status:
        return relay.wait_for_response(
            task_id,
            timeout=300,
            poll_interval=0.5,
            status_callback=lambda msg: status.update(_sanitize_bridge_user_text(str(msg or ""))[:240]),
        )


def _print_classic_chat_cleanup_note(relay: InboxOutboxRelay, *, ui_width: int) -> None:
    note = format_queue_cleanup_note(getattr(relay, "last_submit_cleanup", []))
    if not note:
        return
    console.print(Rule(style="dim black"), width=ui_width)
    console.print(f"[dim]{note}[/dim]")


def _run_classic_chat_interactive_command(command: str) -> str:
    try:
        args = shlex.split(command)
    except ValueError as exc:
        safe_detail = _sanitize_bridge_user_text(str(exc).strip() or exc.__class__.__name__)[:300]
        return f"Interactive command failed to parse: {safe_detail}"
    try:
        result = subprocess.run(args)
        rc = int(getattr(result, "returncode", 0))
        return f"Interactive command finished with exit code {rc}."
    except Exception as e:
        safe_detail = _sanitize_bridge_user_text(str(e).strip() or e.__class__.__name__)[:300]
        return f"Interactive command failed: {safe_detail}"


def _prompt_for_classic_chat_ui_action(action: Dict[str, Any]) -> Optional[str]:
    atype = str(action.get("type", "")).strip().lower()
    message = _sanitize_bridge_user_text(_ui_action_prompt_message(action))

    if atype == "select":
        opts = [str(opt) for opt in action.get("options", []) if str(opt).strip()]
        if not opts:
            return None
        choices = [questionary.Choice(title=_sanitize_bridge_user_text(opt)[:120], value=opt) for opt in opts]
        choices.append(questionary.Choice("Cancel setup", value="__cancel__"))
        selected = questionary.select(message, choices=choices).ask()
        if selected is None or selected == "__cancel__":
            return None
        return f"UI selection: {selected}"

    if atype == "confirm":
        confirmed = questionary.confirm(message, default=bool(action.get("default", True))).ask()
        if confirmed is None:
            return "UI confirmation: no"
        return "UI confirmation: yes" if confirmed else "UI confirmation: no"

    if atype == "text":
        default = str(action.get("default", "") or "").strip()
        sensitive = _is_sensitive_text_ui_action(action)
        prompt_factory = questionary.password if sensitive else questionary.text
        prompt_lines = [message]
        if sensitive and default:
            prompt_lines.append("Stored value available; press Enter to keep it.")
        prompt_lines.append("Type /cancel to abort.")
        prompt_message = "\n".join(prompt_lines)
        prompt_default = "" if sensitive else default
        while True:
            value = prompt_factory(prompt_message, default=prompt_default).ask()
            if value is None:
                return None
            value = str(value).strip()
            if value.lower() == "/cancel":
                return None
            if not value:
                if default:
                    value = "skip" if sensitive else default
                else:
                    console.print("[yellow]Input required.[/yellow]")
                    continue
            return f"UI input: {value}"

    if atype == "interactive_command":
        cmd = str(action.get("command", "")).strip()
        reason = _sanitize_bridge_user_text(str(action.get("reason", "")).strip())
        display_cmd = _sanitize_bridge_user_text(cmd)
        if not cmd:
            return "Interactive command was empty and could not be run."
        prompt_lines = [line for line in [message, reason] if line]
        prompt_lines.append(f"Command: {display_cmd}")
        run_now = questionary.confirm("\n\n".join(prompt_lines), default=True).ask()
        if not run_now:
            return "User canceled interactive command."
        return _run_classic_chat_interactive_command(cmd)

    return None


def _run_classic_chat_task(
    relay: InboxOutboxRelay,
    task_id: str,
    *,
    ui_width: int,
    metadata: Optional[Dict[str, Any]] = None,
) -> None:
    current_task_id = task_id
    try:
        while current_task_id:
            result = _wait_for_chat_result(relay, current_task_id)
            message, requires_confirmation, ui_action = _parse_chat_response_result(result)
            safe_message = _sanitize_bridge_user_text(str(message or ""))

            console.print()
            console.print(Panel(
                Markdown(safe_message),
                title="[bold cyan]🛡️  Armorer Core[/bold cyan]",
                border_style="cyan",
                padding=(1, 2)
            ))
            console.print()

            if ui_action:
                followup = _prompt_for_classic_chat_ui_action(ui_action)
                if followup is None:
                    followup = "cancel"
                if followup == "User canceled interactive command.":
                    console.print(Rule(style="dim black"), width=ui_width)
                    console.print("[yellow]Interactive command canceled.[/yellow]")
                    return
                if followup == "Interactive command was empty and could not be run.":
                    console.print(Rule(style="dim black"), width=ui_width)
                    console.print("[yellow]Interactive command could not be run because no command was provided.[/yellow]")
                    return
                if str(ui_action.get("type", "")).strip().lower() == "interactive_command":
                    safe_followup = _sanitize_bridge_user_text(str(followup or ""))[:300]
                    console.print(Rule(style="dim black"), width=ui_width)
                    console.print(f"[cyan]{safe_followup}[/cyan]")
                    return
                display_followup = _redact_ui_followup_for_display(ui_action, followup)
                safe_display_followup = _sanitize_bridge_user_text(str(display_followup or ""))
                console.print(Rule(style="dim black"), width=ui_width)
                console.print(f"👤 You: {safe_display_followup}")
                current_task_id = relay.submit_task(prompt=followup, source="cli", metadata=metadata)
                _print_classic_chat_cleanup_note(relay, ui_width=ui_width)
                continue

            if requires_confirmation:
                confirm = questionary.select(
                    "Select action:",
                    choices=["Yes, proceed", "No, cancel"]
                ).ask()
                console.print(Rule(style="dim black"), width=ui_width)
                if confirm and "Yes" in confirm:
                    console.print("👤 You: Yes")
                    current_task_id = relay.submit_task(prompt="Yes", source="cli", metadata=metadata)
                    _print_classic_chat_cleanup_note(relay, ui_width=ui_width)
                    continue
                console.print("👤 You: No")
                current_task_id = relay.submit_task(prompt="No", source="cli", metadata=metadata)
                _print_classic_chat_cleanup_note(relay, ui_width=ui_width)
                continue
            return
    except Exception as e:
        safe_detail = _sanitize_bridge_user_text(str(e).strip() or e.__class__.__name__)[:300]
        console.print(f"[red]Failed to contact Armorer Core: {safe_detail}[/red]")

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
    p = _armorer_config_dir() / "repair_memory.json"
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
    except Exception:
        pass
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
    try:
        _repair_memory_path().write_text(json.dumps(memory, indent=2))
    except Exception:
        # Repair memory is best-effort telemetry; runtime should continue even if
        # the operator home directory is not writable in the current environment.
        pass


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


def _extract_port_conflict(error_text: str) -> Optional[int]:
    t = str(error_text or "")
    m = re.search(r"Bind for 0\.0\.0\.0:(\d+)\s+failed:\s+port is already allocated", t, re.IGNORECASE)
    if m:
        try:
            return int(m.group(1))
        except Exception:
            return None
    return None


def _containers_using_port(port: int) -> List[str]:
    try:
        res = subprocess.run(
            ["docker", "ps", "--filter", f"publish={int(port)}", "--format", "{{.Names}}"],
            capture_output=True,
            text=True,
            check=False,
        )
        names = [ln.strip() for ln in (res.stdout or "").splitlines() if ln.strip()]
        return names
    except Exception:
        return []


def _docker_published_ports() -> set[int]:
    ports: set[int] = set()
    try:
        res = subprocess.run(
            ["docker", "ps", "--format", "{{.Ports}}"],
            capture_output=True,
            text=True,
            check=False,
        )
        for line in (res.stdout or "").splitlines():
            for m in re.finditer(r":(\d+)->", line):
                try:
                    ports.add(int(m.group(1)))
                except Exception:
                    continue
    except Exception:
        return ports
    return ports


def _next_free_port(start: int, used: set[int]) -> int:
    p = int(start)
    for _ in range(2000):
        if p not in used:
            return p
        p += 1
    return int(start)


def _upsert_env_values(env_path: Path, updates: Dict[str, str]) -> None:
    lines: list[str] = []
    existing: dict[str, str] = {}
    if env_path.exists():
        lines = env_path.read_text().splitlines()
        for line in lines:
            if "=" in line and not line.strip().startswith("#"):
                k, _ = line.split("=", 1)
                existing[k.strip()] = line
    else:
        env_path.parent.mkdir(parents=True, exist_ok=True)

    for key, value in updates.items():
        new_line = f"{key}={value}"
        if key in existing:
            for i, line in enumerate(lines):
                if line.startswith(f"{key}="):
                    lines[i] = new_line
                    break
        else:
            lines.append(new_line)
    env_path.write_text("\n".join(lines).strip() + "\n")


def _resolve_host_port_token(token: str, env: Dict[str, str]) -> tuple[Optional[int], Optional[str]]:
    t = str(token or "").strip()
    if not t:
        return None, None
    m = re.search(r"\$\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?::-\s*([^}]+))?\s*\}", t)
    if m:
        var = m.group(1)
        default = str(m.group(2) or "").strip()
        raw = str(env.get(var) or os.getenv(var) or default or "").strip()
        try:
            return int(raw), var
        except Exception:
            return None, var
    try:
        return int(t), None
    except Exception:
        return None, None


def _parse_host_port_from_string_port(spec: str, env: Dict[str, str]) -> tuple[Optional[int], Optional[str], Optional[int]]:
    s = str(spec or "").strip()
    if not s:
        return None, None, None
    core = s.split("/", 1)[0]
    parts: List[str] = []
    buf: List[str] = []
    brace_depth = 0
    i = 0
    while i < len(core):
        ch = core[i]
        if ch == "$" and i + 1 < len(core) and core[i + 1] == "{":
            brace_depth += 1
            buf.append(ch)
            i += 1
            buf.append(core[i])
        elif ch == "}" and brace_depth > 0:
            brace_depth -= 1
            buf.append(ch)
        elif ch == ":" and brace_depth == 0:
            parts.append("".join(buf).strip())
            buf = []
        else:
            buf.append(ch)
        i += 1
    parts.append("".join(buf).strip())
    if len(parts) < 2:
        return None, None, None
    host_idx = len(parts) - 2
    host_token = parts[host_idx]
    host_port, var_name = _resolve_host_port_token(host_token, env)
    return host_port, var_name, host_idx


def _auto_remap_conflicting_ports(install_dir: Path, target_port: Optional[int] = None) -> Dict[int, int]:
    compose_path = install_dir / "docker-compose.yml"
    if not compose_path.exists():
        compose_path = install_dir / "docker-compose.yaml"
    if not compose_path.exists():
        return {}

    try:
        data = yaml.safe_load(compose_path.read_text()) or {}
    except Exception:
        return {}
    services = data.get("services", {})
    if not isinstance(services, dict):
        return {}

    env_path = install_dir / ".env"
    env_map: Dict[str, str] = {}
    if env_path.exists():
        try:
            from dotenv import dotenv_values
            env_map = {k: str(v) for k, v in (dotenv_values(env_path) or {}).items() if k}
        except Exception:
            env_map = {}

    used = _docker_published_ports()
    updates: Dict[str, str] = {}
    remaps: Dict[int, int] = {}
    compose_changed = False

    for svc in services.values():
        if not isinstance(svc, dict):
            continue
        ports = svc.get("ports")
        if not isinstance(ports, list):
            continue
        new_ports: List[Any] = []
        for entry in ports:
            updated_entry = entry
            if isinstance(entry, str):
                host_port, var_name, host_idx = _parse_host_port_from_string_port(entry, env_map)
                if host_port is not None and (target_port is None or host_port == target_port) and host_port in used:
                    new_host = _next_free_port(host_port + 1000, used)
                    used.add(new_host)
                    remaps[host_port] = new_host
                    if var_name:
                        updates[var_name] = str(new_host)
                        env_map[var_name] = str(new_host)
                    elif host_idx is not None:
                        core = str(entry).split("/", 1)[0]
                        suffix = ""
                        if "/" in str(entry):
                            suffix = "/" + str(entry).split("/", 1)[1]
                        parts = [p.strip() for p in core.split(":")]
                        parts[host_idx] = str(new_host)
                        updated_entry = ":".join(parts) + suffix
                        compose_changed = True
                new_ports.append(updated_entry)
            elif isinstance(entry, dict):
                published = entry.get("published")
                host_port, var_name = _resolve_host_port_token(str(published or ""), env_map)
                if host_port is not None and (target_port is None or host_port == target_port) and host_port in used:
                    new_host = _next_free_port(host_port + 1000, used)
                    used.add(new_host)
                    remaps[host_port] = new_host
                    if var_name:
                        updates[var_name] = str(new_host)
                        env_map[var_name] = str(new_host)
                    else:
                        entry["published"] = new_host
                        compose_changed = True
                new_ports.append(entry)
            else:
                new_ports.append(entry)
        svc["ports"] = new_ports

    if updates:
        _upsert_env_values(env_path, updates)
    if compose_changed:
        compose_path.write_text(yaml.dump(data, sort_keys=False))
    return remaps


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


def _parse_compose_ps_entries(install_dir: Path) -> tuple[List[Dict[str, Any]], str]:
    try:
        res = subprocess.run(
            ["docker", "compose", "ps", "-a", "--format", "json"],
            cwd=install_dir,
            capture_output=True,
            text=True,
            timeout=10,
        )
        if res.returncode != 0:
            detail = ((res.stderr or "") + "\n" + (res.stdout or "")).strip()
            return [], detail
        if not res.stdout.strip():
            return [], ""
        raw = res.stdout.strip()
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, list):
                return [p for p in parsed if isinstance(p, dict)], ""
            if isinstance(parsed, dict):
                return [parsed], ""
        except json.JSONDecodeError:
            rows = []
            for line in raw.splitlines():
                try:
                    item = json.loads(line)
                    if isinstance(item, dict):
                        rows.append(item)
                except json.JSONDecodeError:
                    continue
            return rows, ""
    except Exception as exc:
        return [], str(exc)
    return [], ""


def _is_expected_zero_exit(service_name: str, exit_code: int) -> bool:
    name = (service_name or "").lower()
    if "cli" in name:
        return True
    if exit_code != 0:
        return False
    expected = ("migrate", "init", "setup", "seed", "job", "cli")
    return any(tok in name for tok in expected)


def _detect_stack_instability(install_dir: Path) -> Optional[str]:
    rows, _ps_error = _parse_compose_ps_entries(install_dir)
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


def _defined_compose_services(install_dir: Path) -> List[str]:
    compose_path = install_dir / "docker-compose.yml"
    if not compose_path.exists():
        compose_path = install_dir / "docker-compose.yaml"
    if not compose_path.exists():
        return []
    try:
        data = yaml.safe_load(compose_path.read_text()) or {}
        services = data.get("services", {})
        if not isinstance(services, dict):
            return []
        return [str(name) for name in services.keys()]
    except Exception:
        return []


def _recent_compose_diagnostics(install_dir: Path, services: Optional[List[str]] = None) -> str:
    details: List[str] = []
    try:
        ps_cmd = ["docker", "compose", "ps", "--all"]
        ps_result = subprocess.run(
            ps_cmd,
            cwd=install_dir,
            capture_output=True,
            text=True,
            timeout=15,
        )
        ps_text = ((ps_result.stdout or "") + (ps_result.stderr or "")).strip()
        if ps_text:
            details.append("compose ps:\n" + ps_text)
    except Exception:
        pass

    try:
        log_cmd = ["docker", "compose", "logs", "--tail", "60"]
        if services:
            log_cmd.extend(services)
        log_result = subprocess.run(
            log_cmd,
            cwd=install_dir,
            capture_output=True,
            text=True,
            timeout=20,
        )
        log_text = ((log_result.stdout or "") + (log_result.stderr or "")).strip()
        if log_text:
            details.append("recent logs:\n" + log_text)
    except Exception:
        pass

    return "\n\n".join(details).strip()


def _compose_service_state(install_dir: Path, service_name: str) -> tuple[str, bool]:
    try:
        res = subprocess.run(
            ["docker", "compose", "ps", "--format", "json"],
            cwd=install_dir,
            capture_output=True,
            text=True,
            timeout=8,
        )
        if res.returncode == 0 and (res.stdout or "").strip():
            entries: List[Dict[str, Any]] = []
            raw = (res.stdout or "").strip()
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, list):
                    entries = [item for item in parsed if isinstance(item, dict)]
                elif isinstance(parsed, dict):
                    entries = [parsed]
            except json.JSONDecodeError:
                for line in raw.splitlines():
                    try:
                        item = json.loads(line)
                        if isinstance(item, dict):
                            entries.append(item)
                    except json.JSONDecodeError:
                        continue
            for item in entries:
                if str(item.get("Service") or item.get("service") or "").strip() != service_name:
                    continue
                state = str(item.get("State") or item.get("state") or item.get("Status") or item.get("status") or "").strip()
                low = state.lower()
                return state or "unknown", low in {"running", "healthy"} or "running" in low or "healthy" in low
    except Exception:
        pass
    return "stopped", False


def _docker_daemon_unavailable(detail: str) -> bool:
    low_detail = str(detail or "").lower()
    markers = (
        "/var/run/docker.sock",
        "permission denied while trying to connect",
        "cannot connect to the docker daemon",
        "is the docker daemon running?",
        "error during connect: this error may indicate that the docker daemon is not running",
        "//./pipe/docker_engine",
    )
    return any(marker in low_detail for marker in markers)


def _docker_cli_missing(detail: str) -> bool:
    low_detail = str(detail or "").lower()
    windows_cli_missing = (
        "system cannot find the file specified" in low_detail
        and "docker" in low_detail
        and "//./pipe/docker_engine" not in low_detail
        and "docker_engine" not in low_detail
    )
    markers = (
        "docker: command not found",
        "no such file or directory: 'docker'",
        'no such file or directory: "docker"',
        "exec: \"docker\": executable file not found",
        "exec: \"docker\": file not found",
        "is not recognized as an internal or external command",
    )
    return windows_cli_missing or ("docker" in low_detail and any(marker in low_detail for marker in markers))


def _ensure_startup_services_ready(
    install_dir: Path,
    startup_services: List[str],
    timeout_seconds: int = 90,
    runtime_env: Optional[Dict[str, str]] = None,
) -> bool:
    services = [s for s in (startup_services or []) if s]
    if not services:
        return True
    startup_timeout = max(10, int(timeout_seconds))
    try:
        up = subprocess.run(
            ["docker", "compose", "up", "-d"] + services,
            cwd=install_dir,
            env=runtime_env,
            capture_output=True,
            text=True,
            timeout=startup_timeout,
        )
    except subprocess.TimeoutExpired as exc:
        timeout_value = int(exc.timeout) if exc.timeout is not None else startup_timeout
        console.print(
            f"[yellow]Failed to start prerequisite services:[/yellow] timed out after {timeout_value}s"
        )
        return False
    except Exception as exc:
        detail = str(exc).strip()
        console.print(f"[yellow]Failed to start prerequisite services:[/yellow] {detail[:600]}")
        if _docker_cli_missing(detail):
            console.print(
                "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
            )
        elif _docker_daemon_unavailable(detail):
            console.print(
                "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
            )
        return False
    if up.returncode != 0:
        detail = ((up.stderr or "") + "\n" + (up.stdout or "")).strip()
        console.print(f"[yellow]Failed to start prerequisite services:[/yellow] {detail[:600]}")
        if _docker_cli_missing(detail):
            console.print(
                "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
            )
        elif _docker_daemon_unavailable(detail):
            console.print(
                "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
            )
        return False

    # Keep gateway probe wait bounded for status/doctor flows so CLI runs
    # remain responsive even when startup profile requests a larger timeout.
    wait_budget = max(10, min(int(timeout_seconds), 75))
    deadline = time.time() + wait_budget
    while time.time() < deadline:
        rows, ps_error = _parse_compose_ps_entries(install_dir)
        if not rows:
            if ps_error:
                if _docker_cli_missing(ps_error):
                    console.print(f"[yellow]Failed to inspect prerequisite services:[/yellow] {ps_error[:600]}")
                    console.print(
                        "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
                    )
                    return False
                if _docker_daemon_unavailable(ps_error):
                    console.print(f"[yellow]Failed to inspect prerequisite services:[/yellow] {ps_error[:600]}")
                    console.print(
                        "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
                    )
                    return False
            time.sleep(1.5)
            continue
        state_by_service: Dict[str, Dict[str, Any]] = {}
        for row in rows:
            name = str(row.get("Service", row.get("Name", "")) or "").strip()
            if name:
                state_by_service[name] = row
        all_ready = True
        for svc in services:
            row = state_by_service.get(svc)
            if not row:
                all_ready = False
                break
            state = str(row.get("State", "")).lower()
            health = str(row.get("Health", "")).lower()
            status_text = str(row.get("Status", "")).lower()
            if "restarting" in state or "exited" in state:
                all_ready = False
                break
            # If a healthcheck exists, wait for healthy rather than starting.
            if health and health != "healthy":
                all_ready = False
                break
            # Some compose versions only expose health state in Status text.
            if "health:" in status_text and "healthy" not in status_text:
                all_ready = False
                break
            if "running" not in state and "up" not in str(row.get("Status", "")).lower():
                all_ready = False
                break
        if all_ready:
            return True
        time.sleep(1.5)

    details = _recent_compose_diagnostics(install_dir, services)
    console.print("[yellow]Startup services did not become ready in time.[/yellow]")
    if details:
        console.print(f"[dim]{details}[/dim]")
    return False


def _should_ensure_prereq_services(
    prereq_services: List[str],
    service_name: Optional[str],
) -> bool:
    services = [s for s in (prereq_services or []) if s]
    if not services:
        return False
    selected = str(service_name or "").strip()
    # If the selected shortcut already targets a prerequisite daemon service,
    # avoid pre-starting it separately to prevent duplicate-instance collisions.
    if selected and selected in services:
        return False
    return True


def _openclaw_gateway_exec_override(
    agent: str,
    service_name: Optional[str],
    run_args: List[str],
) -> Optional[List[str]]:
    """Route selected OpenClaw CLI checks through the running gateway container."""
    if _infer_agent_id(agent) != "openclaw":
        return None
    if str(service_name or "").strip() != "openclaw-cli":
        return None
    if not run_args:
        return None
    head = str(run_args[0]).strip().lower()
    if head not in {"status", "doctor", "health", "gateway"}:
        return None
    if not _openclaw_is_read_only_check(run_args):
        return None
    return ["docker", "compose", "exec", "-T", "openclaw-gateway", "node", "dist/index.js"] + run_args


def _openclaw_is_read_only_check(run_args: List[str]) -> bool:
    if not run_args:
        return False
    head = str(run_args[0]).strip().lower()
    if head in {"status", "doctor", "health"}:
        return True
    if head == "gateway" and len(run_args) > 1:
        sub = str(run_args[1]).strip().lower()
        return sub in {"probe", "status", "health"}
    return False


def _wait_openclaw_gateway_reachable(
    compose_dir: Path,
    run_env: Dict[str, str],
    timeout_seconds: int = 60,
) -> bool:
    setattr(_wait_openclaw_gateway_reachable, "last_failure_is_fatal", False)

    def _report_probe_failure(detail: str) -> None:
        clean_detail = str(detail or "").strip()
        if clean_detail:
            console.print(f"[yellow]OpenClaw gateway probe failed:[/yellow] {clean_detail[:600]}")
        else:
            console.print("[yellow]OpenClaw gateway probe failed.[/yellow]")
        if _docker_cli_missing(clean_detail):
            console.print(
                "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
            )
        elif _docker_daemon_unavailable(clean_detail):
            console.print(
                "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
            )

    # Keep probe waits bounded so read-only status checks do not feel stuck
    # when startup timeout is configured aggressively high.
    wait_budget = max(10, min(int(timeout_seconds), 75))
    deadline = time.time() + wait_budget
    probe_cmd = [
        "docker",
        "compose",
        "exec",
        "-T",
        "openclaw-gateway",
        "node",
        "dist/index.js",
        "gateway",
        "probe",
    ]
    while time.time() < deadline:
        remaining = max(1, int(deadline - time.time()))
        probe_timeout = min(8, remaining)
        try:
            res = subprocess.run(
                probe_cmd,
                cwd=compose_dir,
                env=run_env,
                capture_output=True,
                text=True,
                timeout=probe_timeout,
            )
        except subprocess.TimeoutExpired:
            # Treat transient probe hangs as not-yet-ready and keep retrying
            # within the overall gateway wait budget.
            time.sleep(1)
            continue
        except Exception as exc:
            detail = str(exc).strip()
            if _docker_daemon_unavailable(detail) or _docker_cli_missing(detail):
                setattr(_wait_openclaw_gateway_reachable, "last_failure_is_fatal", True)
                _report_probe_failure(detail)
                return False
            time.sleep(1)
            continue
        out = ((res.stdout or "") + "\n" + (res.stderr or "")).strip()
        low_out = out.lower()
        if "reachable: yes" in low_out:
            return True
        # Fatal Docker daemon/socket errors are not transient probe misses.
        # Fail fast to avoid waiting the full timeout when exec cannot run.
        if _docker_daemon_unavailable(low_out) or _docker_cli_missing(low_out):
            setattr(_wait_openclaw_gateway_reachable, "last_failure_is_fatal", True)
            _report_probe_failure(out)
            return False
        time.sleep(2)
    return False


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
    apps = _list_apps_with_openclaw_fallback(registry) if needle == "openclaw" else registry.list_apps()
    out: List[AppMetadata] = []
    for app in apps:
        app_id = (app.agent_id or app.name or "").lower()
        if app_id == needle:
            out.append(app)
    return out


def _looks_like_openclaw_runtime_dir(path: Path) -> bool:
    target = Path(path)
    return target.exists() and (
        (target / "docker-compose.yml").exists()
        or (target / "docker-compose.yaml").exists()
        or (target / ".openclaw" / "openclaw.json").exists()
    )


def _resolve_openclaw_runtime_dir(install_dir: Path, compose_subdir: str = ".") -> Optional[Path]:
    root = Path(install_dir)
    candidates = [root.resolve()]
    if compose_subdir not in {"", "."}:
        candidates.insert(0, (root / compose_subdir).resolve())
    for candidate in candidates:
        if _looks_like_openclaw_runtime_dir(candidate):
            return candidate
    return None


def _fallback_openclaw_default_app(registry: AppRegistry, agent: str) -> Optional[AppMetadata]:
    requested = str(agent or "").strip()
    if requested != "openclaw" or _infer_agent_id(requested) != "openclaw":
        return None

    playbook = resolve_playbook("openclaw")
    compose_subdir = str(getattr(playbook, "compose_subdir", ".") or ".").strip() or "."
    monitor_targets = [str(x) for x in (getattr(playbook, "monitor_targets", []) or []) if str(x).strip()]
    monitoring_mode = str(getattr(playbook, "monitoring_mode", "hybrid") or "hybrid").strip().lower() or "hybrid"
    run_commands = [
        {
            "label": str(cmd.label),
            "service": str(cmd.service),
            "command": str(cmd.command),
            "category": str(cmd.category or "run"),
            "description": str(cmd.description or ""),
        }
        for cmd in (getattr(playbook, "run_commands", []) or [])
        if str(getattr(cmd, "command", "") or "").strip() and str(getattr(cmd, "service", "") or "").strip()
    ]

    candidates: List[Path] = []
    seen: set[str] = set()

    def _add(path: Path) -> None:
        key = str(path)
        if key in seen:
            return
        seen.add(key)
        candidates.append(path)

    host_root = str(os.getenv("HOST_PROJECT_ROOT") or "").strip()
    if host_root:
        _add((Path(host_root) / "installed" / "openclaw").resolve())
    _add((Path.cwd() / "installed" / "openclaw").resolve())
    _add(Path("/app/installed") / "openclaw")
    _add((Path.home() / "workplace" / "SecureNeural" / "Armorer" / "installed" / "openclaw").resolve())

    for install_root in candidates:
        compose_dir = _resolve_openclaw_runtime_dir(install_root, compose_subdir)
        if compose_dir is not None:
            app_meta = AppMetadata(
                name="openclaw",
                install_path=str(compose_dir),
                agent_id="openclaw",
                monitor_targets=monitor_targets,
                monitoring_mode=monitoring_mode,
                run_commands=run_commands,
            )
            _try_persist_registry_app_metadata(
                registry,
                app_meta,
                context="openclaw install-root fallback",
                warn=False,
            )
            return registry.get_app("openclaw") or app_meta
    return None


def _get_app_with_openclaw_fallback(registry: AppRegistry, name: str) -> Optional[AppMetadata]:
    requested = str(name or "").strip()
    app_meta = registry.get_app(requested)
    if requested != "openclaw" or _infer_agent_id(requested) != "openclaw":
        return app_meta

    playbook = resolve_playbook("openclaw")
    compose_subdir = str(getattr(playbook, "compose_subdir", ".") or ".").strip() or "."
    if app_meta is not None:
        install_dir = _resolve_install_path(app_meta.install_path)
        if _resolve_openclaw_runtime_dir(install_dir, compose_subdir) is not None:
            return app_meta

    fallback = _fallback_openclaw_default_app(registry, requested)
    return fallback or app_meta


def _list_apps_with_openclaw_fallback(registry: AppRegistry) -> List[AppMetadata]:
    apps = registry.list_apps()
    fallback = _fallback_openclaw_default_app(registry, "openclaw")
    if fallback is None:
        return apps

    playbook = resolve_playbook("openclaw")
    compose_subdir = str(getattr(playbook, "compose_subdir", ".") or ".").strip() or "."

    def _is_live_default_openclaw(app_meta: AppMetadata) -> bool:
        if str(app_meta.name or "").strip() != "openclaw":
            return False
        if _infer_agent_id(str(app_meta.agent_id or app_meta.name or "")) != "openclaw":
            return False
        install_dir = _resolve_install_path(app_meta.install_path)
        return _resolve_openclaw_runtime_dir(install_dir, compose_subdir) is not None

    refreshed_apps = registry.list_apps()
    if any(_is_live_default_openclaw(app_meta) for app_meta in refreshed_apps):
        return refreshed_apps

    merged: List[AppMetadata] = []
    replaced_default = False
    for app_meta in refreshed_apps:
        if str(app_meta.name or "").strip() == "openclaw" and _infer_agent_id(str(app_meta.agent_id or app_meta.name or "")) == "openclaw":
            if not replaced_default:
                merged.append(fallback)
                replaced_default = True
            continue
        merged.append(app_meta)
    if not replaced_default:
        merged.append(fallback)
    return merged


def _print_agent_not_found(agent: str) -> None:
    console.print(
        f"[red]Error: Agent '{agent}' not found.[/red]  Run [bold]armorer list[/bold] to see installed agents."
    )
    if _infer_agent_id(agent) == "openclaw":
        console.print(
            "[dim]OpenClaw is not installed for this environment. Ask Armorer chat/TUI to "
            "`install openclaw`, or run `armorer install openclaw --yes`.[/dim]"
        )


def _can_reinstall_stale_default_openclaw_alias(
    registry: AppRegistry,
    agent: str,
    instance_name: str,
) -> bool:
    alias = str(instance_name or "").strip()
    if alias != "openclaw" or _infer_agent_id(agent) != "openclaw":
        return False
    app_meta = registry.get_app(alias)
    if app_meta is None:
        return False
    install_dir = _resolve_install_path(app_meta.install_path)
    playbook = resolve_playbook("openclaw")
    compose_subdir = str(getattr(playbook, "compose_subdir", ".") or ".").strip() or "."
    if _resolve_openclaw_runtime_dir(install_dir, compose_subdir) is not None:
        return False
    return _fallback_openclaw_default_app(registry, alias) is None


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


def _ensure_runtime_path_env_defaults(install_dir: Path) -> None:
    needed = _runtime_path_env_defaults(install_dir)
    if not needed:
        return
    _persist_runtime_path_env_defaults(install_dir, needed)


def _runtime_path_env_defaults(install_dir: Path) -> Dict[str, str]:
    compose_path = install_dir / "docker-compose.yml"
    if not compose_path.exists():
        compose_path = install_dir / "docker-compose.yaml"
    if not compose_path.exists():
        return {}
    try:
        compose_text = compose_path.read_text()
    except Exception:
        return {}
    agent_name = install_dir.name
    hints = load_agent_hints(agent_name)
    defaults = hints.get("env_defaults", {}) if isinstance(hints, dict) else {}
    if not isinstance(defaults, dict):
        defaults = {}
    return {k: v for k, v in defaults.items() if f"${{{k}" in compose_text}


def _persist_runtime_path_env_defaults(install_dir: Path, needed: Dict[str, str]) -> None:
    agent_name = install_dir.name
    hints = load_agent_hints(agent_name)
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
                if not target.exists():
                    if isinstance(content, (dict, list)):
                        target.write_text(json.dumps(content, indent=2) + "\n")
                    else:
                        target.write_text(str(content))
                    console.print(f"[dim]Created bootstrap file: {target.name}[/dim]")
            except Exception:
                continue


def _ensure_runtime_local_images(install_dir: Path, runtime_env: Optional[Dict[str, str]] = None) -> None:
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
    env_values: Dict[str, str] = {}
    try:
        from dotenv import dotenv_values
        env_path = install_dir / ".env"
        if env_path.exists():
            env_values = {
                str(k): str(v)
                for k, v in dotenv_values(env_path).items()
                if k and v is not None
            }
    except Exception:
        env_values = {}
    if isinstance(runtime_env, dict):
        env_values.update(
            {
                str(k): str(v)
                for k, v in runtime_env.items()
                if k and v is not None
            }
        )

    for svc_name, cfg in services.items():
        if not isinstance(cfg, dict):
            continue
        image = cfg.get("image")
        if not isinstance(image, str):
            continue
        image = image.strip()
        if "${" in image:
            # Resolve common compose image refs like:
            #   ${OPENCLAW_IMAGE:-openclaw:local}
            #   ${SOME_IMAGE}
            full_ref = re.match(r"^\$\{([A-Z_][A-Z0-9_]*)(?::-(.+))?\}$", image)
            if full_ref:
                var_name = full_ref.group(1)
                resolved = (os.environ.get(var_name) or env_values.get(var_name) or "").strip()
                if not resolved:
                    console.print(
                        f"[yellow]Runtime image variable '{var_name}' is not set for service '{svc_name}'. "
                        "Skipping implicit fallback image resolution.[/yellow]"
                    )
                    continue
                image = resolved
            else:
                # Unhandled interpolation pattern; do not guess defaults.
                continue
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
    run_env.setdefault("UID", str(os.getuid()))
    run_env.setdefault("GID", str(os.getgid()))
    if not os.path.exists("/.dockerenv"):
        return run_env
    from dotenv import dotenv_values
    env_vars = dotenv_values(install_dir / ".env")
    for key, val in env_vars.items():
        if val and (val.startswith("/") or val.startswith("./") or val.startswith("../")):
            abs_p = (install_dir / val).resolve()
            host_p = _resolve_install_path(str(abs_p), to_host=True)
            run_env[key] = str(host_p)
    # Defensive remap: if any compose path variable still points to /app inside sandbox,
    # force conversion back to host absolute path.
    for key in ("OPENCLAW_CONFIG_DIR", "OPENCLAW_WORKSPACE_DIR"):
        cur = str(run_env.get(key) or "").strip()
        if cur.startswith("/app/"):
            run_env[key] = str(_resolve_install_path(cur, to_host=True))
    return run_env


def _runtime_security_approval_path(install_dir: Path) -> Path:
    return install_dir / ".armorer" / "runtime-security-approvals.json"


def _load_runtime_security_approvals(install_dir: Path) -> Dict[str, bool]:
    approval_path = _runtime_security_approval_path(install_dir)
    if not approval_path.exists():
        return {}
    try:
        data = json.loads(approval_path.read_text())
        if isinstance(data, dict):
            return {str(k): bool(v) for k, v in data.items()}
    except Exception:
        return {}
    return {}


def _save_runtime_security_approvals(install_dir: Path, approvals: Dict[str, bool]) -> None:
    approval_path = _runtime_security_approval_path(install_dir)
    try:
        approval_path.parent.mkdir(parents=True, exist_ok=True)
        approval_path.write_text(json.dumps(approvals, indent=2) + "\n")
    except Exception:
        pass


def _detect_runtime_security_changes(compose_dir: Path) -> List[Dict[str, str]]:
    compose_path = compose_dir / "docker-compose.yml"
    if not compose_path.exists():
        compose_path = compose_dir / "docker-compose.yaml"
    if not compose_path.exists():
        return []
    try:
        data = yaml.safe_load(compose_path.read_text()) or {}
    except Exception:
        return []
    services = data.get("services", {})
    if not isinstance(services, dict):
        return []

    findings: Dict[str, Dict[str, str]] = {}

    def add_change(change_id: str, summary: str, reason: str) -> None:
        findings.setdefault(change_id, {"id": change_id, "summary": summary, "reason": reason})

    for svc_name, svc in services.items():
        if not isinstance(svc, dict):
            continue
        volumes = svc.get("volumes") or []
        if not isinstance(volumes, list):
            volumes = [volumes]
        for vol in volumes:
            raw = ""
            if isinstance(vol, str):
                raw = vol
            elif isinstance(vol, dict):
                raw = str(vol.get("source") or "")
            if "/var/run/docker.sock" in raw:
                add_change(
                    "docker_socket",
                    "Docker socket access",
                    f"Service '{svc_name}' mounts the host Docker socket and can control host containers.",
                )

        if bool(svc.get("privileged")):
            add_change(
                "privileged",
                "Privileged container",
                f"Service '{svc_name}' requests privileged mode and broad kernel/device access.",
            )

        if str(svc.get("network_mode") or "").strip().lower() == "host":
            add_change(
                "host_network",
                "Host network access",
                f"Service '{svc_name}' uses host networking and bypasses network isolation.",
            )

        if str(svc.get("pid") or "").strip().lower() == "host":
            add_change(
                "host_pid",
                "Host PID namespace",
                f"Service '{svc_name}' shares the host PID namespace.",
            )

        cap_add = svc.get("cap_add") or []
        if isinstance(cap_add, str):
            cap_add = [cap_add]
        if cap_add:
            caps = ", ".join(str(c) for c in cap_add)
            add_change(
                "extra_capabilities",
                "Extra Linux capabilities",
                f"Service '{svc_name}' adds Linux capabilities: {caps}.",
            )

    return list(findings.values())


def _ensure_runtime_security_approvals(
    agent: str,
    install_dir: Path,
    compose_dir: Path,
    requested: Optional[List[str]] = None,
) -> None:
    changes = _detect_runtime_security_changes(compose_dir)
    if not changes:
        return

    approvals = _load_runtime_security_approvals(install_dir)
    requested_set = {str(item).strip() for item in (requested or []) if str(item).strip()}

    missing = [change for change in changes if not approvals.get(change["id"]) and change["id"] not in requested_set]
    if not missing:
        if requested_set:
            for change in changes:
                if change["id"] in requested_set:
                    approvals[change["id"]] = True
            _save_runtime_security_approvals(install_dir, approvals)
        return

    if sys.stdin.isatty():
        console.print("[yellow]Runtime security approval required:[/yellow]")
        for change in missing:
            console.print(f"- [bold]{change['summary']}[/bold]: {change['reason']}")
        if not _ui_confirm(f"Approve these security changes for '{agent}' and continue?", default=False):
            raise typer.Exit(1)
        for change in missing:
            approvals[change["id"]] = True
        _save_runtime_security_approvals(install_dir, approvals)
        console.print("[dim]Recorded runtime security approvals for this installation.[/dim]")
        return

    required = " ".join(f"--approve-security-change {change['id']}" for change in missing)
    console.print("[red]Runtime security approval required before starting this agent.[/red]")
    for change in missing:
        console.print(f"- [bold]{change['summary']}[/bold]: {change['reason']}")
    console.print(f"[dim]Retry with: armorer run {agent} {required}[/dim]")
    raise typer.Exit(1)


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
    label_part = _truncate_menu_text(label, 30)
    desc_room = max(16, max_width - 34)
    desc_part = _truncate_menu_text(desc, desc_room)
    return f"{label_part:<30}  {desc_part}"


def _menu_section(title: str) -> Any:
    return Separator(f"━━ {title} ━━")


def _is_setup_run_command(cmd: Dict[str, Any]) -> bool:
    category = str(cmd.get("category", "") or "").lower()
    label = str(cmd.get("label", "") or "").lower()
    command = str(cmd.get("command", "") or "").lower()
    if category == "setup":
        return True
    return any(k in f"{label} {command}" for k in ("setup", "onboard", "configure", "init", "wizard", "migrate"))


def _first_setup_run_command(run_commands: Optional[List[Dict[str, Any]]]) -> Optional[Dict[str, Any]]:
    for cmd in run_commands or []:
        if _is_setup_run_command(cmd):
            return cmd
    return None


def _resolve_openclaw_install_dir(agent: str) -> Optional[Path]:
    registry = AppRegistry()
    app = registry.get_app(agent)
    if not app:
        return None
    install_dir = Path(str(app.install_path or "")).expanduser()
    if not install_dir.exists():
        return None
    return install_dir


def _extract_json_object(text: str) -> Optional[Any]:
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


def _openclaw_runtime_mount_path(install_dir: Path, run_env: Dict[str, str], env_key: str, default_relative: str) -> Path:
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


def _openclaw_runtime_image(install_dir: Path, run_env: Dict[str, str]) -> str:
    from dotenv import dotenv_values

    image = str(run_env.get("OPENCLAW_IMAGE") or "").strip()
    if image:
        return image
    env_values = dotenv_values(install_dir / ".env")
    image = str(env_values.get("OPENCLAW_IMAGE") or "").strip()
    return image or "openclaw:local"


def _openclaw_provider_models(agent: str, provider: str) -> Tuple[List[Dict[str, Any]], Optional[str]]:
    install_dir = _resolve_openclaw_install_dir(agent)
    if install_dir is None:
        return [], "OpenClaw install directory is unavailable."

    run_env = _build_runtime_env(install_dir)
    compose_cmd = [
        "docker",
        "compose",
        "run",
        "--rm",
        "-T",
        "--no-deps",
        "openclaw-cli",
        "models",
        "list",
        "--all",
        "--provider",
        provider,
        "--json",
    ]

    def _run_models(cmd: List[str]) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            cmd,
            cwd=install_dir,
            env=run_env,
            capture_output=True,
            text=True,
            timeout=120,
        )

    try:
        res = _run_models(compose_cmd)
    except Exception as exc:
        return [], f"OpenClaw model discovery failed: {exc}"

    output = "\n".join(part for part in ((res.stdout or "").strip(), (res.stderr or "").strip()) if part).strip()
    compose_failed = res.returncode != 0
    if compose_failed:
        config_dir = _openclaw_runtime_mount_path(install_dir, run_env, "OPENCLAW_CONFIG_DIR", ".openclaw")
        workspace_dir = _openclaw_runtime_mount_path(install_dir, run_env, "OPENCLAW_WORKSPACE_DIR", "workspace")
        image = _openclaw_runtime_image(install_dir, run_env)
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

    payload = _extract_json_object(res.stdout or output)
    if not isinstance(payload, dict):
        return [], "OpenClaw did not return parseable model data."
    models = payload.get("models")
    if not isinstance(models, list):
        return [], "OpenClaw model response did not include a models list."
    normalized = [item for item in models if isinstance(item, dict)]
    return normalized, None


def _openclaw_discovered_catalog(agent: str) -> Tuple[List[Dict[str, Any]], Optional[str]]:
    install_dir = _resolve_openclaw_install_dir(agent)
    if install_dir is None:
        return [], "OpenClaw install directory is unavailable."

    run_env = _build_runtime_env(install_dir)
    compose_cmd = [
        "docker",
        "compose",
        "run",
        "--rm",
        "-T",
        "--no-deps",
        "openclaw-cli",
        "models",
        "list",
        "--all",
        "--json",
    ]

    def _run_models(cmd: List[str]) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            cmd,
            cwd=install_dir,
            env=run_env,
            capture_output=True,
            text=True,
            timeout=120,
        )

    try:
        res = _run_models(compose_cmd)
    except Exception as exc:
        return [], f"OpenClaw model catalog discovery failed: {exc}"

    output = "\n".join(part for part in ((res.stdout or "").strip(), (res.stderr or "").strip()) if part).strip()
    if res.returncode != 0:
        config_dir = _openclaw_runtime_mount_path(install_dir, run_env, "OPENCLAW_CONFIG_DIR", ".openclaw")
        workspace_dir = _openclaw_runtime_mount_path(install_dir, run_env, "OPENCLAW_WORKSPACE_DIR", "workspace")
        image = _openclaw_runtime_image(install_dir, run_env)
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

    payload = _extract_json_object(res.stdout or output)
    if not isinstance(payload, dict):
        return [], "OpenClaw did not return parseable model catalog data."
    models = payload.get("models")
    if not isinstance(models, list):
        return [], "OpenClaw model catalog response did not include a models list."
    normalized = [item for item in models if isinstance(item, dict)]
    return normalized, None


def _openclaw_discovered_providers(models: List[Dict[str, Any]]) -> List[str]:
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


def _normalize_openclaw_provider_id(provider: str) -> str:
    value = str(provider or "").strip().lower()
    return {
        "google": "gemini",
    }.get(value, value)


def _openclaw_model_choice(provider: str, entry: Dict[str, Any]) -> Optional[Any]:
    key = str(entry.get("key") or "").strip()
    if not key:
        return None
    prefix = f"{provider}/"
    model_id = key[len(prefix) :] if key.startswith(prefix) else key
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
        title += "  " + " · ".join(hints)
    return _ui_choice(_truncate_menu_text(title, 110), model_id)


def _parse_telegram_allow_ids(raw: str) -> List[str]:
    ids: List[str] = []
    for token in re.split(r"[\s,]+", str(raw or "").strip()):
        if not token:
            continue
        token = token.strip()
        if token not in ids:
            ids.append(token)
    return ids


def _run_openclaw_telegram_pairing(agent: str) -> None:
    from armorer.apps.openclaw import (
        discover_openclaw_pairing_requests,
        seed_openclaw_telegram_allowlist,
        verify_openclaw_channels,
    )
    from armorer.tools.app_setup import apply_openclaw_config

    install_dir = _resolve_openclaw_install_dir(agent)
    if install_dir is None or not sys.stdin.isatty():
        return
    gateway_state, gateway_running = _compose_service_state(install_dir, "openclaw-gateway")
    if not gateway_running:
        console.print(
            f"[yellow]Telegram pairing cannot continue yet because the OpenClaw gateway is not running (current state: {gateway_state}). Start or repair the gateway first, then retry pairing.[/yellow]"
        )
        return

    pending_requests = discover_openclaw_pairing_requests(install_dir, "telegram")
    if pending_requests:
        console.print(
            Panel(
                "[bold cyan]Telegram Pairing[/bold cyan]\n"
                "A Telegram pairing request is already pending. Paste the code from Telegram to approve it now.",
                border_style="cyan",
                expand=False,
            )
        )
    else:
        console.print(
            Panel(
                "[bold cyan]Telegram Pairing[/bold cyan]\n"
                "Send a message to your Telegram bot now. When it gives you a pairing code, paste it here so Armorer can approve it immediately.",
                border_style="cyan",
                expand=False,
            )
        )

    pairing_code = _ui_text("Telegram pairing code:", default="")
    code = re.sub(r"\s+", "", str(pairing_code or "")).upper()
    if not code:
        console.print("[yellow]Telegram pairing is still pending. Run Armorer-Managed Setup again when you have the pairing code.[/yellow]")
        return
    matched_request = None
    for request in pending_requests:
        if str(request.get("code") or "").strip().upper() == code:
            matched_request = request
            break

    with console.status("[bold cyan]Approving Telegram pairing...[/bold cyan]"):
        pairing_result = apply_openclaw_config(
            agent,
            pairing_codes={"telegram": code},
            bind_channels=False,
        )
    pairing_status = ((pairing_result.get("pairing_approval") or {}).get("statuses") or {}).get("telegram") or {}
    if not pairing_status.get("approved"):
        detail = str(pairing_status.get("detail") or "").strip()
        if not detail:
            warnings = pairing_result.get("warnings") or []
            detail = str(warnings[0]).strip() if warnings else "unknown error"
        console.print(f"[yellow]Telegram pairing approval failed:[/yellow] {detail}")
        return

    detected_account_id = str((matched_request or {}).get("account_id") or "").strip()
    auto_seed_result = None
    if detected_account_id:
        extra_ids: List[str] = []
        if _ui_confirm("Add more Telegram allowlist IDs now?", default=False):
            raw_extra = _ui_text("Additional Telegram ID(s) (comma-separated, blank to skip):", default="") or ""
            extra_ids = _parse_telegram_allow_ids(raw_extra)
        with console.status("[bold cyan]Updating Telegram allowlist...[/bold cyan]"):
            auto_seed_result = seed_openclaw_telegram_allowlist(
                install_dir,
                account_id=detected_account_id,
                extra_ids=extra_ids,
            )
        for warning in auto_seed_result.get("warnings") or []:
            console.print(f"[yellow]{warning}[/yellow]")
        if auto_seed_result.get("ok"):
            seeded_ids = [str(v).strip() for v in auto_seed_result.get("seeded_ids") or [] if str(v).strip()]
            allow_from = [str(v).strip() for v in auto_seed_result.get("allow_from") or [] if str(v).strip()]
            if seeded_ids:
                console.print(
                    f"[green]✓ Added Telegram allowlist ID(s):[/green] {', '.join(seeded_ids)}"
                )
            if allow_from:
                console.print(
                    f"[dim]Telegram allowFrom now includes:[/dim] {', '.join(allow_from)}"
                )
    else:
        console.print(
            "[yellow]Telegram pairing was approved, but OpenClaw did not provide a sender account ID for automatic allowlist seeding.[/yellow]"
        )
        if _ui_confirm("Add Telegram allowlist IDs manually now?", default=True):
            raw_ids = _ui_text("Telegram ID(s) to allow (comma-separated, blank to skip):", default="") or ""
            manual_ids = _parse_telegram_allow_ids(raw_ids)
            if manual_ids:
                with console.status("[bold cyan]Updating Telegram allowlist...[/bold cyan]"):
                    auto_seed_result = seed_openclaw_telegram_allowlist(
                        install_dir,
                        account_id=manual_ids[0],
                        extra_ids=manual_ids[1:],
                    )
                for warning in auto_seed_result.get("warnings") or []:
                    console.print(f"[yellow]{warning}[/yellow]")
                if auto_seed_result.get("ok"):
                    allow_from = [str(v).strip() for v in auto_seed_result.get("allow_from") or [] if str(v).strip()]
                    if allow_from:
                        console.print(
                            f"[dim]Telegram allowFrom now includes:[/dim] {', '.join(allow_from)}"
                        )

    with console.status("[bold cyan]Verifying Telegram...[/bold cyan]"):
        channel_verify = verify_openclaw_channels(install_dir, ["telegram"])
    telegram_status = (channel_verify.get("statuses") or {}).get("telegram") or {}
    if telegram_status.get("verified"):
        console.print("[green]✓ Telegram is paired and verified.[/green]")
        return

    detail = str(telegram_status.get("detail") or "").strip() or "verification is still pending"
    console.print(f"[yellow]Telegram pairing was approved, but verification is not complete yet:[/yellow] {detail}")


def _run_armorer_managed_openclaw_setup(agent: str) -> int:
    from armorer.tools.app_setup import (
        apply_openclaw_config,
        get_openclaw_setup_context,
        validate_openclaw_selection,
    )

    with console.status("[bold cyan]Loading OpenClaw setup...[/bold cyan]"):
        context = get_openclaw_setup_context(agent)
    if not context.get("ok"):
        console.print(f"[red]{context.get('message', 'OpenClaw setup is unavailable.')}[/red]")
        return 1

    current = dict(context.get("current_config") or {})
    options = dict(context.get("options") or {})
    provider_defaults = dict(options.get("provider_default_models") or {})
    credentials = dict(context.get("credentials") or {})
    channel_state = dict((context.get("state_summary") or {}).get("channel_state") or {})
    current_enabled_skills = set(str(v) for v in (current.get("enabled_skills") or []) if str(v).strip())

    current_provider = _normalize_openclaw_provider_id(str(current.get("primary_provider") or "").strip())
    with console.status("[bold cyan]Loading OpenClaw providers...[/bold cyan]"):
        discovered_catalog, catalog_error = _openclaw_discovered_catalog(agent)
    if catalog_error:
        console.print(f"[yellow]{catalog_error}[/yellow]")
    provider_choices = [
        _normalize_openclaw_provider_id(provider)
        for provider in _openclaw_discovered_providers(discovered_catalog)
    ]
    provider_choices = list(dict.fromkeys([provider for provider in provider_choices if provider]))
    if not provider_choices:
        provider_choices = [str(v) for v in options.get("providers") or [] if str(v).strip()]
    if current_provider and current_provider not in provider_choices:
        provider_choices = [current_provider, *provider_choices]
    current_provider = str(current_provider or provider_choices[0] if provider_choices else "openai")
    provider = _ui_select("Model provider:", provider_choices, default=current_provider) if provider_choices else current_provider
    if not provider:
        return 1

    model_default = str(provider_defaults.get(provider) or current.get("default_model") or "").strip()
    current_model = str(current.get("default_model") or "").strip()
    discovered_models = []
    if discovered_catalog and not catalog_error:
        for entry in discovered_catalog:
            key = str(entry.get("key") or "").strip()
            if "/" not in key:
                continue
            raw_provider, _ = key.split("/", 1)
            if _normalize_openclaw_provider_id(raw_provider) != provider:
                continue
            discovered_models.append(entry)
    if not discovered_models:
        with console.status(f"[bold cyan]Loading models for {provider}...[/bold cyan]"):
            discovered_models, discovery_error = _openclaw_provider_models(agent, provider)
        if discovery_error:
            console.print(f"[yellow]{discovery_error}[/yellow]")
    else:
        discovery_error = None
    if not discovered_models:
        console.print(
            f"[yellow]OpenClaw did not return any discovered models for provider '{provider}'. Enter the exact model id manually if you want to continue.[/yellow]"
        )

    model_choices: List[Any] = []
    seen_model_ids = set()
    if not discovered_models and current_provider == provider and current_model:
        current_choice = _ui_choice(
            _truncate_menu_text(f"{current_model}  current selection", 110),
            current_model,
        )
        model_choices.append(current_choice)
        seen_model_ids.add(current_model)
    for entry in discovered_models:
        choice = _openclaw_model_choice(provider, entry)
        if not choice:
            continue
        model_id = str(_ui_choice_value(choice) or "").strip()
        if not model_id or model_id in seen_model_ids:
            continue
        model_choices.append(choice)
        seen_model_ids.add(model_id)
    if not discovered_models and model_default and model_default not in seen_model_ids:
        model_choices.append(
            _ui_choice(
                _truncate_menu_text(f"{model_default}  recommended default", 110),
                model_default,
            )
        )
        seen_model_ids.add(model_default)
    model_choices.append(_ui_choice("Enter model id manually", "__manual__"))

    selected_model = (
        _ui_select("Model id:", model_choices, default=_ui_choice_value(model_choices[0]) if model_choices else None)
        if model_choices
        else None
    )
    if selected_model == "__manual__":
        manual_default = current_model or model_default
        model = (_ui_text("Exact model id:", default=manual_default) or "").strip()
    else:
        model = str(selected_model or "").strip()
    if not model:
        console.print("[red]A model id is required.[/red]")
        return 1

    provider_key_map = {
        "openai": "OPENAI_API_KEY",
        "anthropic": "ANTHROPIC_API_KEY",
        "gemini": "GEMINI_API_KEY",
        "openrouter": "OPENROUTER_API_KEY",
        "ollama": "OLLAMA_BASE_URL",
    }
    provider_key = provider_key_map.get(provider, "")
    provider_key_present = bool(provider_key and credentials.get(provider_key, {}).get("present"))
    secrets: Dict[str, str] = {}
    if provider_key:
        if provider_key_present:
            keep_existing = _ui_confirm(f"{provider_key} is already configured. Keep it?", default=True)
            if not keep_existing:
                replacement = questionary.password(f"Enter {provider_key}:").ask()
                if not replacement:
                    console.print(f"[red]{provider_key} is required.[/red]")
                    return 1
                secrets[provider_key] = str(replacement).strip()
        else:
            provided = questionary.password(f"Enter {provider_key}:").ask()
            if not provided:
                console.print(f"[red]{provider_key} is required.[/red]")
                return 1
            secrets[provider_key] = str(provided).strip()

    channel_prompt_labels = {
        "TELEGRAM_BOT_TOKEN": "Telegram bot token",
        "DISCORD_BOT_TOKEN": "Discord bot token",
        "SLACK_BOT_TOKEN": "Slack bot token",
        "SLACK_APP_TOKEN": "Slack app token",
    }
    enabled_channels: List[str] = []
    for channel in [str(v) for v in options.get("channels") or [] if str(v).strip()]:
        currently_enabled = bool(channel_state.get(channel, {}).get("enabled"))
        if _ui_confirm(f"Enable {channel}?", default=currently_enabled):
            enabled_channels.append(channel)
            required_keys = [str(v).strip() for v in channel_state.get(channel, {}).get("required_keys", []) if str(v).strip()]
            present_keys = set(str(v).strip() for v in channel_state.get(channel, {}).get("present_keys", []) if str(v).strip())
            for key_name in required_keys:
                prompt_label = channel_prompt_labels.get(key_name, key_name)
                if key_name in present_keys:
                    keep_existing = _ui_confirm(f"{prompt_label} is already configured. Keep it?", default=True)
                    if keep_existing:
                        continue
                token = questionary.password(f"Enter {prompt_label}:").ask()
                if not token:
                    console.print(f"[red]{key_name} is required to enable {channel}.[/red]")
                    return 1
                secrets[str(key_name)] = str(token).strip()

    enabled_skills: List[str] = []
    skill_choices = []
    for skill in options.get("skills") or []:
        if not isinstance(skill, dict):
            continue
        key = str(skill.get("key") or "").strip()
        if not key:
            continue
        name = str(skill.get("name") or key).strip()
        description = str(skill.get("description") or "").strip()
        ready = bool(skill.get("ready"))
        suffix = "ready" if ready else "needs setup"
        title = f"{name}  ({suffix})"
        if description:
            title += f"  {description}"
        skill_choices.append(
            _ui_choice(
                _truncate_menu_text(title, 110),
                key,
                checked=key in current_enabled_skills,
            )
        )
    if skill_choices:
        selected_skills = _ui_checkbox(
            "Enable skills:",
            choices=skill_choices,
        )
        if selected_skills is None:
            return 1
        enabled_skills = [str(v).strip() for v in selected_skills if str(v).strip()]
        skill_meta = {
            str(skill.get("key") or "").strip(): skill
            for skill in (options.get("skills") or [])
            if isinstance(skill, dict)
        }
        for skill_name in enabled_skills:
            skill = skill_meta.get(skill_name, {})
            missing_env = [str(v).strip() for v in skill.get("missing_env") or [] if str(v).strip()]
            for key_name in missing_env:
                if key_name in secrets:
                    continue
                if _ui_confirm(f"{skill_name} needs {key_name}. Enter it now?", default=True):
                    token = questionary.password(f"Enter {key_name}:").ask()
                    if not token:
                        console.print(f"[red]{key_name} is required to enable {skill_name}.[/red]")
                        return 1
                    secrets[key_name] = str(token).strip()

    with console.status("[bold cyan]Validating OpenClaw setup...[/bold cyan]"):
        validation = validate_openclaw_selection(
            agent,
            config_patch={
                "primary_provider": provider,
                "default_model": model,
                "enabled_channels": enabled_channels,
                "enabled_skills": enabled_skills,
            },
            secrets=secrets,
        )
    if not validation.get("ok"):
        console.print(f"[red]{validation.get('message', 'OpenClaw setup validation failed.')}[/red]")
        for msg in validation.get("errors") or []:
            console.print(f"[red]- {msg}[/red]")
        for msg in validation.get("warnings") or []:
            console.print(f"[yellow]- {msg}[/yellow]")
        for item in validation.get("missing_credentials") or []:
            key_name = str((item or {}).get("key") or "").strip()
            if key_name:
                console.print(f"[yellow]- Missing credential: {key_name}[/yellow]")
        return 1

    with console.status("[bold cyan]Applying OpenClaw setup...[/bold cyan]"):
        result = apply_openclaw_config(
            agent,
            config_patch={
                "primary_provider": provider,
                "default_model": model,
                "enabled_channels": enabled_channels,
                "enabled_skills": enabled_skills,
            },
            secrets=secrets,
            bind_channels=True,
        )
    if not result.get("ok"):
        console.print(f"[red]{result.get('message', 'OpenClaw setup failed.')}[/red]")
        for msg in result.get("errors") or []:
            console.print(f"[red]- {msg}[/red]")
        for msg in result.get("warnings") or []:
            console.print(f"[yellow]- {msg}[/yellow]")
        return 1

    console.print(f"[green]{result.get('message', 'Applied OpenClaw configuration.')}[/green]")
    for msg in result.get("warnings") or []:
        console.print(f"[yellow]- {msg}[/yellow]")
    if "telegram" in enabled_channels:
        telegram_status = ((result.get("channel_verification") or {}).get("statuses") or {}).get("telegram") or {}
        if not telegram_status.get("verified"):
            _run_openclaw_telegram_pairing(agent)
    return 0


def _is_openclaw_gateway_action(agent: str, cmd_meta: Dict[str, Any], run_args: List[str]) -> bool:
    if _infer_agent_id(agent) != "openclaw":
        return False
    label = str(cmd_meta.get("label", "") or "").strip().lower()
    command = str(cmd_meta.get("command", "") or "").strip().lower()
    first_arg = str(run_args[0] if run_args else "").strip().lower()
    command_head = command.split()[0] if command else ""
    return label == "gateway" or first_arg == "gateway" or command_head == "gateway"


def _openclaw_stop_hint(alias: Optional[str] = None) -> str:
    target = str(alias or "").strip() or "openclaw"
    return f"`armorer stop {target}`"


def _handle_openclaw_gateway_interrupt(
    compose_dir: Path,
    startup_timeout: int,
    instance_alias: Optional[str] = None,
) -> None:
    stop_hint = _openclaw_stop_hint(instance_alias)
    console.print("\n[yellow]Gateway run interrupted.[/yellow]")
    if not sys.stdin.isatty():
        console.print(f"[dim]Run {stop_hint} to stop services explicitly.[/dim]")
        return
    keep_running = _ui_confirm(
        "Keep OpenClaw gateway running in background?",
        default=True,
    )
    if keep_running:
        run_env = _build_runtime_env(compose_dir)
        ok = _ensure_startup_services_ready(
            compose_dir,
            ["openclaw-gateway"],
            timeout_seconds=min(startup_timeout, 180),
            runtime_env=run_env,
        )
        if ok:
            console.print("[green]✓ OpenClaw gateway is running in background.[/green]")
        else:
            console.print("[yellow]Gateway was not confirmed ready in background.[/yellow]")
    console.print(f"[dim]To stop it intentionally: {stop_hint}[/dim]")


def _maybe_offer_openclaw_gateway_background(
    agent: str,
    cmd_meta: Dict[str, Any],
    run_args: List[str],
    rc: int,
    compose_dir: Path,
    startup_timeout: int,
    instance_alias: Optional[str] = None,
) -> bool:
    if not _is_openclaw_gateway_action(agent, cmd_meta, run_args):
        return False
    if rc not in (0, 130, 137):
        return False
    if not sys.stdin.isatty():
        return False
    stop_hint = _openclaw_stop_hint(instance_alias)
    keep_running = _ui_confirm(
        f"Keep OpenClaw gateway running in background? Use {stop_hint} to stop it.",
        default=True,
    )
    if keep_running:
        run_env = _build_runtime_env(compose_dir)
        ok = _ensure_startup_services_ready(
            compose_dir,
            ["openclaw-gateway"],
            timeout_seconds=min(startup_timeout, 180),
            runtime_env=run_env,
        )
        if ok:
            console.print("[green]✓ OpenClaw gateway is running in background.[/green]")
        else:
            console.print("[yellow]Gateway was not confirmed ready in background.[/yellow]")
    console.print(f"[dim]To stop it intentionally: {stop_hint}[/dim]")
    return True


def _maybe_apply_openclaw_setup_defaults(
    agent: str,
    setup_label: str,
    compose_dir: Path,
    run_env: Dict[str, str],
) -> None:
    post_setup_timeout = 60
    if _infer_agent_id(agent) != "openclaw":
        return
    label = str(setup_label or "").lower()
    if not any(k in label for k in ("setup", "configure", "onboard")):
        return

    def _cfg_get(path: str) -> str:
        res = subprocess.run(
            ["docker", "compose", "run", "--rm", "-T", "openclaw-cli", "config", "get", path],
            cwd=compose_dir,
            env=run_env,
            capture_output=True,
            text=True,
            timeout=post_setup_timeout,
        )
        stdout_text = (res.stdout or "").strip()
        stderr_text = (res.stderr or "").strip()
        out = ((res.stdout or "") + "\n" + (res.stderr or "")).strip()
        if res.returncode != 0:
            low_out = out.lower()
            if "config path not found" in low_out:
                return out
            detail = out or f"docker compose config get exited with status {res.returncode}"
            raise RuntimeError(f"OpenClaw config get failed ({path}): {detail[:700]}")
        if stdout_text:
            return stdout_text
        if not stderr_text:
            return ""

        filtered_lines = []
        for line in stderr_text.splitlines():
            low_line = line.strip().lower()
            if not low_line:
                continue
            if low_line.startswith("warn"):
                continue
            if low_line.startswith("time=") and "level=warning" in low_line:
                continue
            filtered_lines.append(line.strip())
        return "\n".join(filtered_lines).strip()

    def _is_empty_allow(raw: str) -> bool:
        text = (raw or "").strip().lower()
        if not text:
            return True
        if "config path not found" in text:
            return True
        compact = re.sub(r"\s+", "", text)
        return compact in {"[]", "null", '""', "''"}

    def _cfg_set(path: str, value: str, strict_json: bool = False) -> bool:
        cmd = ["docker", "compose", "run", "--rm", "-T", "openclaw-cli", "config", "set", path, value]
        if strict_json:
            cmd.append("--strict-json")
        res = subprocess.run(
            cmd,
            cwd=compose_dir,
            env=run_env,
            capture_output=True,
            text=True,
            timeout=post_setup_timeout,
        )
        if res.returncode == 0:
            return True
        detail = ((res.stdout or "") + "\n" + (res.stderr or "")).strip()
        if "config path not found" in detail.lower():
            return False
        if not detail:
            detail = f"docker compose config set exited with status {res.returncode}"
        raise RuntimeError(f"OpenClaw config set failed ({path}): {detail[:700]}")

    def _looks_set(value: str) -> bool:
        text = str(value or "").strip()
        if not text:
            return False
        lower = text.lower()
        if "config path not found" in lower:
            return False
        if lower in {"null", '""', "''"}:
            return False
        return True

    # Apply Telegram policy default only when Telegram appears configured.
    tg_token_cfg = _cfg_get("channels.telegram.botToken")
    tg_token_env = ""
    try:
        from dotenv import dotenv_values
        env_values = dotenv_values(compose_dir / ".env")
        tg_token_env = str(env_values.get("TELEGRAM_BOT_TOKEN") or "")
    except Exception:
        tg_token_env = ""
    tg_token_runtime = str(run_env.get("TELEGRAM_BOT_TOKEN", "") or "")
    if not any(_looks_set(v) for v in (tg_token_cfg, tg_token_env, tg_token_runtime)):
        return

    policy = _cfg_get("channels.telegram.groupPolicy").strip().lower()
    if policy != "allowlist":
        pass
    else:
        group_allow = _cfg_get("channels.telegram.groupAllowFrom")
        allow_from = _cfg_get("channels.telegram.allowFrom")
        if _is_empty_allow(group_allow) and _is_empty_allow(allow_from):
            ids: List[int] = []
            if sys.stdin.isatty():
                console.print(
                    Panel(
                        "[bold yellow]Telegram Access Setup[/bold yellow]\n"
                        "Telegram group policy is currently [bold]allowlist[/bold], but no allowed user IDs are set.\n"
                        "Provide your Telegram numeric user ID(s) to avoid dropped messages.\n"
                        "Use comma-separated values for multiple IDs (example: 123456789, 987654321).",
                        border_style="yellow",
                        expand=False,
                    )
                )
                raw_ids = _ui_text("Telegram user ID(s) (blank to skip):", default="") or ""
                for token in re.split(r"[\s,]+", raw_ids.strip()):
                    if not token:
                        continue
                    if token.isdigit():
                        ids.append(int(token))
                ids = list(dict.fromkeys(ids))

            if ids:
                payload = json.dumps(ids)
                ok_allow = _cfg_set("channels.telegram.allowFrom", payload, strict_json=True)
                ok_group = _cfg_set("channels.telegram.groupAllowFrom", payload, strict_json=True)
                if ok_allow or ok_group:
                    console.print(
                        f"[green]✓ Configured Telegram allowlist IDs:[/green] {', '.join(str(x) for x in ids)}"
                    )
            elif _cfg_set("channels.telegram.groupPolicy", "open"):
                console.print(
                    "[dim]Applied OpenClaw setup default: channels.telegram.groupPolicy=open "
                    "(no allowlist IDs provided).[/dim]"
                )

    # Telegram pairing UX: prompt immediately after setup if Telegram is configured.
    if sys.stdin.isatty():
        console.print(
            Panel(
                "[bold cyan]Telegram Pairing[/bold cyan]\n"
                "If you enabled Telegram in setup, send a pairing request from Telegram to the bot,\n"
                "then paste the pairing code here to approve it immediately.\n\n"
                "Token checks:\n"
                "• `grep -E \"^TELEGRAM_BOT_TOKEN=\" .env`\n"
                "• `docker compose run --rm -T openclaw-cli config get channels.telegram.botToken`",
                border_style="cyan",
                expand=False,
            )
        )
        pairing_code = _ui_text("Telegram pairing code (blank to skip):", default="")
        code = re.sub(r"\s+", "", str(pairing_code or "")).upper()
        if code:
            pair_res = subprocess.run(
                ["docker", "compose", "run", "--rm", "-T", "openclaw-cli", "pairing", "approve", "telegram", code],
                cwd=compose_dir,
                env=run_env,
                capture_output=True,
                text=True,
                timeout=post_setup_timeout,
            )
            if pair_res.returncode == 0:
                console.print(f"[green]✓ Approved Telegram pairing code {code}.[/green]")
                if _ui_confirm(
                    "Start OpenClaw gateway now so Telegram chat is live?",
                    default=True,
                ):
                    if _ensure_startup_services_ready(
                        compose_dir,
                        ["openclaw-gateway"],
                        timeout_seconds=120,
                        runtime_env=run_env,
                    ):
                        console.print("[green]✓ OpenClaw gateway is up. You can chat from Telegram now.[/green]")
                    else:
                        console.print(
                            "[yellow]Gateway did not become ready. Run this instance in background mode "
                            "(for example, `armorer run <alias> --mode background`) and check logs.[/yellow]"
                        )
            else:
                detail = ((pair_res.stderr or "") + "\n" + (pair_res.stdout or "")).strip()
                if not detail:
                    detail = f"exit code {pair_res.returncode}"
                console.print(f"[yellow]Telegram pairing approval failed:[/yellow] {detail[:600]}")
                if _docker_cli_missing(detail):
                    console.print(
                        "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
                    )
                elif _docker_daemon_unavailable(detail):
                    console.print(
                        "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
                    )


def _safe_apply_openclaw_setup_defaults(
    agent: str,
    setup_label: str,
    compose_dir: Path,
    run_env: Dict[str, str],
) -> None:
    try:
        _maybe_apply_openclaw_setup_defaults(agent, setup_label, compose_dir, run_env)
    except Exception as exc:
        detail = str(exc).strip() or exc.__class__.__name__
        console.print(f"[yellow]Skipping post-setup defaults:[/yellow] {detail[:600]}")
        if _docker_cli_missing(detail):
            console.print(
                "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
            )
        elif _docker_daemon_unavailable(detail):
            console.print(
                "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
            )


def _reconcile_openclaw_gateway_token(
    compose_dir: Path,
    run_env: Dict[str, str],
) -> None:
    """Keep OPENCLAW_GATEWAY_TOKEN and gateway.auth.token in sync."""
    env_path = compose_dir / ".env"
    compose_yml = compose_dir / "docker-compose.yml"
    compose_yaml = compose_dir / "docker-compose.yaml"
    if not compose_yml.exists() and not compose_yaml.exists():
        return

    if env_path.exists():
        try:
            raw_lines = env_path.read_text(encoding="utf-8", errors="ignore").splitlines()
            cleaned: List[str] = []
            changed = False
            for line in raw_lines:
                stripped = line.strip()
                if not stripped or stripped.startswith("#"):
                    cleaned.append(line)
                    continue
                if re.match(r"^\s*[A-Za-z_][A-Za-z0-9_]*\s*=.*$", line):
                    cleaned.append(line)
                    continue
                cleaned.append(f"# [armorer-sanitized-invalid-env-line] {stripped}")
                changed = True
            if changed:
                env_path.write_text("\n".join(cleaned).rstrip() + "\n", encoding="utf-8")
                console.print("[yellow]Sanitized malformed lines in OpenClaw .env before token reconciliation.[/yellow]")
        except Exception:
            pass
    def _valid_token(value: str) -> bool:
        text = str(value or "").strip()
        if not re.match(r"^[A-Za-z0-9._:-]{16,}$", text):
            return False
        lowered = text.lower()
        blocked_markers = (
            "redacted",
            "change-me",
            "changeme",
            "replace-me",
            "placeholder",
            "example",
            "dummy",
        )
        return not any(marker in lowered for marker in blocked_markers)

    def _update_env_var(path: Path, key: str, value: str) -> bool:
        if not path.exists():
            return False
        raw_lines = path.read_text(encoding="utf-8", errors="ignore").splitlines()
        out_lines: List[str] = []
        replaced = False
        for line in raw_lines:
            if re.match(rf"^\s*{re.escape(key)}\s*=", line):
                out_lines.append(f"{key}={value}")
                replaced = True
            else:
                out_lines.append(line)
        if not replaced:
            out_lines.append(f"{key}={value}")
        path.write_text("\n".join(out_lines).rstrip() + "\n", encoding="utf-8")
        return True

    env_token = ""
    try:
        for line in env_path.read_text(encoding="utf-8", errors="ignore").splitlines():
            if re.match(r"^\s*OPENCLAW_GATEWAY_TOKEN\s*=", line):
                env_token = line.split("=", 1)[1].strip().strip('"').strip("'")
        if not _valid_token(env_token):
            env_token = ""
    except Exception:
        env_token = ""

    cfg_path = compose_dir / ".openclaw" / "openclaw.json"
    cfg_data: Dict[str, Any] = {}
    cfg_token = ""
    mode = ""
    try:
        if cfg_path.exists():
            loaded = json.loads(cfg_path.read_text(encoding="utf-8", errors="ignore") or "{}")
            if isinstance(loaded, dict):
                cfg_data = loaded
    except Exception:
        cfg_data = {}
    gateway_cfg = cfg_data.get("gateway", {}) if isinstance(cfg_data.get("gateway"), dict) else {}
    auth_cfg = gateway_cfg.get("auth", {}) if isinstance(gateway_cfg.get("auth"), dict) else {}
    remote_cfg = gateway_cfg.get("remote", {}) if isinstance(gateway_cfg.get("remote"), dict) else {}
    maybe_cfg_token = str(auth_cfg.get("token") or "").strip()
    if _valid_token(maybe_cfg_token):
        cfg_token = maybe_cfg_token
    mode = str(auth_cfg.get("mode") or "").strip().lower()

    chosen = ""
    if _valid_token(cfg_token):
        chosen = cfg_token
    elif _valid_token(env_token):
        chosen = env_token
    else:
        chosen = secrets.token_hex(32)

    changed = False
    if not isinstance(gateway_cfg, dict):
        gateway_cfg = {}
    if not isinstance(auth_cfg, dict):
        auth_cfg = {}
    if not isinstance(remote_cfg, dict):
        remote_cfg = {}
    if str(gateway_cfg.get("mode") or "").strip().lower() != "local":
        gateway_cfg["mode"] = "local"
        changed = True
    if mode != "token":
        auth_cfg["mode"] = "token"
        changed = True
    if str(auth_cfg.get("token") or "").strip() != chosen:
        auth_cfg["token"] = chosen
        changed = True
    if str(remote_cfg.get("token") or "").strip() != chosen:
        remote_cfg["token"] = chosen
        changed = True
    gateway_cfg["auth"] = auth_cfg
    gateway_cfg["remote"] = remote_cfg
    cfg_data["gateway"] = gateway_cfg
    if changed:
        try:
            cfg_path.parent.mkdir(parents=True, exist_ok=True)
            cfg_path.write_text(json.dumps(cfg_data, indent=2) + "\n", encoding="utf-8")
        except Exception:
            pass

    if env_path.exists() and env_token != chosen:
        changed = _update_env_var(env_path, "OPENCLAW_GATEWAY_TOKEN", chosen) or changed

    run_env["OPENCLAW_GATEWAY_TOKEN"] = chosen
    if changed:
        console.print("[dim]OpenClaw gateway token reconciled (env + config).[/dim]")


def _ensure_openclaw_runtime_defaults(
    compose_dir: Path,
    run_env: Dict[str, str],
    persist: bool = True,
) -> None:
    env_path = compose_dir / ".env"
    image_default = "ghcr.io/openclaw/openclaw:main"
    image = str(run_env.get("OPENCLAW_IMAGE") or "").strip()
    if not image and env_path.exists():
        try:
            for line in env_path.read_text(encoding="utf-8", errors="ignore").splitlines():
                if re.match(r"^\s*OPENCLAW_IMAGE\s*=", line):
                    image = line.split("=", 1)[1].strip().strip('"').strip("'")
        except Exception:
            image = ""
    if not image or image == "openclaw:local":
        image = image_default
        if persist and env_path.exists():
            try:
                lines = env_path.read_text(encoding="utf-8", errors="ignore").splitlines()
                out: List[str] = []
                replaced = False
                for line in lines:
                    if re.match(r"^\s*OPENCLAW_IMAGE\s*=", line):
                        out.append(f"OPENCLAW_IMAGE={image}")
                        replaced = True
                    else:
                        out.append(line)
                if not replaced:
                    out.append(f"OPENCLAW_IMAGE={image}")
                env_path.write_text("\n".join(out).rstrip() + "\n", encoding="utf-8")
            except Exception:
                pass
    run_env["OPENCLAW_IMAGE"] = image

    def _valid_token(value: str) -> bool:
        text = str(value or "").strip()
        return bool(re.match(r"^[A-Za-z0-9._:-]{16,}$", text))

    cfg_token = ""
    cfg_path = compose_dir / ".openclaw" / "openclaw.json"
    try:
        if cfg_path.exists():
            cfg = json.loads(cfg_path.read_text(encoding="utf-8", errors="ignore") or "{}")
            if isinstance(cfg, dict):
                gateway = cfg.get("gateway", {}) if isinstance(cfg.get("gateway"), dict) else {}
                auth = gateway.get("auth", {}) if isinstance(gateway.get("auth"), dict) else {}
                token = str(auth.get("token") or "").strip()
                if _valid_token(token):
                    cfg_token = token
    except Exception:
        cfg_token = ""

    if cfg_token and env_path.exists() and persist:
        try:
            lines = env_path.read_text(encoding="utf-8", errors="ignore").splitlines()
            out: List[str] = []
            replaced = False
            for line in lines:
                if re.match(r"^\s*OPENCLAW_GATEWAY_TOKEN\s*=", line):
                    out.append(f"OPENCLAW_GATEWAY_TOKEN={cfg_token}")
                    replaced = True
                else:
                    out.append(line)
            if not replaced:
                out.append(f"OPENCLAW_GATEWAY_TOKEN={cfg_token}")
            env_path.write_text("\n".join(out).rstrip() + "\n", encoding="utf-8")
        except Exception:
            pass
    if cfg_token:
        run_env["OPENCLAW_GATEWAY_TOKEN"] = cfg_token


def _ensure_openclaw_gateway_allowed_origins(compose_dir: Path, persist: bool = True) -> None:
    """Prevent OpenClaw gateway restart loops on non-loopback bind by seeding allowedOrigins."""
    env_values: Dict[str, str] = {}
    try:
        from dotenv import dotenv_values
        env_values = {k: str(v) for k, v in (dotenv_values(compose_dir / ".env") or {}).items() if k and v is not None}
    except Exception:
        env_values = {}

    bind = str(env_values.get("OPENCLAW_GATEWAY_BIND", "loopback") or "loopback").strip().lower()
    if bind == "loopback":
        return
    if not persist:
        return
    port = str(env_values.get("OPENCLAW_GATEWAY_PORT", "18789") or "18789").strip() or "18789"

    cfg_dir = compose_dir / ".openclaw"
    cfg_path = cfg_dir / "openclaw.json"
    try:
        cfg_dir.mkdir(parents=True, exist_ok=True)
        data: Dict[str, Any] = {}
        if cfg_path.exists():
            try:
                data = json.loads(cfg_path.read_text(encoding="utf-8") or "{}")
            except Exception:
                data = {}
        gateway = data.setdefault("gateway", {})
        control_ui = gateway.setdefault("controlUi", {})
        origins = control_ui.get("allowedOrigins")
        if not isinstance(origins, list) or not origins:
            control_ui["allowedOrigins"] = [f"http://127.0.0.1:{port}"]
            cfg_path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
            console.print("[dim]Applied OpenClaw runtime default: gateway.controlUi.allowedOrigins[/dim]")
    except Exception:
        return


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
        console.print(f"[cyan]↻ Applied repair attempt {attempt}/{max_attempts}. Retrying run...[/cyan]")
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


def _semver_key(tag: str) -> Optional[tuple]:
    raw = str(tag or "").strip()
    if not raw:
        return None
    m = re.match(r"^v?(\d+)\.(\d+)\.(\d+)$", raw)
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))


def _is_repo_update_available(install_dir: Path, channel: str = "stable") -> bool:
    """Channel-aware update check.

    - stable: compare current HEAD against latest semver tag fetched from origin.
    - edge: compare current HEAD against origin/main.
    """
    ch = str(channel or "stable").strip().lower()
    if ch not in {"stable", "edge"}:
        ch = "stable"

    if ch == "edge":
        fetch = subprocess.run(
            ["git", "fetch", "origin", "main", "--prune", "--quiet"],
            cwd=install_dir,
            capture_output=True,
            text=True,
            timeout=20,
        )
        if fetch.returncode != 0:
            return False
        counts = subprocess.run(
            ["git", "rev-list", "--left-right", "--count", "HEAD...origin/main"],
            cwd=install_dir,
            capture_output=True,
            text=True,
            timeout=8,
        )
        if counts.returncode != 0:
            return False
        parts = counts.stdout.strip().split()
        if len(parts) != 2 or not all(p.isdigit() for p in parts):
            return False
        return int(parts[1]) > 0

    # stable channel
    fetch = subprocess.run(
        ["git", "fetch", "origin", "--tags", "--prune", "--quiet"],
        cwd=install_dir,
        capture_output=True,
        text=True,
        timeout=25,
    )
    if fetch.returncode != 0:
        return False
    tags = subprocess.run(
        ["git", "tag", "--list"],
        cwd=install_dir,
        capture_output=True,
        text=True,
        timeout=8,
    )
    if tags.returncode != 0:
        return False
    candidates: List[tuple] = []
    for tag in (tags.stdout or "").splitlines():
        key = _semver_key(tag)
        if key is None:
            continue
        candidates.append((key, tag.strip()))
    if not candidates:
        return False
    _latest_key, latest_tag = max(candidates, key=lambda x: x[0])
    # If HEAD is behind latest tag commit, update exists.
    behind = subprocess.run(
        ["git", "rev-list", "--count", f"HEAD..{latest_tag}"],
        cwd=install_dir,
        capture_output=True,
        text=True,
        timeout=8,
    )
    if behind.returncode != 0:
        return False
    raw = (behind.stdout or "").strip()
    return raw.isdigit() and int(raw) > 0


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


def _extract_run_cli_overrides(ctx_args: List[str]) -> tuple[List[str], Optional[str], bool]:
    """
    Recover known run flags from ctx.args when Typer leaves them in the
    passthrough arg list because this command also accepts arbitrary extra args.
    """
    cleaned_args: List[str] = []
    mode_override: Optional[str] = None
    change_override = False
    i = 0
    while i < len(ctx_args):
        arg = ctx_args[i]
        if arg == "--mode" and i + 1 < len(ctx_args):
            mode_override = ctx_args[i + 1]
            i += 2
            continue
        if arg.startswith("--mode="):
            mode_override = arg.split("=", 1)[1]
            i += 1
            continue
        if arg == "--change":
            change_override = True
            i += 1
            continue
        cleaned_args.append(arg)
        i += 1
    return cleaned_args, mode_override, change_override


@app.command(context_settings={"allow_extra_args": True, "ignore_unknown_options": True})
def run(
    ctx: typer.Context,
    agent: str,
    change: bool = False,
    mode: Optional[str] = None,
    approve_security_change: Optional[List[str]] = typer.Option(
        None,
        "--approve-security-change",
        help="Approve a required runtime security change for this installation.",
    ),
):
    load_dotenv(override=True); _check_notifications()
    passthrough_args, mode_override, change_override = _extract_run_cli_overrides(list(ctx.args))
    if mode_override and not mode:
        mode = mode_override
    if change_override:
        change = True
    ctx.args = passthrough_args
    config_manager = ConfigManager()
    registry = AppRegistry()
    app_meta = _get_app_with_openclaw_fallback(registry, agent)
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
                app_meta = _get_app_with_openclaw_fallback(registry, selected)
            else:
                names = ", ".join(m.name for m in matches)
                console.print(f"[red]Error: Multiple instances found for '{agent}': {names}. Use an alias.[/red]")
                raise typer.Exit(1)
        if not app_meta:
            _print_agent_not_found(agent)
            raise typer.Exit(1)
    resolved_agent_ref = str(getattr(app_meta, "agent_id", "") or agent).strip() or str(agent).strip()
    resolved_instance_alias = str(getattr(app_meta, "name", "") or agent).strip() or str(agent).strip()
    is_openclaw_agent = _infer_agent_id(resolved_agent_ref) == "openclaw"
    openclaw_read_only_check = is_openclaw_agent and _openclaw_is_read_only_check(list(ctx.args))
    known_spec = (
        resolve_playbook(getattr(app_meta, "agent_id", ""))
        or resolve_playbook(agent)
        or resolve_playbook(str(app_meta.install_path))
    )
    if known_spec and getattr(known_spec, "run_commands", None):
        refreshed = [
            {
                "label": c.label,
                "service": c.service,
                "command": c.command,
                "category": c.category or "run",
                "description": c.description or "",
            }
            for c in known_spec.run_commands
            if c.command and c.service
        ]
        if refreshed != (app_meta.run_commands or []):
            app_meta.run_commands = refreshed
            _try_persist_registry_app_metadata(
                registry,
                app_meta,
                context="run command refresh",
                warn=False,
            )

    install_dir = _resolve_install_path(app_meta.install_path)
    resolved_openclaw_runtime_dir = None
    if is_openclaw_agent:
        compose_subdir = str(getattr(known_spec, "compose_subdir", ".") or ".").strip() or "."
        resolved_openclaw_runtime_dir = _resolve_openclaw_runtime_dir(install_dir, compose_subdir)
        if resolved_openclaw_runtime_dir is not None:
            install_dir = resolved_openclaw_runtime_dir
    if not install_dir.exists() or (is_openclaw_agent and resolved_openclaw_runtime_dir is None):
        fallback_app = _fallback_openclaw_default_app(registry, agent)
        if fallback_app is not None:
            app_meta = fallback_app
            resolved_instance_alias = str(getattr(app_meta, "name", "") or agent).strip() or str(agent).strip()
            install_dir = _resolve_install_path(app_meta.install_path)
            resolved_agent_ref = str(getattr(app_meta, "agent_id", "") or agent).strip() or str(agent).strip()
            is_openclaw_agent = _infer_agent_id(resolved_agent_ref) == "openclaw"
            openclaw_read_only_check = is_openclaw_agent and _openclaw_is_read_only_check(list(ctx.args))
            if is_openclaw_agent:
                compose_subdir = str(getattr(known_spec, "compose_subdir", ".") or ".").strip() or "."
                resolved_openclaw_runtime_dir = _resolve_openclaw_runtime_dir(install_dir, compose_subdir)
                if resolved_openclaw_runtime_dir is not None:
                    install_dir = resolved_openclaw_runtime_dir
        if not install_dir.exists() or (is_openclaw_agent and resolved_openclaw_runtime_dir is None):
            console.print(f"[red]Error: Install path no longer exists:[/red] {install_dir}")
            console.print("[dim]The agent may have been moved or deleted. You can uninstall and reinstall it.[/dim]")
            raise typer.Exit(1)

    # Use provided mode if any, else use saved preference, else ask
    run_mode = mode or (None if change else app_meta.run_preference)

    compose_dir = install_dir
    if known_spec and getattr(known_spec, "compose_subdir", ""):
        candidate = (install_dir / known_spec.compose_subdir).resolve()
        if candidate.exists():
            compose_dir = candidate

    known_spec = (
        resolve_playbook(getattr(app_meta, "agent_id", ""))
        or resolve_playbook(agent)
        or resolve_playbook(str(app_meta.install_path))
    )
    startup_timeout = max(30, int(getattr(known_spec, "startup_timeout_seconds", 120) or 120))
    update_channel = str(getattr(known_spec, "update_channel", "stable") or "stable").strip().lower()

    compose_file = compose_dir / "docker-compose.yml"
    if not compose_file.exists() and not (compose_dir / "docker-compose.yaml").exists():
        console.print(f"[red]Error: No docker-compose file found in:[/red] {compose_dir}")
        raise typer.Exit(1)

    openclaw_run_env: Optional[Dict[str, str]] = None
    runtime_prepared = False

    def _ensure_run_runtime_prepared(read_only_check: bool = False) -> None:
        nonlocal openclaw_run_env, runtime_prepared
        if runtime_prepared:
            return
        if not read_only_check:
            _ensure_runtime_path_env_defaults(install_dir)
        if is_openclaw_agent:
            openclaw_run_env = _build_runtime_env(install_dir)
            if read_only_check:
                for key, value in _runtime_path_env_defaults(install_dir).items():
                    openclaw_run_env.setdefault(str(key), str(value))
            _ensure_openclaw_runtime_defaults(compose_dir, openclaw_run_env, persist=not read_only_check)
        if not read_only_check:
            _ensure_runtime_local_images(install_dir, runtime_env=openclaw_run_env)
        if is_openclaw_agent:
            _ensure_openclaw_gateway_allowed_origins(compose_dir, persist=not read_only_check)

        if (
            (install_dir / ".git").exists()
            and run_mode not in {"background", "headless"}
            and not read_only_check
        ):
            update_available = False
            try:
                if not _recent_install_skip_update(app_meta, install_dir):
                    with console.status("[bold cyan]Checking for agent updates..."):
                        update_available = _is_repo_update_available(install_dir, update_channel)
            except Exception:
                pass

            if update_available:
                channel_label = "stable release" if update_channel == "stable" else "main branch update"
                console.print(f"\n[bold yellow]✨ New {channel_label} available![/bold yellow]")
                if not sys.stdin.isatty():
                    console.print("[dim]Skipping update prompt in non-interactive mode.[/dim]")
                elif _ui_confirm(f"Would you like to update {app_meta.name} now?", default=True):
                    console.print(f"[cyan]Updating {app_meta.name}...[/cyan]")
                    if update_channel == "edge":
                        subprocess.run(["git", "pull", "--ff-only", "origin", "main"], cwd=install_dir)
                    else:
                        # stable channel tracks tagged releases; default to fast-forward pull.
                        subprocess.run(["git", "pull", "--ff-only"], cwd=install_dir)
                    console.print("[green]✓ Updated successfully.[/green]\n")

        if is_openclaw_agent:
            openclaw_run_env = openclaw_run_env or _build_runtime_env(install_dir)
            _ensure_openclaw_runtime_defaults(compose_dir, openclaw_run_env, persist=not read_only_check)
            if not read_only_check:
                try:
                    _reconcile_openclaw_gateway_token(compose_dir, openclaw_run_env)
                except Exception:
                    console.print("[yellow]Warning: could not reconcile OpenClaw gateway token automatically.[/yellow]")
        if not read_only_check:
            _ensure_runtime_security_approvals(agent, install_dir, compose_dir, approve_security_change)
        runtime_prepared = True

    def _runtime_env_for_execution(read_only_check: bool = False) -> Dict[str, str]:
        _ensure_run_runtime_prepared(read_only_check)
        if is_openclaw_agent and isinstance(openclaw_run_env, dict):
            return dict(openclaw_run_env)
        return _build_runtime_env(install_dir)

    # Direct subcommand mode: allow `armorer run <agent> <command...>` without forcing menu flow.
    if ctx.args and run_mode not in {"background", "headless"} and app_meta.run_commands:
        first_arg = str(ctx.args[0]).strip().lower()
        shortcut_match = None
        matched_len = 0
        matched_priority = -1
        run_args: List[str] = []
        raw_args_lower = [str(arg).strip().lower() for arg in ctx.args]
        for cmd in app_meta.run_commands:
            label = str(cmd.get("label", "")).strip()
            label_lower = label.lower()
            label_words = [token for token in re.split(r"[^a-z0-9]+", label_lower) if token]
            label_token = "".join(label_words)
            configured = [part for part in str(cmd.get("command", "")).strip().split() if part]
            configured_lower = [part.lower() for part in configured]

            candidate_args: Optional[List[str]] = None
            candidate_len = 0
            candidate_priority = -1

            if configured_lower and raw_args_lower[: len(configured_lower)] == configured_lower:
                candidate_args = list(ctx.args)
                candidate_len = len(configured_lower)
                candidate_priority = 3
            elif label_words and raw_args_lower[: len(label_words)] == label_words:
                candidate_args = configured + list(ctx.args[len(label_words):])
                candidate_len = len(label_words)
                candidate_priority = 2
            elif configured_lower and first_arg == configured_lower[0]:
                candidate_args = list(ctx.args)
                candidate_len = 1
                candidate_priority = 1
            elif first_arg == label_lower or first_arg == label_token:
                candidate_args = configured + list(ctx.args[1:])
                candidate_len = 1
                candidate_priority = 0

            if candidate_args is None:
                continue
            if candidate_len > matched_len or (candidate_len == matched_len and candidate_priority > matched_priority):
                shortcut_match = cmd
                run_args = candidate_args
                matched_len = candidate_len
                matched_priority = candidate_priority
        if shortcut_match:
            service_name = shortcut_match.get("service")
            read_only_check = is_openclaw_agent and _openclaw_is_read_only_check(run_args)
            run_env = _runtime_env_for_execution(read_only_check)
            prereq_services = list(getattr(known_spec, "startup_services", []) or [])
            ensured_prereqs = False
            gateway_ready_for_exec = False
            gateway_exec_candidate = (
                is_openclaw_agent
                and str(service_name or "").strip() in {"openclaw-cli", "openclaw-gateway"}
                and _openclaw_is_read_only_check(run_args)
            )
            if _should_ensure_prereq_services(prereq_services, service_name) and not _is_setup_run_command(shortcut_match):
                console.print(f"[dim]Ensuring prerequisite services are ready: {', '.join(prereq_services)}[/dim]")
                if not _ensure_startup_services_ready(
                    compose_dir,
                    prereq_services,
                    timeout_seconds=min(startup_timeout, 180),
                    runtime_env=run_env,
                ):
                    raise typer.Exit(1)
                ensured_prereqs = True
            if ensured_prereqs and gateway_exec_candidate:
                gateway_ready_for_exec = _wait_openclaw_gateway_reachable(
                    compose_dir, run_env, timeout_seconds=min(startup_timeout, 120)
                )
                if not gateway_ready_for_exec:
                    if bool(getattr(_wait_openclaw_gateway_reachable, "last_failure_is_fatal", False)):
                        console.print(
                            "[yellow]OpenClaw gateway probe hit a fatal Docker error; aborting run instead of fallback execution.[/yellow]",
                            soft_wrap=True,
                        )
                        raise typer.Exit(1)
                    console.print("[yellow]OpenClaw gateway did not report reachable in time; continuing anyway.[/yellow]")
            _prefill_from_vault_checklist(agent, install_dir, shortcut_match.get("label", ""), run_args)
            console.print(
                f"\n[cyan]▶ Armorer Running Shortcut: docker compose run --rm {service_name} {' '.join(run_args)}[/cyan]"
            )
            run_cmd = ["docker", "compose", "run", "--rm", "--service-ports"]
            use_no_deps = ensured_prereqs
            fallback_with_deps = False
            if (
                ensured_prereqs
                and gateway_exec_candidate
                and not gateway_ready_for_exec
            ):
                use_no_deps = False
                fallback_with_deps = True
            if use_no_deps:
                run_cmd.append("--no-deps")
            run_cmd.extend([service_name] + run_args)
            exec_override = (
                _openclaw_gateway_exec_override(resolved_agent_ref, service_name, run_args)
                if ensured_prereqs and gateway_exec_candidate and gateway_ready_for_exec
                else None
            )
            if exec_override:
                run_cmd = exec_override
                console.print(
                    f"[dim]Using gateway exec path for OpenClaw: {' '.join(run_cmd)}[/dim]"
                )
            elif fallback_with_deps:
                console.print(
                    "[dim]Falling back to compose run with dependencies because OpenClaw gateway probe was not reachable.[/dim]"
                )
            command_timeout = None
            if is_openclaw_agent and _openclaw_is_read_only_check(run_args):
                command_timeout = max(30, min(startup_timeout, 180))
            try:
                result = subprocess.run(
                    run_cmd,
                    cwd=compose_dir,
                    env=run_env,
                    stdin=sys.stdin,
                    stdout=sys.stdout,
                    stderr=sys.stderr,
                    timeout=command_timeout,
                )
                rc = int(result.returncode)
            except KeyboardInterrupt:
                rc = 130
            except subprocess.TimeoutExpired as exc:
                timeout_value = int(exc.timeout) if exc.timeout is not None else int(command_timeout or 0)
                console.print(f"[yellow]Command timed out after {timeout_value}s:[/yellow] {' '.join(run_cmd)}")
                rc = 1
            except Exception as exc:
                detail = str(exc).strip()
                console.print(f"[yellow]Failed to run command:[/yellow] {detail[:600]}")
                if _docker_cli_missing(detail):
                    console.print(
                        "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
                    )
                elif _docker_daemon_unavailable(detail):
                    console.print(
                        "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
                    )
                rc = 1
            if _maybe_offer_openclaw_gateway_background(
                resolved_agent_ref,
                shortcut_match,
                run_args,
                rc,
                compose_dir,
                startup_timeout,
                instance_alias=resolved_instance_alias,
            ):
                raise typer.Exit(0)
            if rc == 0:
                _safe_apply_openclaw_setup_defaults(
                    resolved_agent_ref, shortcut_match.get("label", ""), compose_dir, run_env
                )
            raise typer.Exit(rc)
    
    if not run_mode:
        # Smart detection based on cached knowledge
        choices = []
        default_choice = None
        ui_width = max(60, min(console.width - 6, 108))
        
        onboarding_value = None
        setup_recommended_value = None
        choice_to_command: Dict[str, Dict[str, Any]] = {}
        if is_openclaw_agent:
            gateway_state, gateway_running = _compose_service_state(compose_dir, "openclaw-gateway")
            run_commands_by_label = {
                str(cmd.get("label", "")).strip().lower(): cmd
                for cmd in (app_meta.run_commands or [])
                if str(cmd.get("label", "")).strip()
            }
            console.print(f"[dim]OpenClaw gateway status:[/dim] [bold]{gateway_state}[/bold]")
            choices.append(_menu_section("Setup & Configuration"))
            choices.append(
                {
                    "name": _format_action_choice_title(
                        "Armorer-Managed Setup",
                        "Guided setup with Armorer validation, credentials, and channel checks.",
                        tag="managed",
                        width=ui_width,
                    ),
                    "value": "action::openclaw_managed_setup",
                }
            )
            native_config_cmd = run_commands_by_label.get("config")
            if native_config_cmd:
                choice_to_command["action::openclaw_native_setup"] = native_config_cmd
                choices.append(
                    {
                        "name": _format_action_choice_title(
                            "OpenClaw Native Wizard",
                            "Run OpenClaw's built-in interactive configure flow.",
                            tag="native",
                            width=ui_width,
                        ),
                        "value": "action::openclaw_native_setup",
                    }
                )
            choices.append(_menu_section("Run & Access"))
            choices.append(
                {
                    "name": _format_action_choice_title(
                        "Stop Gateway" if gateway_running else "Start Gateway",
                        f"Gateway is currently {gateway_state}. Toggle the OpenClaw background service.",
                        tag="gateway",
                        width=ui_width,
                    ),
                    "value": "action::openclaw_gateway_toggle",
                }
            )
            for action_label in ("tui", "help"):
                cmd = run_commands_by_label.get(action_label)
                if not cmd:
                    continue
                label_map = {
                    "tui": "Open TUI",
                    "help": "CLI Help",
                }
                choice_value = f"run::{str(cmd.get('label', '')).strip()}"
                choice_to_command[choice_value] = cmd
                choices.append(
                    {
                        "name": _format_action_choice_title(
                            label_map.get(action_label, str(cmd.get("label", "")).strip() or action_label.title()),
                            _describe_run_command(cmd),
                            tag="run",
                            width=ui_width,
                        ),
                        "value": choice_value,
                    }
                )
            choices.append(_menu_section("Other Actions"))
        # 1. If we have verified run commands (e.g. "Setup Wizard", "Onboard"), offer them
        elif app_meta.run_commands:
            choices.append(_menu_section("Actions"))
            for cmd in app_meta.run_commands:
                label = str(cmd.get("label", ""))
                desc = _describe_run_command(cmd)
                choice_value = f"run::{label}"
                is_setup_cmd = _is_setup_run_command(cmd)
                tag = "setup" if is_setup_cmd else "run"
                choice_title = _format_action_choice_title(label, desc, tag=tag, width=ui_width)
                choices.append({"name": choice_title, "value": choice_value})
                choice_to_command[choice_value] = cmd
                if "onboard" in label.lower() and onboarding_value is None:
                    onboarding_value = choice_value
                if is_setup_cmd and setup_recommended_value is None:
                    setup_recommended_value = choice_value
            choices.append(_menu_section("Other"))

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
            ]
        )
        if not is_openclaw_agent:
            choices.append(
                {
                    "name": _format_action_choice_title(
                        "Stop services",
                        "Stop running services for this installation.",
                        tag="control",
                        width=ui_width,
                    ),
                    "value": "action::stop",
                }
            )
        
        # Determine default
        default_choice = "action::custom"
        if is_openclaw_agent:
            default_choice = "action::openclaw_managed_setup"
        elif onboarding_value:
            default_choice = onboarding_value
        elif setup_recommended_value:
            default_choice = setup_recommended_value

        console.print(f"\n[dim]Tip: You can also run custom commands directly: [bold]armorer run {agent} -- <command>[/bold][/dim]")
        recommended_value = "action::openclaw_managed_setup" if is_openclaw_agent else (onboarding_value or setup_recommended_value)
        if recommended_value:
            rec_cmd = choice_to_command.get(recommended_value, {})
            if recommended_value == "action::openclaw_managed_setup":
                rec_label = "Armorer-Managed Setup"
                rec_desc = "Recommended for first-time setup and ongoing managed configuration."
            else:
                rec_label = str(rec_cmd.get("label", "Setup")).strip() or "Setup"
                rec_desc = _describe_run_command(rec_cmd) if rec_cmd else "Run setup helpers."
            console.print(f"[dim]Recommended: [bold]{rec_label}[/bold] · {rec_desc}[/dim]")

        mode_choice = _ui_select(
            f"Select action for {agent}:",
            choices=choices,
            default=default_choice,
        )
        
        if not mode_choice: raise typer.Exit()
        
        if mode_choice == "action::openclaw_managed_setup":
            rc = _run_armorer_managed_openclaw_setup(resolved_instance_alias)
            if rc == 0:
                return
            raise typer.Exit(rc)
        if mode_choice == "action::openclaw_gateway_toggle":
            gateway_state, gateway_running = _compose_service_state(compose_dir, "openclaw-gateway")
            if gateway_running:
                stop_result = subprocess.run(
                    ["docker", "compose", "stop", "openclaw-gateway"],
                    cwd=compose_dir,
                    capture_output=True,
                    text=True,
                )
                if stop_result.returncode != 0:
                    detail = ((stop_result.stderr or "") + "\n" + (stop_result.stdout or "")).strip()
                    console.print(f"[yellow]Failed to stop gateway:[/yellow] {detail[:600]}")
                    raise typer.Exit(stop_result.returncode or 1)
                console.print("[green]OpenClaw gateway stopped.[/green]")
                return
            run_env = _runtime_env_for_execution(False)
            if not _ensure_startup_services_ready(
                compose_dir,
                ["openclaw-gateway"],
                timeout_seconds=min(startup_timeout, 180),
                runtime_env=run_env,
            ):
                raise typer.Exit(1)
            console.print("[green]OpenClaw gateway started.[/green]")
            return
        if mode_choice == "action::openclaw_native_setup":
            native_cmd = choice_to_command.get("action::openclaw_native_setup")
            if not native_cmd:
                raise typer.Exit(1)
            mode_choice = f"run::{str(native_cmd.get('label', '')).strip()}"

        if str(mode_choice).startswith("run::"):
            # Execute cached command directly
            cmd_data = choice_to_command.get(str(mode_choice))
            if not cmd_data:
                cmd_label = str(mode_choice).replace("run::", "", 1)
                cmd_data = next(c for c in app_meta.run_commands if c.get("label") == cmd_label)
            
            service_name = cmd_data.get("service")
            run_args = cmd_data.get("command", "").split()
            read_only_check = is_openclaw_agent and _openclaw_is_read_only_check(run_args)
            run_env = _runtime_env_for_execution(read_only_check)
            prereq_services = list(getattr(known_spec, "startup_services", []) or [])
            ensured_prereqs = False
            gateway_ready_for_exec = False
            gateway_exec_candidate = (
                is_openclaw_agent
                and str(service_name or "").strip() in {"openclaw-cli", "openclaw-gateway"}
                and _openclaw_is_read_only_check(run_args)
            )
            if _should_ensure_prereq_services(prereq_services, service_name) and not _is_setup_run_command(cmd_data):
                console.print(f"[dim]Ensuring prerequisite services are ready: {', '.join(prereq_services)}[/dim]")
                if not _ensure_startup_services_ready(
                    compose_dir,
                    prereq_services,
                    timeout_seconds=min(startup_timeout, 180),
                    runtime_env=run_env,
                ):
                    raise typer.Exit(1)
                ensured_prereqs = True
            if ensured_prereqs and gateway_exec_candidate:
                gateway_ready_for_exec = _wait_openclaw_gateway_reachable(
                    compose_dir, run_env, timeout_seconds=min(startup_timeout, 120)
                )
                if not gateway_ready_for_exec:
                    if bool(getattr(_wait_openclaw_gateway_reachable, "last_failure_is_fatal", False)):
                        console.print(
                            "[yellow]OpenClaw gateway probe hit a fatal Docker error; aborting run instead of fallback execution.[/yellow]",
                            soft_wrap=True,
                        )
                        raise typer.Exit(1)
                    console.print("[yellow]OpenClaw gateway did not report reachable in time; continuing anyway.[/yellow]")
            
            _prefill_from_vault_checklist(agent, install_dir, cmd_data.get("label", ""), run_args)

            console.print(f"\n[cyan]▶ Armorer Running Shortcut: docker compose run --rm {service_name} {' '.join(run_args)}[/cyan]")
            run_cmd = ["docker", "compose", "run", "--rm", "--service-ports"]
            use_no_deps = ensured_prereqs
            fallback_with_deps = False
            if (
                ensured_prereqs
                and gateway_exec_candidate
                and not gateway_ready_for_exec
            ):
                use_no_deps = False
                fallback_with_deps = True
            if use_no_deps:
                run_cmd.append("--no-deps")
            run_cmd.extend([service_name] + run_args)
            exec_override = (
                _openclaw_gateway_exec_override(resolved_agent_ref, service_name, run_args)
                if ensured_prereqs and gateway_exec_candidate and gateway_ready_for_exec
                else None
            )
            if exec_override:
                run_cmd = exec_override
                console.print(
                    f"[dim]Using gateway exec path for OpenClaw: {' '.join(run_cmd)}[/dim]"
                )
            elif fallback_with_deps:
                console.print(
                    "[dim]Falling back to compose run with dependencies because OpenClaw gateway probe was not reachable.[/dim]"
                )
            command_timeout = None
            if is_openclaw_agent and _openclaw_is_read_only_check(run_args):
                command_timeout = max(30, min(startup_timeout, 180))
            try:
                result = subprocess.run(
                    run_cmd,
                    cwd=compose_dir, env=run_env,
                    stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr,
                    timeout=command_timeout,
                )
                rc = int(result.returncode)
            except KeyboardInterrupt:
                rc = 130
            except subprocess.TimeoutExpired as exc:
                timeout_value = int(exc.timeout) if exc.timeout is not None else int(command_timeout or 0)
                console.print(f"[yellow]Command timed out after {timeout_value}s:[/yellow] {' '.join(run_cmd)}")
                rc = 1
            except Exception as exc:
                detail = str(exc).strip()
                console.print(f"[yellow]Failed to run command:[/yellow] {detail[:600]}")
                if _docker_cli_missing(detail):
                    console.print(
                        "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
                    )
                elif _docker_daemon_unavailable(detail):
                    console.print(
                        "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
                    )
                rc = 1
            if _maybe_offer_openclaw_gateway_background(
                resolved_agent_ref,
                cmd_data,
                run_args,
                rc,
                compose_dir,
                startup_timeout,
                instance_alias=resolved_instance_alias,
            ):
                return
            if rc == 0:
                _safe_apply_openclaw_setup_defaults(resolved_agent_ref, cmd_data.get("label", ""), compose_dir, run_env)
                return  # Exit after running shortcut
            raise typer.Exit(rc)

        if mode_choice == "action::custom":
            run_mode = "interactive"
        elif mode_choice == "action::stop":
            try:
                stop_result = subprocess.run(
                    ["docker", "compose", "down"],
                    cwd=compose_dir,
                    capture_output=True,
                    text=True,
                )
            except Exception as exc:
                detail = str(exc).strip()
                console.print(f"[yellow]Failed to stop services:[/yellow] {detail[:600]}")
                if _docker_cli_missing(detail):
                    console.print(
                        "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
                    )
                elif _docker_daemon_unavailable(detail):
                    console.print(
                        "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
                    )
                raise typer.Exit(1)
            if stop_result.returncode != 0:
                detail = ((stop_result.stderr or "") + "\n" + (stop_result.stdout or "")).strip()
                if not detail:
                    detail = f"docker compose down exited with status {stop_result.returncode}"
                console.print(f"[yellow]Failed to stop services:[/yellow] {detail[:600]}")
                if _docker_cli_missing(detail):
                    console.print(
                        "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
                    )
                elif _docker_daemon_unavailable(detail):
                    console.print(
                        "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
                    )
                raise typer.Exit(stop_result.returncode or 1)
            return
        else:
            run_mode = "interactive"
        
        if _ui_confirm("Remember preference?", default=False):
            app_meta.run_preference = run_mode
            _try_persist_registry_app_metadata(registry, app_meta, context="run preference save")
    
    repair_budget = 3
    core_available = True
    if run_mode in {"background", "headless"}:
        core_available = False
        console.print("[dim]Skipping Armorer Core startup for background/headless run.[/dim]")
    else:
        try:
            _ensure_armorer_core()
        except SystemExit:
            core_available = False
            console.print("[yellow]Warning: Armorer Core unavailable; continuing without autonomous repair features.[/yellow]")
        except Exception as e:
            core_available = False
            console.print(f"[yellow]Warning: Armorer Core startup failed ({e}); continuing without autonomous repair features.[/yellow]")
    if core_available:
        _apply_learned_repairs_before_run(agent, install_dir)
    while True:
        if run_mode == "background" or run_mode == "headless":
            _ensure_run_runtime_prepared(False)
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
            target_services = (
                ", ".join(known_spec.startup_services)
                if known_spec and known_spec.startup_services
                else "all compose services"
            )
            console.print(
                "[dim]Starting Docker services for "
                f"[bold]{agent}[/bold]: {target_services} "
                f"(cwd: {compose_dir}, timeout: {startup_timeout}s)[/dim]"
            )
            console.print(
                "[dim]Docker may stay quiet here while it pulls/extracts images. "
                "Use `docker compose ps` or `docker compose logs -f` in the install directory to watch progress.[/dim]"
            )
            timed_out = False
            try:
                result = subprocess.run(
                    up_cmd,
                    cwd=compose_dir,
                    env=run_env,
                    capture_output=True,
                    text=True,
                    timeout=startup_timeout,
                )
            except subprocess.TimeoutExpired:
                # Some compose projects can wait on long health/migration chains.
                # Treat timeout as provisional failure unless services actually appear.
                timed_out = True
                result = subprocess.CompletedProcess(
                    up_cmd,
                    124,
                    "",
                    f"compose up timed out after {startup_timeout}s",
                )
            except Exception as exc:
                detail = str(exc).strip()
                console.print(f"[yellow]docker compose up failed:[/yellow] {detail[:600]}")
                if _docker_cli_missing(detail):
                    console.print(
                        "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
                    )
                elif _docker_daemon_unavailable(detail):
                    console.print(
                        "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
                    )
                raise typer.Exit(1)
            if result.returncode != 0 and "no service selected" in ((result.stderr or "") + "\n" + (result.stdout or "")).lower():
                profiles = _collect_compose_profiles(compose_dir)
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
                            cwd=compose_dir,
                            env=run_env,
                            capture_output=True,
                            text=True,
                            timeout=startup_timeout,
                        )
                    except subprocess.TimeoutExpired:
                        timed_out = True
                        result = subprocess.CompletedProcess(
                            profile_cmd,
                            124,
                            "",
                            f"compose up with profiles timed out after {startup_timeout}s",
                        )
                    except Exception as exc:
                        detail = str(exc).strip()
                        console.print(f"[yellow]docker compose up failed:[/yellow] {detail[:600]}")
                        if _docker_cli_missing(detail):
                            console.print(
                                "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
                            )
                        elif _docker_daemon_unavailable(detail):
                            console.print(
                                "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
                            )
                        raise typer.Exit(1)
                    if result.returncode == 0:
                        console.print(f"[dim]Started with compose profiles: {', '.join(profiles)}[/dim]")
            if result.returncode == 0:
                if _is_profile_only_compose(compose_dir):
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
                    instability = _detect_stack_instability(compose_dir)
                    if not instability:
                        break
                    time.sleep(3)
                if not instability:
                    console.print(Panel(f"Agent [bold]{agent}[/bold] active in background.", border_style="green"))
                    break
                console.print(f"[yellow]Runtime instability detected:[/yellow]\n{instability}")
            else:
                if timed_out:
                    instability = _detect_stack_instability(compose_dir)
                    if not instability:
                        console.print(
                            Panel(
                                f"Agent [bold]{agent}[/bold] active in background.",
                                border_style="green",
                            )
                        )
                        break
                    defined = _defined_compose_services(compose_dir)
                    defined_note = f" Defined services: {', '.join(defined)}." if defined else ""
                    diag_services = list(getattr(known_spec, "startup_services", []) or [])
                    diagnostics = _recent_compose_diagnostics(compose_dir, diag_services or None)
                    console.print(
                        "[yellow]docker compose up timed out[/yellow]: "
                        f"{(result.stderr or '').strip() or 'startup exceeded 120s.'}"
                        f"\n{instability}{defined_note}"
                    )
                    if diagnostics:
                        console.print(f"[dim]{diagnostics}[/dim]")
                combined_err = ((result.stderr or "") + "\n" + (result.stdout or "")).strip()
                conflict_port = _extract_port_conflict(combined_err)
                if conflict_port:
                    holders = _containers_using_port(conflict_port)
                    do_auto_remap = True
                    if sys.stdin.isatty() and holders:
                        should_remap = _ui_confirm(
                            f"Port {conflict_port} is in use. Auto-remap this instance to free ports and retry?",
                            default=False,
                        )
                        do_auto_remap = bool(should_remap)
                    if do_auto_remap:
                        remaps = _auto_remap_conflicting_ports(install_dir, target_port=conflict_port)
                        if remaps:
                            msg = ", ".join(f"{old}->{new}" for old, new in sorted(remaps.items()))
                            console.print(f"[yellow]Auto-remapped ports for {agent}: {msg}. Retrying...[/yellow]")
                            continue
                    holder_note = f" (used by: {', '.join(holders)})" if holders else ""
                    console.print(
                        f"[red]Port conflict[/red]: {conflict_port}{holder_note}. "
                        f"Stop conflicting stack(s) or change service ports for [bold]{agent}[/bold]."
                    )
                    raise typer.Exit(1)
                if not timed_out:
                    detail = (result.stderr or result.stdout or "").strip()
                    if not detail:
                        detail = "compose exited without diagnostic output"
                    console.print(f"[yellow]docker compose up failed:[/yellow] {detail[:600]}")
                    if _docker_cli_missing(detail):
                        console.print(
                            "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
                        )
                    elif _docker_daemon_unavailable(detail):
                        console.print(
                            "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
                        )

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
                    "[bold cyan]🚀 Command Shortcuts[/bold cyan]\n"
                    "Armorer found these pre-defined commands for this agent.",
                    border_style="cyan", expand=False
                ))
                
                shortcut_labels = [c.get("label") for c in app_meta.run_commands]
                default_shortcut = next((lbl for lbl in shortcut_labels if isinstance(lbl, str) and "onboard" in lbl.lower()), None)
                shortcut_choices = shortcut_labels + [Separator(), "Run custom command / Pick service", "Back"]
                sc_choice = _ui_select("Select an action:", choices=shortcut_choices, default=default_shortcut)
                
                if not sc_choice or sc_choice == "Back": return
                
                if sc_choice != "Run custom command / Pick service":
                    cmd_data = next(c for c in app_meta.run_commands if c.get("label") == sc_choice)
                    service_name = cmd_data.get("service")
                    # Replace command if arguments provided, or use cached
                    run_args = ctx.args if ctx.args else cmd_data.get("command", "").split()
                    read_only_check = is_openclaw_agent and _openclaw_is_read_only_check(run_args)
                    run_env = _runtime_env_for_execution(read_only_check)
                    prereq_services = list(getattr(known_spec, "startup_services", []) or [])
                    ensured_prereqs = False
                    gateway_ready_for_exec = False
                    gateway_exec_candidate = (
                        is_openclaw_agent
                        and str(service_name or "").strip() in {"openclaw-cli", "openclaw-gateway"}
                        and _openclaw_is_read_only_check(run_args)
                    )
                    if _should_ensure_prereq_services(prereq_services, service_name):
                        console.print(f"[dim]Ensuring prerequisite services are ready: {', '.join(prereq_services)}[/dim]")
                        if not _ensure_startup_services_ready(
                            compose_dir,
                            prereq_services,
                            timeout_seconds=min(startup_timeout, 180),
                            runtime_env=run_env,
                        ):
                            raise typer.Exit(1)
                        ensured_prereqs = True
                    if ensured_prereqs and gateway_exec_candidate:
                        gateway_ready_for_exec = _wait_openclaw_gateway_reachable(
                            compose_dir, run_env, timeout_seconds=min(startup_timeout, 120)
                        )
                        if not gateway_ready_for_exec:
                            if bool(getattr(_wait_openclaw_gateway_reachable, "last_failure_is_fatal", False)):
                                console.print(
                                    "[yellow]OpenClaw gateway probe hit a fatal Docker error; aborting run instead of fallback execution.[/yellow]",
                                    soft_wrap=True,
                                )
                                raise typer.Exit(1)
                            console.print("[yellow]OpenClaw gateway did not report reachable in time; continuing anyway.[/yellow]")
                    _prefill_from_vault_checklist(agent, install_dir, cmd_data.get("label", ""), run_args)
                    
                    # Execute the shortcut
                    console.print(f"\n[cyan]▶ Armorer Running Shortcut: docker compose run --rm {service_name} {' '.join(run_args)}[/cyan]")
                    run_cmd = ["docker", "compose", "run", "--rm", "--service-ports"]
                    use_no_deps = ensured_prereqs
                    fallback_with_deps = False
                    if (
                        ensured_prereqs
                        and gateway_exec_candidate
                        and not gateway_ready_for_exec
                    ):
                        use_no_deps = False
                        fallback_with_deps = True
                    if use_no_deps:
                        run_cmd.append("--no-deps")
                    run_cmd.extend([service_name] + run_args)
                    exec_override = (
                        _openclaw_gateway_exec_override(resolved_agent_ref, service_name, run_args)
                        if ensured_prereqs and gateway_exec_candidate and gateway_ready_for_exec
                        else None
                    )
                    if exec_override:
                        run_cmd = exec_override
                        console.print(
                            f"[dim]Using gateway exec path for OpenClaw: {' '.join(run_cmd)}[/dim]"
                        )
                    elif fallback_with_deps:
                        console.print(
                            "[dim]Falling back to compose run with dependencies because OpenClaw gateway probe was not reachable.[/dim]"
                        )
                    command_timeout = None
                    if is_openclaw_agent and _openclaw_is_read_only_check(run_args):
                        command_timeout = max(30, min(startup_timeout, 180))
                    try:
                        result = subprocess.run(
                            run_cmd,
                            cwd=compose_dir, env=run_env,
                            stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr,
                            timeout=command_timeout,
                        )
                        rc = int(result.returncode)
                    except KeyboardInterrupt:
                        rc = 130
                    except subprocess.TimeoutExpired as exc:
                        timeout_value = int(exc.timeout) if exc.timeout is not None else int(command_timeout or 0)
                        console.print(f"[yellow]Command timed out after {timeout_value}s:[/yellow] {' '.join(run_cmd)}")
                        rc = 1
                    except Exception as exc:
                        detail = str(exc).strip()
                        console.print(f"[yellow]Failed to run command:[/yellow] {detail[:600]}")
                        if _docker_cli_missing(detail):
                            console.print(
                                "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
                            )
                        elif _docker_daemon_unavailable(detail):
                            console.print(
                                "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
                            )
                        rc = 1
                    if _maybe_offer_openclaw_gateway_background(
                        resolved_agent_ref,
                        cmd_data,
                        run_args,
                        rc,
                        compose_dir,
                        startup_timeout,
                        instance_alias=resolved_instance_alias,
                    ):
                        return
                    if rc == 0:
                        _safe_apply_openclaw_setup_defaults(resolved_agent_ref, cmd_data.get("label", ""), compose_dir, run_env)
                        return
                    raise typer.Exit(rc)

            # 2. Standard interactive flow (if no shortcut selected)
            import yaml
            compose_path = compose_dir / "docker-compose.yml"
            if not compose_path.exists():
                compose_path = compose_dir / "docker-compose.yaml"
            with open(compose_path) as f:
                compose_data = yaml.safe_load(f)
            services_data = compose_data.get("services", {})
            services = list(services_data.keys())
            if not services:
                console.print("[red]Error: No services found in docker-compose file.[/red]")
                raise typer.Exit(1)

            service_name = _pick_interactive_service(services_data, services, ctx.args)

            # Stop any background containers first to avoid port conflicts
            def _warn_preflight_failure(prefix: str, detail: str) -> None:
                clean_detail = str(detail or "").strip()
                if clean_detail:
                    console.print(f"[yellow]{prefix}:[/yellow] {clean_detail[:600]}")
                else:
                    console.print(f"[yellow]{prefix}.[/yellow]")
                if _docker_cli_missing(clean_detail):
                    console.print(
                        "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
                    )
                elif _docker_daemon_unavailable(clean_detail):
                    console.print(
                        "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
                    )

            inspect_failure_detail = ""
            try:
                running = subprocess.run(
                    ["docker", "compose", "ps", "-q"],
                    cwd=compose_dir, capture_output=True, text=True,
                )
            except Exception as exc:
                inspect_failure_detail = str(exc).strip()
                _warn_preflight_failure("Failed to inspect running services", inspect_failure_detail)
                running = subprocess.CompletedProcess(
                    ["docker", "compose", "ps", "-q"], 1, "", inspect_failure_detail
                )
            if running.returncode != 0:
                inspect_detail = ((running.stderr or "") + "\n" + (running.stdout or "")).strip()
                if inspect_detail and inspect_detail != inspect_failure_detail:
                    _warn_preflight_failure("Failed to inspect running services", inspect_detail)
            if running.stdout.strip():
                console.print("[dim]Stopping background services to free ports...[/dim]")
                try:
                    down_result = subprocess.run(
                        ["docker", "compose", "down"], cwd=compose_dir, capture_output=True, text=True
                    )
                except Exception as exc:
                    _warn_preflight_failure("Failed to stop background services", str(exc).strip())
                else:
                    if down_result.returncode != 0:
                        down_detail = ((down_result.stderr or "") + "\n" + (down_result.stdout or "")).strip()
                        if not down_detail:
                            down_detail = f"docker compose down exited with status {down_result.returncode}"
                        _warn_preflight_failure("Failed to stop background services", down_detail)

            _prefill_from_vault_checklist(agent, install_dir, "custom", ctx.args)
            run_env = _runtime_env_for_execution(openclaw_read_only_check)
            run_cmd = ["docker", "compose", "run", "--rm", "--service-ports", service_name] + ctx.args
            command_timeout = None
            if is_openclaw_agent and _openclaw_is_read_only_check(list(ctx.args)):
                command_timeout = max(30, min(startup_timeout, 180))
            try:
                result = subprocess.run(
                    run_cmd,
                    cwd=compose_dir, env=run_env,
                    stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr,
                    timeout=command_timeout,
                )
            except KeyboardInterrupt:
                console.print("\n[yellow]○ Run interrupted by user.[/yellow]")
                raise typer.Exit(0)
            except subprocess.TimeoutExpired as exc:
                timeout_value = int(exc.timeout) if exc.timeout is not None else int(command_timeout or 0)
                console.print(f"[yellow]Command timed out after {timeout_value}s:[/yellow] {' '.join(run_cmd)}")
                result = subprocess.CompletedProcess(run_cmd, 1, "", f"timed out after {timeout_value}s")
            except Exception as exc:
                detail = str(exc).strip()
                console.print(f"[yellow]Failed to run command:[/yellow] {detail[:600]}")
                if _docker_cli_missing(detail):
                    console.print(
                        "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
                    )
                elif _docker_daemon_unavailable(detail):
                    console.print(
                        "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
                    )
                result = subprocess.CompletedProcess(run_cmd, 1, "", detail)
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
    app_meta = _get_app_with_openclaw_fallback(registry, agent)
    if not app_meta:
        matches = _instances_for_agent(registry, agent)
        if len(matches) == 1:
            app_meta = matches[0]
        elif len(matches) > 1:
            if sys.stdin.isatty():
                selected = questionary.select(
                    f"Multiple '{_infer_agent_id(agent)}' instances found. Select one to scan:",
                    choices=[m.name for m in matches],
                ).ask()
                if selected:
                    app_meta = _get_app_with_openclaw_fallback(registry, selected)
            else:
                names = ", ".join(m.name for m in matches)
                console.print(f"[red]Error: Multiple instances found for '{agent}': {names}. Use an alias.[/red]")
                raise typer.Exit(1)
        if not app_meta:
            _print_agent_not_found(agent)
            raise typer.Exit(1)
        
    from armorer.scanner import VulnerabilityScanner
    install_dir = _resolve_install_path(app_meta.install_path)
    scanner = VulnerabilityScanner(target_dir=str(install_dir))
    
    with console.status(f"[bold cyan]🛡️  Scanning {agent}..."):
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
    _ensure_otel_bridge_autostart()
    _ensure_telegram_gateway_autostart()
    _check_notifications()
    _print_logo()

    from armorer.scanner import VulnerabilityScanner
    from armorer.installers.dynamic import DynamicInstaller

    registry = AppRegistry()
    agent_id = _infer_agent_id(agent)
    if use:
        existing = _get_app_with_openclaw_fallback(registry, use)
        if not existing:
            console.print(f"[red]Error: Alias '{use}' not found.[/red]")
            if agent_id == "openclaw":
                openclaw_aliases = sorted({str(app.name).strip() for app in _instances_for_agent(registry, "openclaw") if str(app.name).strip()})
                if openclaw_aliases:
                    console.print(
                        "[dim]Installed OpenClaw aliases: " + ", ".join(openclaw_aliases) + ".[/dim]"
                    )
                else:
                    console.print(
                        "[dim]OpenClaw is not installed for this environment. Ask Armorer chat/TUI to "
                        "`install openclaw`, or run `armorer install openclaw --yes`.[/dim]"
                    )
            raise typer.Exit(1)
        if yes or not sys.stdin.isatty():
            run(ctx, use, mode="background")
        else:
            run(ctx, use)
        return

    existing_instances = _instances_for_agent(registry, agent)
    instance_name = (alias or "").strip() if alias else ""
    if instance_name:
        existing_alias = _get_app_with_openclaw_fallback(registry, instance_name)
        if existing_alias:
            if _can_reinstall_stale_default_openclaw_alias(registry, agent, instance_name):
                console.print(
                    "[dim]Existing `openclaw` registry metadata points to a missing runtime. Reinstalling it in place.[/dim]"
                )
            else:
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
            if _get_app_with_openclaw_fallback(registry, instance_name):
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
        with console.status("[bold cyan]🛡️  Scanning for vulnerabilities..."):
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
        elif not getattr(installer, "_did_autostart_after_install", False):
            console.print(Panel(f"Agent [bold]{app_name}[/bold] is installed and ready to run.", border_style="green"))
        else:
            console.print(Panel(f"Agent [bold]{app_name}[/bold] is running in the background.", border_style="green"))
    else:
        registry_view = AppRegistry()
        app_meta = _get_app_with_openclaw_fallback(registry_view, app_name)
        setup_cmd = _first_setup_run_command(app_meta.run_commands if app_meta else None)
        setup_available = bool(setup_cmd)
        if setup_available:
            do_setup = _ui_confirm(
                f"Would you like to run initial setup for {app_name} now?", default=True
            )
            if do_setup:
                if _infer_agent_id(app_name) == "openclaw":
                    rc = _run_armorer_managed_openclaw_setup(app_name)
                    if rc != 0:
                        raise typer.Exit(rc)
                    return
                setup_args = str(setup_cmd.get("command", "") or "").split()
                if setup_args:
                    original_args = list(ctx.args)
                    try:
                        ctx.args = setup_args
                        run(ctx, app_name)
                    finally:
                        ctx.args = original_args
                else:
                    run(ctx, app_name)
            else:
                launch = _ui_confirm(
                    f"Would you like to launch {app_name} now?", default=True
                )
                if launch:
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
    with console.status("[bold cyan]Loading installed agents...[/bold cyan]"):
        registry = AppRegistry()
        apps = _list_apps_with_openclaw_fallback(registry)

    if not apps:
        console.print("[yellow]No agents installed yet.[/yellow]  Run [bold]armorer install <agent>[/bold] to get started.")
        return

    with console.status("[bold cyan]Checking Docker container status...[/bold cyan]"):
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

    table = Table(title="🛡️  Installed Agents", border_style="cyan", show_lines=True)
    table.add_column("Alias", style="bold white", no_wrap=True)
    table.add_column("Agent", style="cyan", no_wrap=True)
    table.add_column("Status", no_wrap=True)
    table.add_column("Health", no_wrap=True)
    table.add_column("Path", style="dim")

    with console.status("[bold cyan]Building agent status table...[/bold cyan]"):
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
    app = _get_app_with_openclaw_fallback(registry, agent)
    if not app:
        matches = _instances_for_agent(registry, agent)
        if len(matches) == 1:
            app = matches[0]
        elif len(matches) > 1:
            if sys.stdin.isatty():
                selected = questionary.select(
                    f"Multiple '{_infer_agent_id(agent)}' instances found. Select one to stop:",
                    choices=[m.name for m in matches],
                ).ask()
                if selected:
                    app = _get_app_with_openclaw_fallback(registry, selected)
            else:
                names = ", ".join(m.name for m in matches)
                console.print(f"[red]Error: Multiple instances found for '{agent}': {names}. Use an alias.[/red]")
                raise typer.Exit(1)
        if not app:
            _print_agent_not_found(agent)
            raise typer.Exit(1)
    install_dir = _resolve_install_path(app.install_path)
    if not install_dir.exists():
        console.print(f"[red]Error: Install path no longer exists:[/red] {install_dir}")
        raise typer.Exit(1)
    try:
        res = subprocess.run(
            ["docker", "compose", "stop"],
            cwd=install_dir,
            capture_output=True,
            text=True,
        )
    except Exception as exc:
        detail = str(exc).strip()
        console.print(f"[yellow]Failed to stop services:[/yellow] {detail[:600]}")
        if _docker_cli_missing(detail):
            console.print(
                "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
            )
        elif _docker_daemon_unavailable(detail):
            console.print(
                "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
            )
        raise typer.Exit(1)

    if res.returncode != 0:
        detail = ((res.stderr or "") + "\n" + (res.stdout or "")).strip()
        if not detail:
            detail = f"docker compose stop exited with status {res.returncode}"
        console.print(f"[yellow]Failed to stop services:[/yellow] {detail[:600]}")
        if _docker_cli_missing(detail):
            console.print(
                "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
            )
        elif _docker_daemon_unavailable(detail):
            console.print(
                "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
            )
        raise typer.Exit(res.returncode or 1)

@app.command()
def uninstall(
    agent: str,
    force: bool = typer.Option(False, "--force", "-f", help="Force removal even if docker compose down fails or files are missing"),
):
    registry = AppRegistry()
    app = _get_app_with_openclaw_fallback(registry, agent)
    if not app:
        matches = _instances_for_agent(registry, agent)
        if len(matches) == 1:
            app = matches[0]
        elif len(matches) > 1:
            if sys.stdin.isatty():
                selected = questionary.select(
                    f"Multiple '{_infer_agent_id(agent)}' instances found. Select one to uninstall:",
                    choices=[m.name for m in matches],
                ).ask()
                if selected:
                    app = _get_app_with_openclaw_fallback(registry, selected)
            else:
                names = ", ".join(m.name for m in matches)
                console.print(f"[red]Error: Multiple instances found for '{agent}': {names}. Use an alias.[/red]")
                raise typer.Exit(1)
        if not app:
            _print_agent_not_found(agent)
            raise typer.Exit(1)

    if not force and not questionary.confirm(f"Delete {app.name} and all its data?").ask():
        return

    install_dir = _resolve_install_path(app.install_path)
    
    # 1. Attempt Graceful Shutdown
    if install_dir.exists():
        console.print(f"[dim]Stopping containers in {install_dir}...[/dim]")
        try:
            res = subprocess.run(
                ["docker", "compose", "down", "-v"],
                cwd=install_dir,
                capture_output=True,
                text=True,
            )
        except Exception as exc:
            detail = str(exc).strip()
            console.print(f"[yellow]docker compose down failed:[/yellow] {detail[:600]}")
            if _docker_cli_missing(detail):
                console.print(
                    "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
                )
            elif _docker_daemon_unavailable(detail):
                console.print(
                    "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
                )
            res = subprocess.CompletedProcess(["docker", "compose", "down", "-v"], 1, "", detail)
        
        if res.returncode != 0:
            detail = ((res.stderr or "") + "\n" + (res.stdout or "")).strip()
            if detail:
                console.print(f"[yellow]docker compose down failed:[/yellow] {detail[:600]}")
            if _docker_cli_missing(detail):
                console.print(
                    "[dim]Docker CLI is required for this command. Install Docker and ensure `docker` is on PATH, then retry.[/dim]"
                )
            elif _docker_daemon_unavailable(detail):
                console.print(
                    "[dim]Docker daemon access is required for this command. Start Docker Desktop or grant access to /var/run/docker.sock, then retry.[/dim]"
                )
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
    
    choices = [
        "Change Model",
        "Update API Keys",
        "Configure Guard (LLM Guard)",
        "Configure Daily Reports",
        "Configure Langfuse",
        "View Current Config",
        "Back",
    ]
    
    while True:
        choice = questionary.select("Settings:", choices=choices).ask()
        if not choice or choice == "Back": break
        
        if choice == "Change Model":
            provider = questionary.select("Select Provider:", choices=["openai", "anthropic", "gemini", "bedrock", "openrouter", "ollama"]).ask()
            if not provider:
                continue
            config_manager.set_key("MODEL_PROVIDER", provider)

            defaults = {
                "openai": "gpt-4o",
                "anthropic": "claude-sonnet-4-20250514",
                "gemini": "gemini-2.0-flash",
                "bedrock": "us.anthropic.claude-3-7-sonnet-20250219-v1:0",
                "openrouter": "qwen/qwen-2.5-coder-32b-instruct",
                "ollama": "llama3",
            }
            default_model = defaults.get(provider, "gpt-4o")
            model = questionary.text(
                f"Enter Model ID (default: {default_model}):",
            ).ask()
            model = model.strip() if model else ""
            if not model:
                model = default_model
            config_manager.set_key("Armorer_MODEL", model)
            
            if provider == "ollama":
                base_url = questionary.text("Enter Ollama Base URL (default: http://localhost:11434/v1/):").ask()
                if not base_url:
                    base_url = "http://localhost:11434/v1/"
                
                # Check connectivity
                with console.status(f"[bold cyan]Testing connectivity to {base_url}..."):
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

        elif choice == "Configure Langfuse":
            current_lf = (config_manager.get_key("LANGFUSE_ENABLED") or "false").lower() == "true"
            toggle_label = "Disable (currently on)" if current_lf else "Enable (currently off)"
            lf_action = questionary.select(
                "Langfuse Observability:",
                choices=[toggle_label, "Set API Keys", "Set Base URL", "Back"]
            ).ask()
            if not lf_action or lf_action == "Back":
                continue

            if lf_action == toggle_label:
                if current_lf:
                    # Disabling — no validation needed
                    config_manager.set_key("LANGFUSE_ENABLED", "false")
                    console.print("[green]✗ Disabled[/green] Langfuse tracing")
                else:
                    # Enabling — ensure credentials are present
                    pub = config_manager.find_vault_key("LANGFUSE_PUBLIC_KEY")
                    sec = config_manager.find_vault_key("LANGFUSE_SECRET_KEY")
                    base = config_manager.get_key("LANGFUSE_BASE_URL")

                    if not pub:
                        pub = questionary.password("LANGFUSE_PUBLIC_KEY is required:").ask()
                        if pub:
                            config_manager.save_to_vault("LANGFUSE_PUBLIC_KEY", pub, description="Langfuse Public Key")
                    if not sec:
                        sec = questionary.password("LANGFUSE_SECRET_KEY is required:").ask()
                        if sec:
                            config_manager.save_to_vault("LANGFUSE_SECRET_KEY", sec, description="Langfuse Secret Key")
                    if not base:
                        region = questionary.select(
                            "Langfuse Region:",
                            choices=[
                                "EU (cloud.langfuse.com)",
                                "US (us.cloud.langfuse.com)",
                                "Custom / Self-hosted",
                            ]
                        ).ask()
                        if region and "EU" in region:
                            base = "https://cloud.langfuse.com"
                        elif region and "US" in region:
                            base = "https://us.cloud.langfuse.com"
                        elif region:
                            base = questionary.text("Enter Langfuse base URL:").ask()
                        if base:
                            config_manager.set_key("LANGFUSE_BASE_URL", base)

                    if pub and sec:
                        config_manager.set_key("LANGFUSE_ENABLED", "true")
                        console.print("[green]✓ Enabled[/green] Langfuse tracing")
                    else:
                        console.print("[red]✗ Cannot enable — missing API keys.[/red]")

            elif lf_action == "Set API Keys":
                pub = questionary.password("Enter LANGFUSE_PUBLIC_KEY:").ask()
                if pub:
                    config_manager.save_to_vault(
                        "LANGFUSE_PUBLIC_KEY", pub, description="Langfuse Public Key"
                    )
                    console.print("[green]✓ LANGFUSE_PUBLIC_KEY saved[/green]")
                sec = questionary.password("Enter LANGFUSE_SECRET_KEY:").ask()
                if sec:
                    config_manager.save_to_vault(
                        "LANGFUSE_SECRET_KEY", sec, description="Langfuse Secret Key"
                    )
                    console.print("[green]✓ LANGFUSE_SECRET_KEY saved[/green]")

            elif lf_action == "Set Base URL":
                region = questionary.select(
                    "Langfuse Region:",
                    choices=[
                        "EU (cloud.langfuse.com)",
                        "US (us.cloud.langfuse.com)",
                        "Custom / Self-hosted",
                    ]
                ).ask()
                if region and "EU" in region:
                    config_manager.set_key("LANGFUSE_BASE_URL", "https://cloud.langfuse.com")
                elif region and "US" in region:
                    config_manager.set_key("LANGFUSE_BASE_URL", "https://us.cloud.langfuse.com")
                elif region:
                    url = questionary.text("Enter Langfuse base URL:").ask()
                    if url:
                        config_manager.set_key("LANGFUSE_BASE_URL", url)
                if region:
                    console.print(f"[green]✓ Langfuse base URL updated[/green]")

        elif choice == "Configure Guard (LLM Guard)":
            from armorer.security.conversation_guard import ConversationGuard

            guard = ConversationGuard(config_dir=_armorer_config_dir())

            while True:
                settings = guard.get_guard_settings()
                status = guard.llm_guard_status()
                enabled = bool(settings.get("llm_guard_enabled", True))
                state_label = "on" if enabled else "off"
                available_label = "available" if status.get("available") else "not installed"
                sub_choice = questionary.select(
                    f"Guard settings (LLM Guard is {state_label}, package {available_label}):",
                    choices=[
                        "Toggle LLM Guard",
                        "Configure Input Scanners",
                        "Configure Output Scanners",
                        "View Guard Status",
                        "Back",
                    ],
                ).ask()

                if not sub_choice or sub_choice == "Back":
                    break

                if sub_choice == "Toggle LLM Guard":
                    settings["llm_guard_enabled"] = not enabled
                    guard.save_guard_settings(settings)
                    console.print(
                        f"[green]✓ LLM Guard {'enabled' if settings['llm_guard_enabled'] else 'disabled'} in guard settings.[/green]"
                    )
                    continue

                if sub_choice in {"Configure Input Scanners", "Configure Output Scanners"}:
                    scanner_type = "input" if "Input" in sub_choice else "output"
                    scanner_key = f"{scanner_type}_scanners"
                    signatures = guard.available_scanners(scanner_type)
                    scanner_cfg = settings.get(scanner_key, {})
                    scanner_cfg = scanner_cfg if isinstance(scanner_cfg, dict) else {}
                    unsupported = {"Anonymize", "Deanonymize"}
                    hidden = sorted([n for n in signatures.keys() if n in unsupported])
                    names = sorted([n for n in signatures.keys() if n not in unsupported])
                    if not names:
                        console.print(f"[yellow]No {scanner_type} scanners discovered.[/yellow]")
                        continue
                    if hidden:
                        console.print(
                            f"[dim]Hidden unsupported scanners for this UI: {', '.join(hidden)}[/dim]"
                        )

                    current_enabled = {
                        n for n, cfg in scanner_cfg.items() if isinstance(cfg, dict) and bool(cfg.get("enabled"))
                    }

                    def _plain_sig(sig: str, max_len: int = 88) -> str:
                        text = " ".join(str(sig or "").split())
                        if len(text) <= max_len:
                            return text
                        return text[: max_len - 1].rstrip() + "…"

                    q_choices = [
                        questionary.Choice(
                            title=f"{name}  ({_plain_sig(signatures.get(name, '(unknown)'))})",
                            value=name,
                            checked=name in current_enabled,
                        )
                        for name in names
                    ]
                    selected = questionary.checkbox(
                        f"Select enabled {scanner_type} scanners:",
                        choices=q_choices,
                    ).ask()
                    if selected is None:
                        continue

                    selected_set = set(selected)
                    new_cfg: dict[str, Any] = {}
                    cancelled = False

                    scanner_presets: Dict[str, List[Tuple[str, str, Dict[str, Any]]]] = {
                        "PromptInjection": [
                            ("Recommended", "Balanced detection with scanner defaults.", {}),
                            ("Strict", "Catch more attacks (higher sensitivity).", {"threshold": 0.85}),
                            ("Conservative", "Fewer false positives.", {"threshold": 0.95}),
                        ],
                        "Secrets": [
                            ("Recommended", "Redact all detected secrets.", {}),
                            ("Mask only", "Mask secret substrings while preserving shape.", {"redact_mode": "mask"}),
                        ],
                        "TokenLimit": [
                            ("Recommended", "Limit to 8192 tokens per message.", {"limit": 8192}),
                            ("Tight", "Limit to 4096 tokens.", {"limit": 4096}),
                            ("Large", "Limit to 16384 tokens.", {"limit": 16384}),
                        ],
                        "Toxicity": [
                            ("Recommended", "Balanced toxicity filtering.", {}),
                            ("Strict", "Stronger filtering.", {"threshold": 0.4}),
                            ("Conservative", "Filter only high toxicity.", {"threshold": 0.8}),
                        ],
                        "Sensitive": [
                            ("Recommended", "Detect sensitive entities using defaults.", {}),
                            ("Strict", "Flag more potential sensitive entities.", {"threshold": 0.35}),
                            ("Conservative", "Flag only stronger sensitive matches.", {"threshold": 0.7}),
                        ],
                        "Regex": [
                            ("Recommended", "No custom patterns yet.", {}),
                            (
                                "Example blocklist",
                                "Example patterns for token-like strings.",
                                {"patterns": ["(?i)api[_-]?key\\s*[:=]\\s*[A-Za-z0-9_-]{16,}"], "is_blocked": True},
                            ),
                        ],
                    }

                    def _kwargs_choice(
                        scanner_name: str, existing_kwargs: Dict[str, Any]
                    ) -> Optional[Dict[str, Any]]:
                        presets = scanner_presets.get(scanner_name, [])
                        choices: List[questionary.Choice] = []
                        if existing_kwargs:
                            choices.append(
                                questionary.Choice(
                                    title=f"Keep current ({json.dumps(existing_kwargs, separators=(',', ':'))})",
                                    value=("keep", existing_kwargs),
                                )
                            )
                        for label, desc, payload in presets:
                            preview = json.dumps(payload, separators=(",", ":"))
                            choices.append(
                                questionary.Choice(
                                    title=f"{label}: {desc}  {preview}",
                                    value=("preset", payload),
                                )
                            )
                        choices.append(
                            questionary.Choice(
                                title="Custom JSON (advanced)",
                                value=("custom", None),
                            )
                        )
                        choice = questionary.select(
                            f"{scanner_name}: choose kwargs preset",
                            choices=choices,
                        ).ask()
                        if choice is None:
                            return None
                        mode, payload = choice
                        if mode in {"keep", "preset"}:
                            return dict(payload)
                        raw = questionary.text(
                            f"{scanner_name} kwargs JSON object.\n"
                            "Accepted value types: string, number, boolean, array, object.\n"
                            'Example: {"threshold":0.9} or {"limit":8192}',
                            default=json.dumps(existing_kwargs, separators=(",", ":")),
                        ).ask()
                        if raw is None:
                            return None
                        text = raw.strip()
                        if not text:
                            return dict(existing_kwargs)
                        try:
                            parsed = json.loads(text)
                            if not isinstance(parsed, dict):
                                raise ValueError("must be a JSON object")
                            return parsed
                        except Exception as e:
                            console.print(
                                f"[yellow]⚠ Invalid JSON for {scanner_name} kwargs ({e}); keeping previous kwargs.[/yellow]"
                            )
                            return dict(existing_kwargs)

                    for name in names:
                        prev = scanner_cfg.get(name, {})
                        prev = prev if isinstance(prev, dict) else {}
                        kwargs_obj = prev.get("kwargs", {})
                        kwargs_obj = kwargs_obj if isinstance(kwargs_obj, dict) else {}

                        if name in selected_set:
                            selected_kwargs = _kwargs_choice(name, kwargs_obj)
                            if selected_kwargs is None:
                                cancelled = True
                                break
                            new_cfg[name] = {"enabled": True, "kwargs": selected_kwargs}
                        else:
                            new_cfg[name] = {"enabled": False, "kwargs": kwargs_obj}

                    if cancelled:
                        console.print("[yellow]Scanner update canceled; no changes were saved.[/yellow]")
                        continue

                    settings[scanner_key] = new_cfg
                    guard.save_guard_settings(settings)
                    console.print(f"[green]✓ Updated {scanner_type} scanner configuration.[/green]")
                    continue

                if sub_choice == "View Guard Status":
                    settings = guard.get_guard_settings()
                    status = guard.llm_guard_status()
                    table = Table(title="Guard / LLM Guard Status", border_style="cyan")
                    table.add_column("Key", style="bold")
                    table.add_column("Value")
                    table.add_row("settings_file", str(status.get("settings_file", "")))
                    table.add_row("llm_guard_available", str(status.get("available")))
                    table.add_row("llm_guard_enabled", str(status.get("enabled")))
                    table.add_row("scanners_ready", str(status.get("scanners_ready")))
                    table.add_row("input_loaded", ", ".join(status.get("input_loaded", [])) or "-")
                    table.add_row("output_loaded", ", ".join(status.get("output_loaded", [])) or "-")
                    init_errors = status.get("init_errors", [])
                    table.add_row("init_errors", "; ".join(init_errors) if init_errors else "-")
                    table.add_row(
                        "enabled_input_scanners",
                        ", ".join(
                            sorted(
                                k
                                for k, v in (settings.get("input_scanners", {}) or {}).items()
                                if isinstance(v, dict) and v.get("enabled")
                            )
                        )
                        or "-",
                    )
                    table.add_row(
                        "enabled_output_scanners",
                        ", ".join(
                            sorted(
                                k
                                for k, v in (settings.get("output_scanners", {}) or {}).items()
                                if isinstance(v, dict) and v.get("enabled")
                            )
                        )
                        or "-",
                    )
                    console.print(table)

        elif choice == "Configure Daily Reports":
            enabled_raw = (config_manager.get_key("ARMORER_DAILY_REPORT_ENABLED") or "true").strip().lower()
            enabled = enabled_raw not in {"0", "false", "off", "no"}
            current_time = (config_manager.get_key("ARMORER_DAILY_REPORT_TIME") or "09:00").strip()
            current_window = (config_manager.get_key("ARMORER_DAILY_REPORT_WINDOW_HOURS") or "24").strip()

            action = questionary.select(
                f"Daily reports are currently {'ON' if enabled else 'OFF'}",
                choices=[
                    "Toggle On/Off",
                    "Set Send Time (HH:MM)",
                    "Set Window Hours",
                    "Back",
                ],
            ).ask()
            if not action or action == "Back":
                continue

            if action == "Toggle On/Off":
                config_manager.set_key("ARMORER_DAILY_REPORT_ENABLED", "false" if enabled else "true")
                console.print(f"[green]✓ Daily reports {'enabled' if not enabled else 'disabled'}.[/green]")
                continue

            if action == "Set Send Time (HH:MM)":
                new_time = questionary.text(
                    "Enter daily report time (HH:MM, local timezone):",
                    default=current_time if current_time else "09:00",
                ).ask()
                if new_time and re.match(r"^[0-2][0-9]:[0-5][0-9]$", new_time.strip()):
                    config_manager.set_key("ARMORER_DAILY_REPORT_TIME", new_time.strip())
                    console.print(f"[green]✓ Daily report time set to {new_time.strip()}.[/green]")
                else:
                    console.print("[yellow]⚠ Invalid time format. Use HH:MM.[/yellow]")
                continue

            if action == "Set Window Hours":
                new_window = questionary.text(
                    "Enter window hours (1-168):",
                    default=current_window if current_window else "24",
                ).ask()
                try:
                    val = int(str(new_window).strip())
                    if val < 1 or val > 168:
                        raise ValueError("out of range")
                    config_manager.set_key("ARMORER_DAILY_REPORT_WINDOW_HOURS", str(val))
                    console.print(f"[green]✓ Daily report window set to {val} hours.[/green]")
                except Exception:
                    console.print("[yellow]⚠ Invalid number. Use an integer from 1 to 168.[/yellow]")
                continue

        elif choice == "View Current Config":
            table = Table(title="Current Configuration", border_style="cyan")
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

            # Langfuse status
            table.add_section()
            lf_enabled = (env.get("LANGFUSE_ENABLED", "false")).lower() == "true"
            table.add_row("LANGFUSE_ENABLED", "[green]true[/green]" if lf_enabled else "false")
            lf_pub = config_manager.find_vault_key("LANGFUSE_PUBLIC_KEY")
            table.add_row("LANGFUSE_PUBLIC_KEY", "********" if lf_pub else "[red]Not set[/red]")
            lf_sec = config_manager.find_vault_key("LANGFUSE_SECRET_KEY")
            table.add_row("LANGFUSE_SECRET_KEY", "********" if lf_sec else "[red]Not set[/red]")
            table.add_row("LANGFUSE_BASE_URL", env.get("LANGFUSE_BASE_URL", "https://cloud.langfuse.com"))

            table.add_section()
            dr_enabled = (env.get("ARMORER_DAILY_REPORT_ENABLED", "true")).lower() not in {"0", "false", "off", "no"}
            table.add_row("ARMORER_DAILY_REPORT_ENABLED", "[green]true[/green]" if dr_enabled else "false")
            table.add_row("ARMORER_DAILY_REPORT_TIME", env.get("ARMORER_DAILY_REPORT_TIME", "09:00"))
            table.add_row("ARMORER_DAILY_REPORT_WINDOW_HOURS", env.get("ARMORER_DAILY_REPORT_WINDOW_HOURS", "24"))
                
            console.print(table)

# --- Core Management ---
core_app = typer.Typer(help="Manage the Armorer Core Service")
app.add_typer(core_app, name="core")

# --- Messaging Gateways ---
gateway_app = typer.Typer(help="Run messaging gateways")
app.add_typer(gateway_app, name="gateway")
signal_app = typer.Typer(help="Signal gateway and provisioning commands")
gateway_app.add_typer(signal_app, name="signal")
otel_app = typer.Typer(help="OTEL collector bridge commands")
gateway_app.add_typer(otel_app, name="otel")

@gateway_app.command("telegram")
def gateway_telegram(
    poll_timeout: int = typer.Option(30, help="Telegram long-poll timeout in seconds."),
    response_timeout: int = typer.Option(300, help="Max wait time for Armorer Core response."),
):
    """
    Run Telegram long-polling gateway and route messages through Armorer Core.
    """
    load_dotenv(override=True)
    # Prevent duplicate long-pollers: this command itself is the gateway process.
    os.environ["ARMORER_DISABLE_GATEWAY_AUTOSTART"] = "1"
    _ensure_armorer_core()
    config_dir = _armorer_config_dir()
    config_dir.mkdir(parents=True, exist_ok=True)
    pid_file = config_dir / "gateway-telegram.pid"
    cm = ConfigManager()
    signing_key = cm.get_key("ARMORER_TASK_SIGNING_KEY")
    bot_token = cm.get_key("TELEGRAM_BOT_TOKEN") or os.getenv("TELEGRAM_BOT_TOKEN")
    if not bot_token:
        console.print(
            "[red]Missing Telegram bot token.[/red] Set `TELEGRAM_BOT_TOKEN` via `armorer setup` "
            "or export it in your environment."
        )
        raise typer.Exit(1)

    running_pids = _list_running_telegram_gateway_pids(exclude_pid=os.getpid())
    if running_pids:
        try:
            pid_file.write_text(str(running_pids[0]))
        except Exception:
            pass
        console.print(f"[yellow]Telegram gateway is already active (PID {running_pids[0]}).[/yellow]")
        raise typer.Exit(0)

    gateway = create_messaging_gateway("telegram", bot_token=bot_token)
    relay = InboxOutboxRelay(config_dir=config_dir, signing_key=signing_key)
    bridge = TelegramCoreBridge(gateway=gateway, relay=relay, response_timeout=response_timeout)
    pid_file.write_text(str(os.getpid()))

    console.print("[dim]Telegram gateway active. Press Ctrl+C to stop.[/dim]")
    try:
        bridge.run_forever(poll_timeout=poll_timeout)
    except KeyboardInterrupt:
        console.print("[dim]Telegram gateway stopped.[/dim]")
    finally:
        try:
            if pid_file.exists() and pid_file.read_text().strip() == str(os.getpid()):
                pid_file.unlink()
        except Exception:
            pass

@signal_app.command("setup")
def gateway_signal_setup(
    port: int = typer.Option(8085, help="Host port for signal-cli-rest-api."),
    image: str = typer.Option("bbernhard/signal-cli-rest-api:latest", help="Signal REST API image."),
):
    """Start local signal-cli-rest-api service in Docker with persistent state."""
    state_dir = _armorer_config_dir() / "signal"
    state_dir.mkdir(parents=True, exist_ok=True)
    container_name = "armorer-signal-api"

    subprocess.run(["docker", "rm", "-f", container_name], capture_output=True)
    cmd = [
        "docker", "run", "-d",
        "--name", container_name,
        "-p", f"{port}:8080",
        "-v", f"{state_dir}:/home/.local/share/signal-cli",
        "-e", "MODE=native",
        image,
    ]
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        console.print(f"[red]Failed to start Signal API: {result.stderr.strip()}[/red]")
        raise typer.Exit(1)

    cm = ConfigManager()
    cm.set_key("SIGNAL_ENDPOINT", f"http://127.0.0.1:{port}")
    console.print("[green]✓ Signal API service started.[/green]")
    console.print(f"[dim]Container: {container_name} | Endpoint: http://127.0.0.1:{port}[/dim]")


@signal_app.command("register")
def gateway_signal_register(
    number: str = typer.Option(..., help="Signal number in E.164 format, e.g. +15551234567."),
    use_voice: bool = typer.Option(False, "--voice", help="Use voice call instead of SMS."),
    captcha: Optional[str] = typer.Option(None, help="Optional captcha token if required by Signal."),
):
    """Request Signal verification code for a phone number."""
    cm = ConfigManager()
    endpoint = cm.get_key("SIGNAL_ENDPOINT") or "http://127.0.0.1:8085"
    gw = create_messaging_gateway("signal", endpoint=endpoint, account=number)
    try:
        gw.register(number=number, use_voice=use_voice, captcha=captcha)  # type: ignore[attr-defined]
        cm.set_key("SIGNAL_ACCOUNT", number)
        cm.set_key("ARMORER_GATEWAY_SIGNAL_ENABLED", "true")
        console.print("[green]✓ Verification request sent.[/green]")
        console.print("[dim]Now run: armorer gateway signal verify --code <CODE>[/dim]")
    except Exception as e:
        console.print(f"[red]Signal register failed: {e}[/red]")
        raise typer.Exit(1)


@signal_app.command("verify")
def gateway_signal_verify(
    code: str = typer.Option(..., help="Verification code received via SMS/voice."),
    number: Optional[str] = typer.Option(None, help="Signal number; defaults to configured SIGNAL_ACCOUNT."),
    pin: Optional[str] = typer.Option(None, help="Signal PIN if registration lock is enabled."),
):
    """Verify Signal registration with code and optional PIN."""
    cm = ConfigManager()
    account = number or cm.get_key("SIGNAL_ACCOUNT")
    if not account:
        console.print("[red]Missing Signal account number. Provide --number or run register first.[/red]")
        raise typer.Exit(1)
    endpoint = cm.get_key("SIGNAL_ENDPOINT") or "http://127.0.0.1:8085"
    gw = create_messaging_gateway("signal", endpoint=endpoint, account=account)
    try:
        gw.verify(number=account, code=code, pin=pin)  # type: ignore[attr-defined]
        cm.set_key("SIGNAL_ACCOUNT", account)
        cm.set_key("ARMORER_GATEWAY_SIGNAL_ENABLED", "true")
        console.print("[green]✓ Signal account verified.[/green]")
    except Exception as e:
        console.print(f"[red]Signal verify failed: {e}[/red]")
        raise typer.Exit(1)


@signal_app.command("run")
def gateway_signal_run(
    response_timeout: int = typer.Option(300, help="Max wait time for Armorer Core response."),
    receive_timeout: int = typer.Option(1, help="Signal receive poll timeout in seconds."),
    max_messages: int = typer.Option(10, help="Max messages per receive poll."),
):
    """Run Signal gateway poller and route messages through Armorer Core."""
    load_dotenv(override=True)
    _ensure_armorer_core()
    config_dir = _armorer_config_dir()
    cm = ConfigManager()
    signing_key = cm.get_key("ARMORER_TASK_SIGNING_KEY")
    endpoint = cm.get_key("SIGNAL_ENDPOINT") or "http://127.0.0.1:8085"
    account = cm.get_key("SIGNAL_ACCOUNT")
    if not account:
        console.print("[red]Missing SIGNAL_ACCOUNT. Run register/verify first.[/red]")
        raise typer.Exit(1)

    gateway = create_messaging_gateway("signal", endpoint=endpoint, account=account)
    relay = InboxOutboxRelay(config_dir=config_dir, signing_key=signing_key)
    bridge = SignalCoreBridge(gateway=gateway, relay=relay, response_timeout=response_timeout)

    console.print("[dim]Signal gateway active. Press Ctrl+C to stop.[/dim]")
    try:
        bridge.run_forever(receive_timeout=receive_timeout, max_messages=max_messages)
    except KeyboardInterrupt:
        console.print("[dim]Signal gateway stopped.[/dim]")


@otel_app.command("setup")
def gateway_otel_setup(
    port: int = typer.Option(4318, help="Host port for OTLP/HTTP ingestion."),
    image: str = typer.Option("otel/opentelemetry-collector-contrib:0.120.0", help="Collector image."),
):
    """Start local OTEL collector bridge and write events to ~/.armorer/otel_events."""
    if os.path.exists("/.dockerenv"):
        console.print("[yellow]OTEL bridge setup should be run from host, not inside container.[/yellow]")
        raise typer.Exit(1)

    cm = ConfigManager()
    cm.set_key("ARMORER_OTEL_COLLECTOR_ENABLED", "true")
    cm.set_key("ARMORER_OTEL_COLLECTOR_PORT", str(port))
    cm.set_key("ARMORER_OTEL_COLLECTOR_IMAGE", image)

    config_dir = _armorer_config_dir()
    cfg_path = _write_otel_collector_config(config_dir)
    events_dir = config_dir / "otel_events"
    name = "armorer-otel-collector"

    subprocess.run(["docker", "rm", "-f", name], capture_output=True)
    run_cmd = [
        "docker", "run", "-d",
        "--name", name,
        "--restart", "unless-stopped",
        "--user", "0:0",
        "-p", f"127.0.0.1:{port}:4318",
        "-v", f"{cfg_path}:/etc/otelcol-contrib/config.yaml:ro",
        "-v", f"{events_dir}:/var/lib/armorer-otel",
        image,
        "--config=/etc/otelcol-contrib/config.yaml",
    ]
    result = subprocess.run(run_cmd, capture_output=True, text=True)
    if result.returncode != 0:
        console.print(f"[red]Failed to start OTEL bridge: {(result.stderr or result.stdout).strip()}[/red]")
        raise typer.Exit(1)

    endpoint = f"http://127.0.0.1:{port}"
    cm.set_key("ARMORER_OTEL_ENDPOINT", endpoint)
    console.print("[green]✓ OTEL collector bridge started.[/green]")
    console.print(f"[dim]Endpoint: {endpoint} | Events: {events_dir}[/dim]")


@otel_app.command("status")
def gateway_otel_status():
    """Show OTEL collector bridge status."""
    name = "armorer-otel-collector"
    result = subprocess.run(
        ["docker", "ps", "-a", "--filter", f"name={name}", "--format", "{{.Names}}\t{{.Status}}"],
        capture_output=True,
        text=True,
    )
    lines = [ln for ln in (result.stdout or "").splitlines() if ln.strip()]
    if not lines:
        console.print("[yellow]OTEL bridge not installed/running.[/yellow]")
        return
    for ln in lines:
        console.print(ln)
    events_dir = _armorer_config_dir() / "otel_events"
    if events_dir.exists():
        files = sorted(events_dir.glob("*.jsonl"))
        console.print(f"[dim]Event files: {len(files)} in {events_dir}[/dim]")


@otel_app.command("logs")
def gateway_otel_logs(
    tail: int = typer.Option(100, help="Number of log lines."),
):
    """Tail OTEL collector bridge logs."""
    subprocess.run(["docker", "logs", "--tail", str(max(1, tail)), "-f", "armorer-otel-collector"])

@core_app.command("status")
def core_status():
    result = subprocess.run(["docker", "ps", "-a", "--filter", "name=armorer-core", "--format", "{{.Status}}"], capture_output=True, text=True)
    status = result.stdout.strip()
    console.print(Rule("Armorer Core Status", style="cyan"))
    if not status: console.print("[yellow]Core is not installed.[/yellow]")
    else: console.print(f"{'[green]● Active[/green]' if 'Up' in status else '[red]○ Inactive[/red]'} ({status})")

@core_app.command("logs")
def core_logs():
    subprocess.run(["docker", "logs", "--tail", "50", "-f", "armorer-core"])

@core_app.command("restart")
def core_restart():
    subprocess.run(["docker", "rm", "-f", "armorer-core"], capture_output=True)
    _ensure_armorer_core()

if __name__ == "__main__":
    app()
