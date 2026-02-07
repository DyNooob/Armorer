import typer
import os
from rich.console import Console
from armorer.interview import assess_risk
from armorer.profiles import RiskProfile, FilesystemPolicy, NetworkPolicy
from armorer.registry import AppRegistry, AppMetadata

app = typer.Typer(help="Armorer: Secure Agent Installer")
console = Console()

@app.command()
def configure():
    """
    Configure AI Model Provider and API Keys.
    """
    import questionary
    from armorer.config import ConfigManager

    console.print("[bold cyan]Armorer Configuration[/bold cyan]\n")

    provider = questionary.select(
        "Select your AI Provider:",
        choices=[
            "OpenAI",
            "Anthropic",
            "AWS Bedrock",
            "Google Gemini",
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
            console.print("[green]Saved OPENAI_API_KEY to .env[/green]")
            config_manager.set_key("MODEL_PROVIDER", "openai")
        
        model = questionary.text("Enter OpenAI Model:", default="gpt-4o").ask()
        if model:
            config_manager.set_key("LLM_MODEL", model)

    elif provider == "Anthropic":
        key = questionary.password("Enter Anthropic API Key:").ask()
        if key:
            config_manager.set_key("ANTHROPIC_API_KEY", key)
            console.print("[green]Saved ANTHROPIC_API_KEY to .env[/green]")
            config_manager.set_key("MODEL_PROVIDER", "anthropic")
        
        model = questionary.text("Enter Anthropic Model:", default="claude-3-5-sonnet-20240620").ask()
        if model:
            config_manager.set_key("LLM_MODEL", model)

    elif provider == "AWS Bedrock":
        console.print("[yellow]Ensure AWS credentials are configured in your environment (AWS_PROFILE or keys).[/yellow]")
        config_manager.set_key("MODEL_PROVIDER", "bedrock")
        model = questionary.text("Enter Bedrock Model ID:", default="anthropic.claude-3-sonnet-20240229-v1:0").ask()
        if model:
            config_manager.set_key("LLM_MODEL", model)
        
    elif provider == "Google Gemini":
        key = questionary.password("Enter Gemini API Key:").ask()
        if key:
            config_manager.set_key("GEMINI_API_KEY", key)
            console.print("[green]Saved GEMINI_API_KEY to .env[/green]")
            config_manager.set_key("MODEL_PROVIDER", "gemini")
        
        model = questionary.text("Enter Gemini Model:", default="gemini-1.5-pro").ask()
        if model:
            config_manager.set_key("LLM_MODEL", model)

    if provider:
        console.print(f"\n[bold green]Configuration Complete![/bold green] You can now run `armorer install <agent>`.")

@app.command(name="list")
def list_apps():
    """
    List installed applications.
    """
    registry = AppRegistry()
    apps = registry.list_apps()
    
    if not apps:
        console.print("[yellow]No applications installed.[/yellow]")
        return

    from rich.table import Table
    table = Table(title="Installed Applications")
    table.add_column("Name", style="cyan")
    table.add_column("Description", style="white")
    table.add_column("Install Path", style="dim")

    for app in apps:
        table.add_row(app.name, app.description, app.install_path)

    console.print(table)

@app.command(context_settings={"allow_extra_args": True, "ignore_unknown_options": True})
def run(
    ctx: typer.Context,
    agent: str = typer.Argument(..., help="The name of the agent to run (e.g., openclaw)")
):
    """
    Run an installed agentic application with interactive options.
    Pass additional arguments after the agent name to run specific commands (e.g., `armorer run openclaw onboard`).
    """
    from armorer.registry import AppRegistry
    from armorer.config import ConfigManager
    from dotenv import load_dotenv
    import subprocess
    import yaml
    import questionary
    import os
    from pathlib import Path
    
    # Load Environment & Secrets
    load_dotenv(override=True)
    config_manager = ConfigManager()
    
    # Ensure AI Provider keys are available for Agent Guidance
    provider = os.getenv("MODEL_PROVIDER") or config_manager.get_key("MODEL_PROVIDER")
    if provider:
        os.environ["MODEL_PROVIDER"] = provider
        # Map provider to expected key env var
        key_map = {
            "openai": "OPENAI_API_KEY",
            "anthropic": "ANTHROPIC_API_KEY",
            "gemini": "GEMINI_API_KEY",
            "bedrock": "AWS_PROFILE" # simplified
        }
        key_name = key_map.get(provider)
        if key_name:
            val = config_manager.get_key(key_name)
            if val:
                os.environ[key_name] = val

    # Get extra args
    extra_args = ctx.args

    registry = AppRegistry()
    app = registry.get_app(agent)
    
    if not app:
        console.print(f"[bold red]Error:[/bold red] Application '{agent}' not found in registry.")
        console.print("Try `armorer list` to see installed apps.")
        raise typer.Exit(code=1)

    install_dir = Path(app.install_path)
    compose_path = install_dir / "docker-compose.yml"
    
    if not compose_path.exists():
        console.print(f"[red]docker-compose.yml not found in {install_dir}[/red]")
        raise typer.Exit(code=1)

    # Load services from compose
    try:
        with open(compose_path) as f:
            compose_data = yaml.safe_load(f)
        services = list(compose_data.get("services", {}).keys())
    except Exception as e:
        console.print(f"[red]Failed to parse docker-compose.yml: {e}[/red]")
        raise typer.Exit(code=1)

    # Determine run mode
    mode = app.run_preference
    target_service = None

    if not mode:
        console.print(f"[bold cyan]🚀 Launching {agent}...[/bold cyan]")
        
        mode_choice = questionary.select(
            "How do you want to run this application?",
            choices=[
                "Background (Headless) - Standard for servers",
                "Interactive CLI - Drop into a shell/command",
                "Stop Application"
            ]
        ).ask()

        if not mode_choice: raise typer.Exit()

        if "Background" in mode_choice:
            mode = "background"
        elif "Interactive" in mode_choice:
            mode = "interactive"
            if len(services) > 1:
                # heuristic: prefer services ending in 'cli' or 'shell'
                default_svc = next((s for s in services if 'cli' in s), services[0])
                target_service = questionary.select(
                    "Which service to attach to?",
                    choices=services,
                    default=default_svc
                ).ask()
            else:
                target_service = services[0]
        else:
            subprocess.run(["docker", "compose", "down"], cwd=install_dir)
            return

        # Save preference?
        if questionary.confirm("Remember this preference for future runs?").ask():
            # Store nicely: "interactive:service_name" or "background"
            pref_string = f"{mode}:{target_service}" if target_service else mode
            app.run_preference = pref_string
            registry.add_app(app) # Updates existing
            console.print("[green]Preference saved.[/green]")

    # Parse stored preference if loaded from registry
    if ":" in mode:
        mode, target_service = mode.split(":", 1)

    # Execute
    try:
        if mode == "background":
            console.print("[dim]Starting in detached mode...[/dim]")
            subprocess.run(["docker", "compose", "up", "-d"], cwd=install_dir, check=True)
            console.print(f"[green]✅ {agent} is running in the background.[/green]")
            console.print(f"To stop: [bold]cd {install_dir} && docker compose down[/bold]")
            
        elif mode == "interactive":
            console.print(f"[dim]Ensuring dependencies are up...[/dim]")
            subprocess.run(["docker", "compose", "up", "-d"], cwd=install_dir, check=True)
            
            # If no args provided, use Agent to guide the user
            if not extra_args:
                options = app.run_options_cache
                
                if not options:
                    console.print(f"[bold cyan]🤖 Analyzing CLI capabilities...[/bold cyan]")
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
                        4. Always include "Shell" (cmd: 'sh') as the last option.
                        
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
                        
                        # Cache options
                        app.run_options_cache = options
                        registry.add_app(app)
                        
                    except Exception as e:
                        console.print(f"[yellow]Agent guidance failed ({e}). Falling back to standard shell.[/yellow]")
                
                if options:
                    # Python UI
                    choices = [f"{opt['name']} (Runs: {opt['command']})" for opt in options]
                    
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
                        
                        subprocess.run(
                            ["docker", "compose", "run", "--rm", "--service-ports", target_service] + cmd_args,
                            cwd=install_dir
                        )
                        return

            console.print(f"[bold green]>> Entering {target_service} CLI...[/bold green]")
            
            cmd = ["docker", "compose", "run", "--rm", "--service-ports", target_service]
            if extra_args:
                cmd.extend(extra_args)
            
            subprocess.run(
                cmd, 
                cwd=install_dir
            )
            
    except subprocess.CalledProcessError as e:
        console.print(f"[bold red]Error running {agent}:[/bold red]")
        error_msg = e.stderr or e.stdout or str(e)
        console.print(f"[red]{error_msg}[/red]")
        
        # Agentic Recovery
        if questionary.confirm("⚠️  The application failed to run. Do you want the Agent to attempt a fix?").ask():
            console.print("[bold cyan]🚑 Agent is investigating...[/bold cyan]")
            
            try:
                from armorer.agent import BaseAgent
                agent_instance = BaseAgent()
                
                fix_prompt = f"""
                The user tried to run the application '{agent}' but it failed.
                
                Command: {e.cmd}
                Error Output:
                {error_msg}
                
                Working Directory: {install_dir}
                
                Your Task:
                1. Diagnose the cause of the error.
                2. Use your tools (`file_read`, `file_write`, `shell`) to fix the configuration (e.g. docker-compose.yml, config files) or system state.
                3. Do NOT run the application again yourself. Just apply the fix and report back.
                4. Explain clearly what you changed.
                """
                
                response = agent_instance.run(
                    system_prompt="You are an expert DevOps engineer. You fix broken deployments.",
                    user_input=fix_prompt
                    # Tools are enabled by default in BaseAgent.run()
                )
                
                console.print(f"[bold green]✅ Fix Applied:[/bold green] {response}")
                
                if questionary.confirm("Try running the application again?").ask():
                    # Recursive retry? Or just re-run the subprocess?
                    # Simple re-run logic:
                    console.print("[bold cyan]🔄 Retrying...[/bold cyan]")
                    # Re-determine command based on mode
                    if mode == "background":
                        subprocess.run(["docker", "compose", "up", "-d"], cwd=install_dir, check=True)
                    elif mode == "interactive":
                        cmd = ["docker", "compose", "run", "--rm", "--service-ports", target_service]
                        if extra_args:
                            cmd.extend(extra_args)
                        subprocess.run(cmd, cwd=install_dir, check=True)
                    
                    console.print("[green]Success![/green]")

            except Exception as fix_error:
                console.print(f"[bold red]Agent failed to fix the issue:[/bold red] {fix_error}")

    except KeyboardInterrupt:
        console.print("\n[yellow]Interrupted.[/yellow]")


@app.command()
def install(
    agent: str = typer.Argument(..., help="The name of the agent or GitHub URL to install"),
    yes: bool = typer.Option(False, "--yes", "-y", help="Skip confirmation prompts")
):
    """
    Securely install an agentic application (via name or GitHub URL).
    """
    # Load environment
    # Load environment explicitly from CWD
    from dotenv import load_dotenv, find_dotenv
    
    # Try to find .env in CWD
    env_file = os.path.join(os.getcwd(), ".env")
    if os.path.exists(env_file):
        load_dotenv(env_file, override=True)
    else:
        # Fallback to standard search
        load_dotenv(override=True)

    # Fail fast if no provider configured
    if not os.getenv("MODEL_PROVIDER"):
        console.print(f"[yellow]Debug: CWD is {os.getcwd()}[/yellow]")
        console.print(f"[yellow]Debug: .env found: {os.path.exists(env_file)}[/yellow]")
        console.print("[yellow]Warning: No AI provider configured (MODEL_PROVIDER missing). Running 'armorer configure'...[/yellow]")
        configure()

    # 0. Vulnerability Scan
    from armorer.scanner import VulnerabilityScanner
    scanner = VulnerabilityScanner()
    scan_result = scanner.scan()

    # 1. Interview
    # If --yes is used, we might want to skip the interview or assume defaults, 
    # but for security, let's keep the risk assessment or use a default profile if feasible.
    # Currently `assess_risk` is interactive. For now, we keep it interactive unless forced.
    # To truly support non-interactive, we'd need a default profile.
    if yes:
        console.print("[bold yellow]Skipping risk interview due to --yes flag. Assuming default profile.[/bold yellow]")
        # Mocking a default profile for now, or we'd need to refactor `assess_risk`
        # Let's assume a moderate profile for dynamic installs if skipped.
        profile = RiskProfile(
             name="DEFAULT_DYNAMIC",
             description="Default profile for dynamic installation (Network: OPEN, FS: SCOPED)",
             network_policy=NetworkPolicy.OPEN,
             filesystem_policy=FilesystemPolicy.SCOPED,
             human_in_loop=False
        )
    else:
        profile = assess_risk(agent, scan_result)
    
    console.print(f"\n[bold]Selected Security Profile:[/bold] {profile.name}")
    console.print(f"[italic]{profile.description}[/italic]\n")

    # 2. Scoping (if needed)
    mount_paths = []
    if profile.filesystem_policy == FilesystemPolicy.SCOPED or profile.filesystem_policy == FilesystemPolicy.ISOLATED:
        # Simple fallback for now if Agent didn't gather paths (Agent support for paths is TODO)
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
             # Default scope to current directory if yes
             mount_paths.append(os.getcwd())
    
    # 3. Installation Handoff
    console.print(f"[bold yellow]Next Step:[/bold yellow] Generating secure configuration for {agent}...")
    
    from armorer.installers.dynamic import DynamicInstaller
    installer = DynamicInstaller(
        app_name=agent, 
        profile=profile, 
        mount_paths=mount_paths,
        options={"confirm": not yes}
    )

    installer.install()

    # 4. Prompt to Run
    if yes:
         console.print(f"[bold green]Skipping run prompt due to --yes. To run, use `armorer run <app_name>`.[/bold green]")
    else:
        # DynamicInstaller.install() already starts the application using docker compose up -d
        console.print(f"[green]Application '{installer.app_name}' installed and started successfully![/green]")
        console.print(f"To stop or restart, use `docker compose down` or `docker compose up -d` in {installer.install_path}")
        console.print(f"Or use `armorer run {installer.app_name}` to restart it.")


@app.command()
def uninstall(agent: str = typer.Argument(..., help="The name of the agent to uninstall")):
    """
    Uninstall an agentic application, removing containers, volumes, and files.
    """
    from armorer.registry import AppRegistry
    import shutil
    import questionary
    from pathlib import Path
    import subprocess

    registry = AppRegistry()
    app = registry.get_app(agent)

    if not app:
        console.print(f"[bold red]Error:[/bold red] Application '{agent}' not found in registry.")
        raise typer.Exit(code=1)

    install_dir = Path(app.install_path)

    console.print(f"[bold red]Warning:[/bold red] This will stop '{agent}', remove its Docker containers/volumes, and delete: {install_dir}")
    if not questionary.confirm(f"Are you sure you want to uninstall {agent}?", default=False).ask():
        console.print("[yellow]Uninstall cancelled.[/yellow]")
        raise typer.Exit()

    console.print(f"[bold cyan]🗑️  Uninstalling {agent}...[/bold cyan]")

    # 1. Stop Docker
    if install_dir.exists() and (install_dir / "docker-compose.yml").exists():
        try:
            console.print("[dim]Stopping containers and removing volumes...[/dim]")
            subprocess.run(
                ["docker", "compose", "down", "-v"], 
                cwd=install_dir, 
                check=False, # Don't crash if already stopped/gone
                capture_output=True 
            )
        except Exception as e:
            console.print(f"[yellow]Warning: Failed to stop docker containers: {e}[/yellow]")

    # 2. Remove Files
    if install_dir.exists():
        try:
            # Fix permissions for docker-created files if possible (best effort)
            # This is tricky without sudo, but let's try standard rmtree
            shutil.rmtree(install_dir)
            console.print(f"[green]Deleted {install_dir}[/green]")
        except PermissionError:
            console.print(f"[bold red]Permission denied deleting {install_dir}.[/bold red]")
            console.print("Docker volumes might be owned by root. Try running: [bold]sudo rm -rf " + str(install_dir) + "[/bold]")
            # Don't unregister if files remain? Or assume user will clean up?
            # Let's unregister anyway if they confirmed.
        except Exception as e:
            console.print(f"[bold red]Failed to delete directory:[/bold red] {e}")

    # 3. Unregister
    registry.remove_app(agent)
    console.print(f"[bold green]✅ {agent} has been uninstalled.[/bold green]")


if __name__ == "__main__":
    app()
