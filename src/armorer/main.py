import typer
import os
import subprocess
import yaml
import json
import shutil
import questionary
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
from dotenv import load_dotenv

from armorer.interview import assess_risk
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
    with console.status("[bold cyan]Initializing Armorer Core Service..."):
        project_root = Path.cwd()
        host_root = os.getenv("HOST_PROJECT_ROOT", str(project_root))
        
        # Resolve config path on HOST (for volume mounting)
        # If passed from self-dockerize, use that. Otherwise use local home.
        host_config = os.getenv("HOST_ARMORER_CONFIG", str(Path.home() / ".armorer"))
        host_installed = str(Path(host_root) / "installed")
        
        # Ensure image is up to date
        subprocess.run(["docker", "build", "-t", "armorer-cli", "."], cwd=project_root, capture_output=True)
        
        cmd = [
            "docker", "run", "-d", "--name", core_name,
            "-v", f"{host_installed}:/app/installed:rw",
            "-v", f"{host_config}:/root/.armorer:rw",
            "-e", f"MODEL_PROVIDER={os.getenv('MODEL_PROVIDER', 'openai')}",
            "-e", f"OPENAI_API_KEY={os.getenv('OPENAI_API_KEY', '')}",
            "-e", f"ANTHROPIC_API_KEY={os.getenv('ANTHROPIC_API_KEY', '')}",
            "-e", f"GEMINI_API_KEY={os.getenv('GEMINI_API_KEY', '')}",
            "-e", "PYTHONPATH=/app/src",
            "--entrypoint", "python", # Override the default entrypoint
            "armorer-cli", "src/armorer/core.py"
        ]
        subprocess.run(cmd, capture_output=True)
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
                    
                    console.print(f"\n[bold cyan]🛡️  Armorer Core:[/bold cyan]")
                    console.print(f"{message}\n")
                    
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

@app.command(context_settings={"allow_extra_args": True, "ignore_unknown_options": True})
def run(ctx: typer.Context, agent: str, change: bool = False):
    load_dotenv(override=True); _ensure_armorer_core(); _check_notifications()
    config_manager = ConfigManager()
    registry = AppRegistry(); app_meta = registry.get_app(agent)
    if not app_meta: console.print(f"[red]Error: Agent '{agent}' not found.[/red]"); raise typer.Exit(1)
    install_dir = Path(app_meta.install_path); mode = None if change else app_meta.run_preference
    if not mode:
        mode_choice = questionary.select("Select run mode:", choices=["Headless (Background)", "Interactive (CLI)", "Stop"]).ask()
        if not mode_choice: raise typer.Exit()
        if "Headless" in mode_choice: mode = "background"
        elif "Interactive" in mode_choice: mode = "interactive"
        else: subprocess.run(["docker", "compose", "down"], cwd=install_dir); return
        if questionary.confirm("Remember preference?").ask(): app_meta.run_preference = mode; registry.add_app(app_meta)
    
    if mode == "background":
        subprocess.run(["docker", "compose", "up", "-d"], cwd=install_dir)
        console.print(Panel(f"Agent [bold]{agent}[/bold] active in background.", border_style="green"))
    else:
        subprocess.run(["docker", "compose", "run", "--rm", "--service-ports", agent] + ctx.args, cwd=install_dir)

@app.command()
def install(ctx: typer.Context, agent: str, yes: bool = False):
    load_dotenv(override=True); _check_notifications(); _print_logo()
    config_manager = ConfigManager()
    from armorer.scanner import VulnerabilityScanner
    from armorer.installers.dynamic import DynamicInstaller
    with console.status("Scanning..."): scanner = VulnerabilityScanner(); scan_result = scanner.scan()
    profile = assess_risk(agent, scan_result) if not yes else RiskProfile(name="DEFAULT", description="Default profile for automated installation", network_policy=NetworkPolicy.OPEN, filesystem_policy=FilesystemPolicy.SCOPED)
    installer = DynamicInstaller(app_name=agent, profile=profile, mount_paths=[os.getcwd()], options={"confirm": not yes, "run_after_install": False})
    installer.install(); app_name = installer.app_name
    choice = questionary.select(f"{app_name} installed. What's next?", choices=["🚀 Launch", "⚙️  Skills", "👋 Exit"]).ask()
    if choice and "Launch" in choice: run(ctx, app_name)

@app.command()
def stop(agent: str):
    registry = AppRegistry(); app = registry.get_app(agent)
    if app: subprocess.run(["docker", "compose", "stop"], cwd=app.install_path)

@app.command()
def uninstall(agent: str):
    registry = AppRegistry(); app = registry.get_app(agent)
    if app and questionary.confirm(f"Delete {agent}?").ask():
        subprocess.run(["docker", "compose", "down", "-v"], cwd=app.install_path)
        shutil.rmtree(app.install_path, ignore_errors=True)
        registry.remove_app(agent)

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
