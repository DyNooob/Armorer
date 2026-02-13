import typer
import os
import subprocess
import yaml
import json
import shutil
import questionary
from questionary import Separator
import datetime
import uuid
import time
from pathlib import Path
from typing import List, Optional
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

app = typer.Typer(help="🛡️ Armorer: Secure AI Agent Orchestrator", no_args_is_help=True)
console = Console()

def _check_self_dockerize():
    """If running on host and ARMORER_SANDBOX=1, automatically respawn inside Docker."""
    if os.path.exists('/.dockerenv') or not os.getenv("ARMORER_SANDBOX"):
        return

    import sys
    # Arguments to pass through
    args = sys.argv[1:]
    project_root = Path.cwd()
    armorer_config = Path.home() / ".armorer"
    armorer_config.mkdir(exist_ok=True)

    with console.status("[bold cyan]🛡️  Armorer is entering the sandbox..."):
        subprocess.run(["docker", "build", "-t", "armorer-cli", "."], cwd=project_root, capture_output=True, check=True)
        cmd = [
            "docker", "run", "-it", "--rm",
            "--name", f"armorer-session-{os.getpid()}",
            "-v", "/var/run/docker.sock:/var/run/docker.sock",
            "-v", f"{project_root}/installed:/app/installed",
            "-v", f"{armorer_config}:/root/.armorer",
            "-v", f"{project_root}/.env:/app/.env",
            "-e", f"HOST_PROJECT_ROOT={project_root}",
            "-e", f"HOST_ARMORER_CONFIG={armorer_config}", # Pass host path to sibling
            "-e", "BYPASS_TOOL_CONSENT=true",
            "armorer-cli"
        ] + args
        try:
            os.execvp("docker", ["docker"] + cmd[1:])
        except Exception as e:
            console.print(f"[bold red]Failed to start Dockerized Armorer: {e}[/bold red]")
            return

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

def _ensure_armorer_core():
    """Ensure the Armorer Core background service is running and healthy."""
    # If we are already in Docker, we don't manage the core (to avoid suicide)
    if os.path.exists('/.dockerenv'):
        return

    core_name = "armorer-core"
    
    # In DEV mode, we always recreate to ensure code changes are picked up
    is_dev = os.getenv("ARMORER_DEV") == "1"
    
    # 1. Check if running and healthy
    if not is_dev:
        result = subprocess.run(["docker", "ps", "--filter", f"name={core_name}", "--format", "{{.Status}}"], capture_output=True, text=True)
        if core_name in result.stdout and "Up" in result.stdout:
            return

    # 2. Recreate or Start
    subprocess.run(["docker", "rm", "-f", core_name], capture_output=True)

    # 3. Launch/Recreate NEW Core
    project_root = Path.cwd()
    host_root = os.getenv("HOST_PROJECT_ROOT", str(project_root))
    
    # Resolve config path on HOST (for volume mounting)
    # If passed from self-dockerize, use that. Otherwise use local home.
    host_config = os.getenv("HOST_ARMORER_CONFIG", str(Path.home() / ".armorer"))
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
            console.print("[bold red]❌ Docker build failed. Check output above.[/bold red]")
            raise SystemExit(1)
    else:
        # Image exists — rebuild quietly to pick up any code changes
        with console.status("[bold cyan]Updating Armorer image..."):
            build_result = subprocess.run(
                ["docker", "build", "-t", "armorer-cli", "."],
                cwd=project_root,
                capture_output=True,
            )
            if build_result.returncode != 0:
                console.print("[bold red]❌ Docker build failed:[/bold red]")
                console.print(build_result.stderr.decode() if build_result.stderr else "Unknown error")
                raise SystemExit(1)
    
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
            "-e", "BYPASS_TOOL_CONSENT=true",
        ]

        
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
            console.print(run_result.stderr.decode() if run_result.stderr else "Unknown error")
            raise SystemExit(1)
        console.print("[dim]🛡️  Armorer Core Service is active.[/dim]")


@app.command()
def chat():
    """
    Start an interactive session with the Armorer Core.
    """
    from armorer.tools.interaction import ask_selection, update_app_metadata, redact_secret
    from armorer.agent import shell, file_write
    from strands_tools import file_read, handoff_to_user, http_request
    
    load_dotenv(override=True)
    _ensure_armorer_core()
    _print_logo()
    _check_notifications()
    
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
    
    config_dir = Path.home() / ".armorer"
    inbox = config_dir / "inbox"
    outbox = config_dir / "outbox"
    inbox.mkdir(exist_ok=True)
    outbox.mkdir(exist_ok=True)

    while True:
        try:
            console.print(Rule(style="dim black"), width=ui_width)
            user_input = questionary.text("👤 You:").ask()
            if user_input is None or user_input.lower() in ["exit", "quit", "bye"]: break
            if not user_input.strip(): continue
                
            task_id = str(uuid.uuid4())
            task = {"id": task_id, "prompt": user_input, "source": "cli", "timestamp": time.time()}
            
            with open(inbox / f"{task_id}.json", "w") as f:
                json.dump(task, f)
            
            with console.status("[bold cyan]🛡️  Armorer is thinking...") as status:
                # Poll for result and status updates
                result_path = outbox / f"{task_id}.json"
                status_path = config_dir / "status" / f"{task_id}.json"
                
                max_wait = 300 # 5 minutes for long operations
                waited = 0
                last_status_msg = None
                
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
                        
                    time.sleep(0.5)
                    waited += 0.5
                
                if result_path.exists():
                    with open(result_path, "r") as f:
                        result = json.load(f)
                    
                    # Parse the structured response from the agent
                    raw_response = result.get("response", "{}")
                    try:
                        resp_data = json.loads(raw_response)
                        message = resp_data.get("message", "")
                        requires_confirmation = resp_data.get("requires_confirmation", False)
                    except:
                        message = raw_response
                        requires_confirmation = False

                    os.remove(result_path)
                    
                    console.print()
                    console.print(Panel(
                        Markdown(message),
                        title="[bold cyan]🛡️  Armorer Core[/bold cyan]",
                        border_style="cyan",
                        padding=(1, 2)
                    ))
                    console.print()

                    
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
                            task = {"id": task_id, "prompt": "Yes", "source": "cli", "timestamp": time.time()}
                            with open(inbox / f"{task_id}.json", "w") as f: json.dump(task, f)
                            
                            # RE-ENTER WAIT LOOP (Simple recursion)
                            with console.status("[bold cyan]🛡️  Armorer is working...") as status:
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
                                    # Recursively parse again? Or just print. Just print for now.
                                    final_resp = res.get("response", "")
                                    # If it's JSON string, extract message
                                    try: final_resp = json.loads(final_resp).get("message", final_resp)
                                    except: pass
                                    
                                    os.remove(result_path)
                                    console.print(f"\n[bold cyan]🛡️  Armorer Core:[/bold cyan]")
                                    console.print(f"{final_resp}\n")

                else:
                    console.print("[red]Error: Core Service timed out. Check 'armorer core logs'.[/red]")
            
        except KeyboardInterrupt: break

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
    """Agentic diagnosis and repair for failed agent runs. Returns True if fixed."""
    
    # 1. Capture logs and error state
    try:
        diag = subprocess.run(
            ["docker", "compose", "run", "--rm", "-T", service_name] + extra_args,
            cwd=install_dir, capture_output=True, text=True, timeout=30,
        )
        output = (diag.stdout or "") + (diag.stderr or "")
        
        # INTELLIGENT SUCCESS CHECK:
        # Many CLIs return exit code 1 when run without args but print help.
        # If we see "Usage:" or "Commands:", consider it a success.
        if "Usage:" in output or "Commands:" in output or "Options:" in output:
            return False # Not a failure, just help output. Don't repair.

        error_logs = output
    except Exception as e:
        error_logs = str(e)

    console.print(f"\n[yellow]⚠  {service_name} failed to start. Diagnosing...[/yellow]")

    # 2. Utilize DynamicInstaller's brain for repair
    from armorer.installers.dynamic import DynamicInstaller
    from armorer.profiles import RiskProfile, NetworkPolicy, FilesystemPolicy
    
    # Create a dummy installer instance to access the repair tools
    dummy_installer = DynamicInstaller(
        app_name=install_dir.name,
        profile=RiskProfile("REPAIR", "", NetworkPolicy.OPEN, FilesystemPolicy.SCOPED),
        mount_paths=[]
    )
    dummy_installer.install_dir = install_dir

    compose_path = install_dir / "docker-compose.yml"
    if not compose_path.exists(): compose_path = install_dir / "docker-compose.yaml"
    compose_content = compose_path.read_text() if compose_path.exists() else ""
    
    # Ask the Armorer to fix the specific error
    fix = dummy_installer._get_auto_fix(compose_content, error_logs, "", [])
    
    if fix and fix.get("fix_type") != "skip":
        console.print(Panel(
            f"[bold cyan]🔍 Armorer Diagnosis:[/bold cyan] {fix.get('diagnosis')}\n"
            f"[dim]I can attempt to fix this automatically.[/dim]",
            title="Auto-Repair Available", border_style="cyan"
        ))
        
        if questionary.confirm("Would you like me to apply the fix and retry?").ask():
            if dummy_installer._apply_fix(fix):
                console.print("[green]✓ Fix applied. Retrying original command...[/green]\n")
                return True
    
    console.print("[dim]No automatic fix could be determined or applied. Check the error output above.[/dim]")
    return False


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
        desc = f"  ({', '.join(parts)})" if parts else ""
        choice_labels.append(f"{svc_name}{desc}")

    choice = questionary.select(
        "Which service to run interactively?", choices=choice_labels
    ).ask()
    if not choice:
        raise typer.Exit()
    # Extract service name from choice label
    return choice.split("  (")[0].strip()


@app.command(context_settings={"allow_extra_args": True, "ignore_unknown_options": True})
def run(ctx: typer.Context, agent: str, change: bool = False, mode: Optional[str] = None):
    load_dotenv(override=True); _ensure_armorer_core(); _check_notifications()
    config_manager = ConfigManager()
    registry = AppRegistry()
    app_meta = registry.get_app(agent)
    if not app_meta:
        console.print(f"[red]Error: Agent '{agent}' not found.[/red]  Run [bold]armorer list[/bold] to see installed agents.")
        raise typer.Exit(1)

    install_dir = _resolve_install_path(app_meta.install_path)
    if not install_dir.exists():
        console.print(f"[red]Error: Install path no longer exists:[/red] {install_dir}")
        console.print("[dim]The agent may have been moved or deleted. You can uninstall and reinstall it.[/dim]")
        raise typer.Exit(1)

    # NEW: Check for Updates (if Git repo)
    if (install_dir / ".git").exists():
        update_available = False
        try:
            # Skip update check for freshly installed repos (within last 60s)
            compose_file_candidate = install_dir / "docker-compose.yml"
            if compose_file_candidate.exists():
                import os
                age = time.time() - os.path.getmtime(compose_file_candidate)
                if age < 60:
                    update_available = False
                else:
                    with console.status("[bold cyan]Checking for agent updates..."):
                        subprocess.run(["git", "fetch"], cwd=install_dir, capture_output=True, timeout=5)
                        status = subprocess.run(
                            ["git", "status", "-uno"], 
                            cwd=install_dir, capture_output=True, text=True
                        ).stdout
                        if "behind" in status.lower():
                            update_available = True
        except Exception:
            pass

        if update_available:
            console.print("\n[bold yellow]✨ New version available![/bold yellow]")
            if questionary.confirm(f"Would you like to update {agent} now?", default=True).ask():
                console.print(f"[cyan]Updating {agent}...[/cyan]")
                subprocess.run(["git", "pull"], cwd=install_dir)
                console.print("[green]✓ Updated successfully.[/green]\n")

    compose_file = install_dir / "docker-compose.yml"
    if not compose_file.exists() and not (install_dir / "docker-compose.yaml").exists():
        console.print(f"[red]Error: No docker-compose file found in:[/red] {install_dir}")
        raise typer.Exit(1)

    # Use provided mode if any, else use saved preference, else ask
    run_mode = mode or (None if change else app_meta.run_preference)
    
    if not run_mode:
        # Smart detection based on cached knowledge
        choices = []
        default_choice = None
        
        # 1. If we have verified run commands (e.g. "Setup Wizard", "Onboard"), offer them
        if app_meta.run_commands:
            choices.append(Separator("--- Cached Commands ---"))
            for cmd in app_meta.run_commands:
                choices.append(f"Run: {cmd.get('label')}")
            choices.append(Separator("--- Generic Modes ---"))
            
        # 2. Add standard modes
        choices.extend(["Interactive (CLI)", "Headless (Background)", "Stop"])
        
        # Determine default based on content type
        default_choice = "Headless (Background)"
        try:
            compose_path = install_dir / "docker-compose.yml"
            if not compose_path.exists(): compose_path = install_dir / "docker-compose.yaml"
            if compose_path.exists():
                content = compose_path.read_text().lower()
                if "cli" in content or "onboard" in content or "setup" in content:
                    default_choice = "Interactive (CLI)"
        except: pass
        
        if app_meta.run_commands and any("setup" in c.get('label', '').lower() for c in app_meta.run_commands):
             # If we have a specific setup command, maybe default to that or CLI
             default_choice = "Interactive (CLI)"

        console.print(f"\n[dim]Tip: You can also run custom commands directly: [bold]armorer run {agent} -- <command>[/bold][/dim]")

        mode_choice = questionary.select(
            f"Select action for {agent}:", 
            choices=choices,
            default=default_choice
        ).ask()
        
        if not mode_choice: raise typer.Exit()
        
        if mode_choice.startswith("Run: "):
            # Execute cached command directly
            cmd_label = mode_choice.replace("Run: ", "")
            cmd_data = next(c for c in app_meta.run_commands if c.get("label") == cmd_label)
            
            service_name = cmd_data.get("service")
            run_args = cmd_data.get("command", "").split()
            
            # Setup env for run
            run_env = os.environ.copy()
            if os.path.exists('/.dockerenv'):
                from dotenv import dotenv_values
                env_vars = dotenv_values(install_dir / ".env")
                for key, val in env_vars.items():
                    if val and (val.startswith("/") or val.startswith("./") or val.startswith("../")):
                        abs_p = (install_dir / val).resolve()
                        host_p = _resolve_install_path(str(abs_p), to_host=True)
                        run_env[key] = str(host_p)

            console.print(f"\n[cyan]▶ Armorer Running Shortcut: docker compose run --rm {service_name} {' '.join(run_args)}[/cyan]")
            import sys
            subprocess.run(
                ["docker", "compose", "run", "--rm", "--service-ports", service_name] + run_args,
                cwd=install_dir, env=run_env,
                stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr
            )
            return # Exit after running shortcut

        if "Headless" in mode_choice: run_mode = "background"
        elif "Interactive" in mode_choice: run_mode = "interactive"
        elif "Stop" in mode_choice: subprocess.run(["docker", "compose", "down"], cwd=install_dir); return
        
        if questionary.confirm("Remember preference?").ask():
            app_meta.run_preference = run_mode
            registry.add_app(app_meta)
    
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

            result = subprocess.run(["docker", "compose", "up", "-d"], cwd=install_dir, env=run_env)
            if result.returncode == 0:
                console.print(Panel(f"Agent [bold]{agent}[/bold] active in background.", border_style="green"))
                break
        else:
            # 1. Offer cached shortcuts if available
            if app_meta.run_commands:
                console.print(Panel(
                    "[bold cyan]🚀 Command Shortcuts[/bold cyan]\n"
                    "Armorer found these pre-defined commands for this agent.",
                    border_style="cyan", expand=False
                ))
                
                shortcut_choices = [c.get("label") for c in app_meta.run_commands] + [Separator(), "Run custom command / Pick service", "Back"]
                sc_choice = questionary.select("Select an action:", choices=shortcut_choices).ask()
                
                if not sc_choice or sc_choice == "Back": return
                
                if sc_choice != "Run custom command / Pick service":
                    cmd_data = next(c for c in app_meta.run_commands if c.get("label") == sc_choice)
                    service_name = cmd_data.get("service")
                    # Replace command if arguments provided, or use cached
                    run_args = ctx.args if ctx.args else cmd_data.get("command", "").split()
                    
                    # Execute the shortcut
                    console.print(f"\n[cyan]▶ Armorer Running Shortcut: docker compose run --rm {service_name} {' '.join(run_args)}[/cyan]")
                    import sys
                    subprocess.run(
                        ["docker", "compose", "run", "--rm", "--service-ports", service_name] + run_args,
                        cwd=install_dir, env=run_env,
                        stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr
                    )
                    return

            # 2. Standard interactive flow (if no shortcut selected)
            import yaml
            compose_path = install_dir / "docker-compose.yml"
            if not compose_path.exists():
                compose_path = install_dir / "docker-compose.yaml"
            with open(compose_path) as f:
                compose_data = yaml.safe_load(f)
            services_data = compose_data.get("services", {})
            services = list(services_data.keys())
            if not services:
                console.print("[red]Error: No services found in docker-compose file.[/red]")
                raise typer.Exit(1)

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

            # Path translation for interactive mode
            run_env = os.environ.copy()
            if os.path.exists('/.dockerenv'):
                from dotenv import dotenv_values
                env_vars = dotenv_values(install_dir / ".env")
                for key, val in env_vars.items():
                    if val and (val.startswith("/") or val.startswith("./") or val.startswith("../")):
                        abs_p = (install_dir / val).resolve()
                        host_p = _resolve_install_path(str(abs_p), to_host=True)
                        run_env[key] = str(host_p)

            import sys
            result = subprocess.run(
                ["docker", "compose", "run", "--rm", "--service-ports", service_name] + ctx.args,
                cwd=install_dir, env=run_env,
                stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr
            )
            if result.returncode == 0:
                break
            
            # Check for user interrupt (Ctrl+C) or SIGKILL
            if result.returncode in (130, 137):
                console.print("\n[yellow]○ Run interrupted by user.[/yellow]")
                raise typer.Exit(0)

        # If we reach here, the container exited with an error
        if not _handle_run_failure(service_name if 'service_name' in locals() else "app", install_dir, ctx.args):
            # No fix applied or user declined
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
    
    with console.status(f"[bold cyan]🛡️  Scanning {agent}..."):
        result = scanner.scan()
    
    scanner.render_report(result, agent)

@app.command()
def install(ctx: typer.Context, agent: str, yes: bool = False, skip_scan: bool = False):
    os.environ["BYPASS_TOOL_CONSENT"] = "true"
    load_dotenv(override=True)
    _check_notifications()
    _print_logo()

    from armorer.scanner import VulnerabilityScanner
    from armorer.installers.dynamic import DynamicInstaller

    # Security scan (Interactive or via Flag)
    scan_result = None
    should_scan = not skip_scan
    
    if not yes and not skip_scan:
        should_scan = questionary.confirm("Perform a security scan before installing?", default=True).ask()
    
    if should_scan:
        with console.status("[bold cyan]🛡️  Scanning for vulnerabilities..."):
            scanner = VulnerabilityScanner()
            scan_result = scanner.scan()
        
        if scan_result and scan_result.issues:
            scanner.render_report(scan_result, agent)
            if not yes:
                if not questionary.confirm("Vulnerabilities found. Do you still want to proceed?", default=False).ask():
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
        options={"confirm": not yes, "run_after_install": True},
    )
    installer.install()
    app_name = installer.app_name

    console.print()
    console.print(Panel(
        f"[bold green]✅ {app_name}[/bold green] installed successfully!",
        border_style="green",
    ))

    # Offer to launch the agent
    if yes:
        # --yes means auto-launch in the background
        console.print("[dim]Launching agent in background (--yes)...[/dim]")
        install_dir = _resolve_install_path(installer.install_dir)
        subprocess.run(["docker", "compose", "up", "-d"], cwd=install_dir)
        console.print(Panel(f"Agent [bold]{app_name}[/bold] is now running in the background.", border_style="green"))
    else:
        launch = questionary.confirm(
            f"Would you like to launch {app_name} now?", default=True
        ).ask()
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

    table = Table(title="🛡️  Installed Agents", border_style="cyan", show_lines=True)
    table.add_column("Agent", style="bold white", no_wrap=True)
    table.add_column("Status", no_wrap=True)
    table.add_column("Path", style="dim")
    table.add_column("Monitor Targets", style="dim")

    for app_meta in apps:
        # Determine container status by checking compose project containers
        agent_statuses = []
        for cname, cstatus in container_statuses.items():
            # docker compose names containers as <project>-<service>-<n>
            if cname.startswith(f"{app_meta.name}-") or cname == app_meta.name:
                agent_statuses.append(cstatus)

        install_path = _resolve_install_path(app_meta.install_path)
        if not agent_statuses:
            # Try docker compose ps for this specific project
            try:
                res = subprocess.run(
                    ["docker", "compose", "ps", "--format", "json"],
                    cwd=install_path,
                    capture_output=True, text=True, timeout=5,
                )
                if res.returncode == 0 and res.stdout.strip():
                    for line in res.stdout.strip().splitlines():
                        try:
                            info = json.loads(line)
                            state = info.get("State", info.get("status", ""))
                            agent_statuses.append(state)
                        except json.JSONDecodeError:
                            pass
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

        targets = ", ".join(app_meta.monitor_targets) if app_meta.monitor_targets else "—"

        table.add_row(
            app_meta.name,
            status_str,
            str(install_path),
            targets,
        )

    console.print()
    console.print(table)
    console.print()

@app.command()
def stop(agent: str):
    registry = AppRegistry()
    app = registry.get_app(agent)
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
        console.print(f"[red]Error: Agent '{agent}' not found.[/red]  Run [bold]armorer list[/bold] to see installed agents.")
        raise typer.Exit(1)

    if not force and not questionary.confirm(f"Delete {agent} and all its data?").ask():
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
                    elif project == agent or (agent == "AutoGPT" and project == "autogpt_platform"):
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
    registry.remove_app(agent)
    console.print(f"[green]✓ {agent} uninstalled successfully.[/green]")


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
                
            console.print(table)

# --- Core Management ---
core_app = typer.Typer(help="Manage the Armorer Core Service")
app.add_typer(core_app, name="core")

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
