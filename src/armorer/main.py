import typer
import os
import subprocess
import yaml
import json
import shutil
import questionary
from pathlib import Path
from typing import List, Optional
from rich.console import Console
from rich.rule import Rule
from rich.panel import Panel
from rich.table import Table
from dotenv import load_dotenv

from armorer.interview import assess_risk
from armorer.profiles import RiskProfile, FilesystemPolicy, NetworkPolicy
from armorer.registry import AppRegistry, AppMetadata
from armorer.config import ConfigManager
from armorer.agent import BaseAgent

app = typer.Typer(help="🛡️ Armorer: Secure AI Agent Orchestrator", no_args_is_help=True)
console = Console()

@app.command()
def configure():
    """
    Configure AI model providers and secure vault credentials.
    """
    console.print(Rule("Configure Armorer", style="cyan"))
    console.print()

    provider = questionary.select(
        "Select your primary AI Provider:",
        choices=[
            "Anthropic",
            "OpenAI",
            "Google Gemini",
            "AWS Bedrock",
            "Ollama (Local)"
        ]
    ).ask()

    if not provider:
        raise typer.Exit()

    config_manager = ConfigManager()
    
    if provider == "OpenAI":
        key = questionary.password("Enter OpenAI API Key:").ask()
        if key:
            config_manager.set_key("OPENAI_API_KEY", key)
            config_manager.set_key("MODEL_PROVIDER", "openai")
        
        model = questionary.text("Enter OpenAI Model:", default="gpt-4o").ask()
        if model:
            config_manager.set_key("LLM_MODEL", model)

    elif provider == "Anthropic":
        key = questionary.password("Enter Anthropic API Key:").ask()
        if key:
            config_manager.set_key("ANTHROPIC_API_KEY", key)
            config_manager.set_key("MODEL_PROVIDER", "anthropic")
        
        model = questionary.text("Enter Anthropic Model:", default="claude-3-5-sonnet-20240620").ask()
        if model:
            config_manager.set_key("LLM_MODEL", model)

    elif provider == "AWS Bedrock":
        config_manager.set_key("MODEL_PROVIDER", "bedrock")
        model = questionary.text("Enter Bedrock Model ID:", default="anthropic.claude-3-sonnet-20240229-v1:0").ask()
        if model:
            config_manager.set_key("LLM_MODEL", model)
        
    elif provider == "Google Gemini":
        key = questionary.password("Enter Gemini API Key:").ask()
        if key:
            config_manager.set_key("GEMINI_API_KEY", key)
            config_manager.set_key("MODEL_PROVIDER", "gemini")
        
        model = questionary.text("Enter Gemini Model:", default="gemini-1.5-pro").ask()
        if model:
            config_manager.set_key("LLM_MODEL", model)

    if provider:
        console.print(Panel(f"[bold green]Configuration Complete[/bold green]\nArmorer is now ready to secure your agents.", border_style="green", expand=False))

@app.command(name="list")
def list_apps():
    """
    List currently installed agents and their running status.
    """
    registry = AppRegistry()
    apps = registry.list_apps()
    
    console.print(Rule("Secured Applications", style="cyan"))
    console.print()

    if not apps:
        console.print("[dim]No applications installed yet.[/dim]")
        return

    table = Table(box=None, header_style="bold cyan")
    table.add_column("Status", width=12)
    table.add_column("Agent", style="bold")
    table.add_column("Capabilities", style="dim")
    table.add_column("Path", style="dim")

    with console.status("[bold cyan]Gathering agent statuses..."):
        for app in apps:
            status = "[dim]○ Stopped[/dim]"
            try:
                result = subprocess.run(
                    ["docker", "compose", "ps", "--format", "json"],
                    cwd=app.install_path,
                    capture_output=True,
                    text=True,
                    check=False
                )
                if result.stdout.strip():
                    ps_data = []
                    for line in result.stdout.splitlines():
                        try: ps_data.append(json.loads(line))
                        except: pass
                    
                    if any(c.get("State") == "running" for c in ps_data):
                        status = "[green]● Running[/green]"
            except:
                pass
                
            caps = ", ".join(app.capabilities) if app.capabilities else "standard"
            table.add_row(status, app.name, caps, app.install_path)

    console.print(table)

@app.command(context_settings={"allow_extra_args": True, "ignore_unknown_options": True})
def run(
    ctx: typer.Context,
    agent: str = typer.Argument(..., help="The name of the agent to run (e.g., openclaw)"),
    change: bool = typer.Option(False, "--change", "-c", help="Change the saved run preference")
):
    """
    Run an installed agentic application with guided assistance.
    """
    load_dotenv(override=True)
    config_manager = ConfigManager()
    
    provider = os.getenv("MODEL_PROVIDER") or config_manager.get_key("MODEL_PROVIDER")
    if provider:
        os.environ["MODEL_PROVIDER"] = provider
        key_map = {"openai": "OPENAI_API_KEY", "anthropic": "ANTHROPIC_API_KEY", "gemini": "GEMINI_API_KEY"}
        key_name = key_map.get(provider)
        if key_name:
            val = config_manager.get_key(key_name)
            if val: os.environ[key_name] = val

    extra_args = ctx.args
    registry = AppRegistry()
    app = registry.get_app(agent)
    
    if not app:
        console.print(f"[bold red]Error:[/bold red] Agent '{agent}' not found.")
        raise typer.Exit(code=1)

    install_dir = Path(app.install_path)
    compose_path = install_dir / "docker-compose.yml"
    mode = None if change else app.run_preference
    target_service = None

    if not mode:
        console.print(Rule(f"Launch {agent}", style="cyan"))
        console.print()
        
        mode_choice = questionary.select(
            "Select run mode:",
            choices=["Headless Service (Background)", "Interactive Shell (CLI)", "Stop Service"]
        ).ask()

        if not mode_choice: raise typer.Exit()

        if "Headless" in mode_choice:
            mode = "background"
        elif "Interactive" in mode_choice:
            mode = "interactive"
            try:
                with open(compose_path) as f:
                    services = list(yaml.safe_load(f).get("services", {}).keys())
                target_service = services[0]
                if len(services) > 1:
                    target_service = questionary.select("Select service:", choices=services, default=next((s for s in services if 'cli' in s), services[0])).ask()
            except:
                target_service = agent
        else:
            with console.status("[bold red]Stopping service..."):
                subprocess.run(["docker", "compose", "down"], cwd=install_dir, capture_output=True)
            return

        if questionary.confirm("Remember preference?").ask():
            app.run_preference = f"{mode}:{target_service}" if target_service else mode
            registry.add_app(app)

    if ":" in mode:
        mode, target_service = mode.split(":", 1)

    try:
        if mode == "background":
            with console.status(f"[bold cyan]Deploying {agent}..."):
                subprocess.run(["docker", "compose", "up", "-d"], cwd=install_dir, check=True)
            console.print(Panel(f"Agent [bold]{agent}[/bold] is active.\n[dim]cd {install_dir} && docker compose logs -f[/dim]", border_style="green", expand=False))
            
        elif mode == "interactive":
            with console.status("[dim]Checking environment..."):
                subprocess.run(["docker", "compose", "up", "-d"], cwd=install_dir, check=True)
            
            if not extra_args:
                options = app.run_options_cache
                if not options:
                    with console.status("[bold cyan]Agent is analyzing capabilities..."):
                        try:
                            # Fetch help text
                            help_result = subprocess.run(
                                ["docker", "compose", "run", "--rm", target_service, "--help"],
                                cwd=install_dir,
                                capture_output=True,
                                text=True
                            )
                            help_text = help_result.stdout or help_result.stderr
                            
                            # Agent Guidance (Text Analysis Only)
                            from armorer.agent import BaseAgent
                            agent_instance = BaseAgent()
                            
                            analysis_prompt = f"""
                            Here is the help output for the CLI application '{agent}':
                            
                            {help_text}
                            
                            Your goal is to identify the best commands to run this application.
                            
                            Instructions:
                            1. Identify the **PRIMARY** command to run the main application logic (e.g., 'tui', 'console', 'start', 'run', 'monitor'). Label this as "Run Application" or similar.
                            2. Identify setup/initialization commands (e.g., 'onboard', 'setup', 'init', 'configure').
                            3. Identify other useful utilities.
                            4. IMPORTANT: The 'command' should NOT include the application name '{agent}' itself. 
                               Example: If the command is 'openclaw tui', just return 'tui'.
                            5. Always include "Shell" (cmd: 'sh') as the last option.
                            
                            Return a JSON list of objects.
                            Example: [
                                {{"name": "Run Application (TUI)", "command": "tui"}}, 
                                {{"name": "Run Setup Wizard", "command": "onboard"}}, 
                                {{"name": "Open Shell", "command": "sh"}}
                            ]
                            Only return JSON.
                            """
                            
                            response = agent_instance.run(
                                system_prompt="You are a CLI expert.",
                                user_input=analysis_prompt,
                                tools=[] # Disable tools to force text response
                            )
                            
                            import json
                            clean_json = response.replace("```json", "").replace("```", "").strip()
                            options = json.loads(clean_json)
                            
                            # Clean up redundant app names if the LLM still includes them
                            for opt in options:
                                if opt['command'].startswith(f"{agent} "):
                                    opt['command'] = opt['command'][len(agent)+1:].strip()
                            
                            # Cache options
                            app.run_options_cache = options
                            registry.add_app(app)
                            
                        except Exception as e:
                            console.print(f"[yellow]Agent guidance failed ({e}). Falling back to standard shell.[/yellow]")
                
                if options:
                    # Python UI
                    choices = [f"{opt['name']} [dim]({opt['command']})[/dim]" for opt in options]
                    
                    selected = questionary.select(
                        "How would you like to get started?",
                        choices=choices
                    ).ask()
                    
                    if selected:
                        # Extract command back from selection
                        idx = choices.index(selected)
                        cmd_str = options[idx]['command']
                        # Split command into list for subprocess
                        cmd_args = cmd_str.split()
                        
                        console.print(f"[bold green]>> Executing: {cmd_str}...[/bold green]")
                        
                        base_cmd = ["docker", "compose", "run", "--rm", "--service-ports"]
                        
                        # Handle shell override
                        if cmd_str in ["sh", "bash"]:
                            base_cmd.extend(["--entrypoint", cmd_str, target_service])
                            cmd_args = []
                        else:
                            base_cmd.append(target_service)

                        subprocess.run(
                            base_cmd + cmd_args,
                            cwd=install_dir
                        )
                        return

            console.print(f"[bold green]>> Entering {target_service} CLI...[/bold green]")
            
            cmd = ["docker", "compose", "run", "--rm", "--service-ports"]
            if extra_args and extra_args[0] in ["sh", "bash"]:
                cmd.extend(["--entrypoint", extra_args[0], target_service])
                if len(extra_args) > 1:
                    cmd.extend(extra_args[1:])
            else:
                cmd.append(target_service)
                if extra_args:
                    cmd.extend(extra_args)
            
            subprocess.run(
                cmd, 
                cwd=install_dir
            )
            
    except subprocess.CalledProcessError as e:
        error_msg = e.stderr or e.stdout or str(e)
        console.print(Panel(f"[bold red]Execution Error[/bold red]\n{error_msg}", border_style="red"))
        if questionary.confirm("Attempt agentic recovery?").ask():
            with console.status("[bold yellow]Agent is repairing configuration..."):
                try:
                    from armorer.agent import BaseAgent
                    agent_instance = BaseAgent()
                    fix_prompt = f"Fix error for '{agent}' in {install_dir}. Error: {error_msg}. Use file_write/shell tools. Do not restart. Briefly explain."
                    response = agent_instance.run(system_prompt="Expert DevOps.", user_input=fix_prompt)
                    console.print(Panel(response, title="Agent Report", border_style="green"))
                    if questionary.confirm("Retry?").ask():
                        run(ctx, agent)
                except Exception as fix_err:
                    console.print(f"[red]Repair failed: {fix_err}[/red]")
    except KeyboardInterrupt:
        console.print("\n[dim]Session ended.[/dim]")

@app.command()
def install(
    ctx: typer.Context,
    agent: str = typer.Argument(..., help="GitHub URL or agent name"),
    yes: bool = typer.Option(False, "--yes", "-y", help="Skip safety interview")
):
    """
    Audit and install a new AI agent securely.
    """
    # Load environment
    from dotenv import load_dotenv, find_dotenv
    from armorer.scanner import VulnerabilityScanner
    from armorer.installers.dynamic import DynamicInstaller
    
    load_dotenv(override=True)
    console.print(Rule(f"Secure Install: {agent}", style="cyan"))
    console.print()

    # Fail fast if no provider configured
    config_manager = ConfigManager()
    if not os.getenv("MODEL_PROVIDER") and not config_manager.get_key("MODEL_PROVIDER"):
        configure()

    # 0. Vulnerability Scan
    with console.status("[bold cyan]Scanning for vulnerabilities..."):
        scanner = VulnerabilityScanner()
        scan_result = scanner.scan()

    # 1. Interview
    if yes:
        profile = RiskProfile(
             name="DEFAULT_DYNAMIC",
             description="Default profile for dynamic installation (Network: OPEN, FS: SCOPED)",
             network_policy=NetworkPolicy.OPEN,
             filesystem_policy=FilesystemPolicy.SCOPED,
             human_in_loop=False
        )
    else:
        profile = assess_risk(agent, scan_result)
    
    console.print(f"Security Profile: [bold cyan]{profile.name}[/bold cyan] [dim]({profile.description})[/dim]\n")

    # 2. Scoping (if needed)
    mount_paths = []
    if profile.filesystem_policy == FilesystemPolicy.SCOPED or profile.filesystem_policy == FilesystemPolicy.ISOLATED:
        if not yes:
            import questionary
            while True:
                path = questionary.path("Which directory should the agent access?").ask()
                if path:
                    mount_paths.append(path)
                    if not questionary.confirm("Add another directory?").ask():
                        break
                else:
                    break
        else:
             mount_paths.append(os.getcwd())
    
    # 3. Installation Handoff
    installer = DynamicInstaller(
        app_name=agent, 
        profile=profile, 
        mount_paths=mount_paths,
        options={"confirm": not yes, "run_after_install": False}
    )

    installer.install()
    
    # Use real app name from installer (derived from URL)
    app_name = installer.app_name

    # 4. Prompt to Run (ALWAYS ask unless yes is used AND it's a script? No, user wants to be asked)
    # If stdin is not a tty, we skip.
    if not os.isatty(0):
        console.print(Panel(f"Agent [bold]{app_name}[/bold] installed successfully.", border_style="green", expand=False))
        return

    import questionary
    choice = questionary.select(
        f"Installation of {app_name} is complete. What's next?",
        choices=[
            "🚀 Launch Application",
            "⚙️  Inject Skills (MCP)",
            "👋 Exit (run later)"
        ]
    ).ask()

    if choice and "Launch" in choice:
        run(ctx, app_name)
    elif choice and "Inject" in choice:
        skill = questionary.text("Enter skill name to inject:").ask()
        if skill:
            inject(app_name, skill)
    else:
        console.print(f"[dim]You can run this agent any time with: [bold]armorer run {app_name}[/bold][/dim]")


@app.command()
def stop(agent: str = typer.Argument(..., help="Agent name")):
    """
    Stop a running agent without removing data.
    """
    registry = AppRegistry()
    app = registry.get_app(agent)
    if not app:
        console.print(f"[red]Agent '{agent}' not found.[/red]")
        raise typer.Exit(1)

    with console.status(f"[bold yellow]Stopping {agent}..."):
        subprocess.run(["docker", "compose", "stop"], cwd=app.install_path, capture_output=True)
    console.print(Panel(f"Agent [bold]{agent}[/bold] stopped.", border_style="yellow", expand=False))

@app.command()
def uninstall(agent: str = typer.Argument(..., help="Agent name")):
    """
    Permanently remove an agent and its data.
    """
    registry = AppRegistry()
    app = registry.get_app(agent)
    if not app:
        console.print(f"[red]Agent '{agent}' not found.[/red]")
        raise typer.Exit(1)

    console.print(Rule(f"Uninstall {agent}", style="red"))
    if not questionary.confirm(f"Permanently delete {agent} data?", default=False).ask():
        return

    with console.status(f"[bold red]Removing {agent}..."):
        install_dir = Path(app.install_path)
        if install_dir.exists() and (install_dir / "docker-compose.yml").exists():
            subprocess.run(["docker", "compose", "down", "-v"], cwd=install_dir, capture_output=True)
        if install_dir.exists():
            shutil.rmtree(install_dir, ignore_errors=True)
        registry.remove_app(agent)
    
    console.print(Panel(f"Agent [bold]{agent}[/bold] has been uninstalled.", border_style="green", expand=False))

# --- Skills Management ---
skills_app = typer.Typer(help="Manage the Skill Armory (MCP Servers)")
app.add_typer(skills_app, name="skills")

@skills_app.command("list")
def list_skills():
    """List available skills in the Armory."""
    from armorer.skills import SkillManager
    manager = SkillManager()
    skills = manager.list_skills()
    
    console.print(Rule("Skill Armory", style="cyan"))
    console.print()

    if not skills:
        console.print("[dim]No skills found in the Armory.[/dim]")
        return

    table = Table(box=None, header_style="bold cyan")
    table.add_column("Name", style="bold")
    table.add_column("Description", style="white")
    table.add_column("Command", style="dim")

    for skill in skills:
        cmd = skill.config.get("command", "")
        args = " ".join(skill.config.get("args", []))
        table.add_row(skill.name, skill.description, f"{cmd} {args}")

    console.print(table)

@skills_app.command("add")
def add_skill():
    """Interactively add a new skill."""
    import questionary
    from armorer.skills import SkillManager, Skill
    
    console.print(Rule("Add Skill", style="cyan"))
    name = questionary.text("Skill Name:").ask()
    desc = questionary.text("Description:").ask()
    cmd = questionary.text("Command:", default="npx").ask()
    args_str = questionary.text("Arguments:").ask()
    args = args_str.split() if args_str else []
    
    manager = SkillManager()
    manager.add_skill(Skill(name=name, description=desc, config={"command": cmd, "args": args}))
    console.print(f"[green]Skill '{name}' registered.[/green]")

@app.command()
def inject(
    agent: str = typer.Argument(..., help="Target agent name"),
    skill: str = typer.Argument(..., help="Skill name from Armory")
):
    """
    Inject a skill into an installed agent configuration.
    """
    from armorer.registry import AppRegistry
    from armorer.skills import SkillManager
    from armorer.agent import BaseAgent
    from pathlib import Path
    import json
    import subprocess

    registry = AppRegistry()
    app = registry.get_app(agent)
    skill_obj = SkillManager().get_skill(skill)
    if not app or not skill_obj:
        console.print("[red]Missing agent or skill.[/red]"); raise typer.Exit(1)

    config_path = Path(app.install_path) / app.config_files.get("main", "")
    if not config_path.exists():
        console.print(f"[red]Config file not found: {config_path}[/red]"); raise typer.Exit(1)

    with console.status(f"[bold cyan]Injecting '{skill}' into {agent}..."):
        content = config_path.read_text()
        skill_json = json.dumps(skill_obj.config, indent=2)
        
        agent_instance = BaseAgent()
        prompt = f"Merge this MCP config into the JSON below. Key: '{skill}'.\nConfig: {skill_json}\nJSON: {content}\nReturn ONLY updated JSON."
        new_content = agent_instance.run(system_prompt="Config Expert.", user_input=prompt, tools=[])
        
        if "```" in new_content:
            new_content = "\n".join(new_content.splitlines()[1:-1])

        with open(config_path, "w") as f:
            f.write(new_content)
        
        if skill not in app.injected_skills:
            app.injected_skills.append(skill)
            registry.add_app(app)

    console.print(f"[green]Successfully enhanced {agent} with {skill}.[/green]")
    if questionary.confirm("Restart to apply?").ask():
        subprocess.run(["docker", "compose", "restart"], cwd=app.install_path)


if __name__ == "__main__":
    app()
