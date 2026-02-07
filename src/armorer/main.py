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

@app.command()
def run(agent: str = typer.Argument(..., help="The name of the agent to run (e.g., openclaw)")):
    """
    Run an installed agentic application.
    """
    from armorer.registry import AppRegistry
    import subprocess
    
    registry = AppRegistry()
    app = registry.get_app(agent)
    
    if not app:
        console.print(f"[bold red]Error:[/bold red] Application '{agent}' not found in registry.")
        console.print("Try `armorer list` to see installed apps.")
        raise typer.Exit(code=1)

    console.print(f"[bold cyan]Starting {agent}...[/bold cyan]")
    try:
        if app.install_type == "docker-compose":
            subprocess.run(["docker", "compose", "up", "-d"], cwd=app.install_path, check=True)
            console.print(f"[green]✅ {agent} started successfully! ({app.install_path})[/green]")
        else:
             console.print(f"[yellow]Unknown install type: {app.install_type}.[/yellow]")
    except Exception as e:
        console.print(f"[bold red]Failed to start {agent}:[/bold red] {e}")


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


if __name__ == "__main__":
    app()
