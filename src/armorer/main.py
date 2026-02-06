import typer
import os
from rich.console import Console
from armorer.interview import assess_risk
from armorer.profiles import FilesystemPolicy
# from armorer.installers.openclaw import OpenClawInstaller # To be implemented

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

    elif provider == "Anthropic":
        key = questionary.password("Enter Anthropic API Key:").ask()
        if key:
            config_manager.set_key("ANTHROPIC_API_KEY", key)
            console.print("[green]Saved ANTHROPIC_API_KEY to .env[/green]")
            config_manager.set_key("MODEL_PROVIDER", "anthropic")

    elif provider == "AWS Bedrock":
        console.print("[yellow]Ensure AWS credentials are configured in your environment (AWS_PROFILE or keys).[/yellow]")
        config_manager.set_key("MODEL_PROVIDER", "bedrock")
        # Could verify AWS access here
        
    elif provider == "Google Gemini":
        key = questionary.password("Enter Gemini API Key:").ask()
        if key:
            config_manager.set_key("GEMINI_API_KEY", key)
            console.print("[green]Saved GEMINI_API_KEY to .env[/green]")
            config_manager.set_key("MODEL_PROVIDER", "gemini")

    if provider:
        console.print(f"\n[bold green]Configuration Complete![/bold green] You can now run `armorer install <agent>`.")

@app.command()
def run(agent: str = typer.Argument(..., help="The name of the agent to run (e.g., openclaw)")):
    """
    Run an installed agentic application.
    """
    if agent.lower() != "openclaw":
        console.print(f"[bold red]Error:[/bold red] Only 'openclaw' is supported.")
        raise typer.Exit(code=1)

    from armorer.installers.openclaw import OpenClawInstaller
    OpenClawInstaller.run_app()

@app.command()
def install(agent: str = typer.Argument(..., help="The name of the agent to install (e.g., openclaw)")):
    """
    Securely install an agentic application.
    """
    if agent.lower() != "openclaw":
        console.print(f"[bold red]Error:[/bold red] Only 'openclaw' is supported in this version.")
        raise typer.Exit(code=1)

    # Load environment
    from dotenv import load_dotenv
    load_dotenv()

    # Fail fast if no provider configured
    if not os.getenv("MODEL_PROVIDER"):
        console.print("[yellow]Warning: No AI provider configured. Running 'armorer configure'...[/yellow]")
        configure()

    # 0. Vulnerability Scan
    from armorer.scanner import VulnerabilityScanner
    scanner = VulnerabilityScanner()
    scan_result = scanner.scan()

    # 1. Interview
    profile = assess_risk(agent, scan_result)
    
    console.print(f"\n[bold]Selected Security Profile:[/bold] {profile.name}")
    console.print(f"[italic]{profile.description}[/italic]\n")

    # 2. Scoping (if needed)
    mount_paths = []
    if profile.filesystem_policy == FilesystemPolicy.SCOPED or profile.filesystem_policy == FilesystemPolicy.ISOLATED:
        # Simple fallback for now if Agent didn't gather paths (Agent support for paths is TODO)
        import questionary
        while True:
            path = questionary.path("Which directory should the agent access?").ask()
            if path:
                mount_paths.append(path)
                if not questionary.confirm("Add another directory?").ask():
                    break
            else:
                break
    
    # 3. Installation Handoff
    console.print(f"[bold yellow]Next Step:[/bold yellow] Generating secure configuration for {agent}...")
    from armorer.installers.openclaw import OpenClawInstaller
    installer = OpenClawInstaller(profile, mount_paths)
    installer.install()

    # 4. Prompt to Run
    import questionary
    if questionary.confirm("Start OpenClaw now?").ask():
        installer.run()

if __name__ == "__main__":
    app()
