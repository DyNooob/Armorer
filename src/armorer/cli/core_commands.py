"""Core sub-app: status, logs, restart. Uses core_lifecycle and common."""

import subprocess

import typer

from rich.rule import Rule

from armorer.cli import common as cli_common
from armorer.cli import core_lifecycle as cli_lifecycle


def get_core_app() -> typer.Typer:
    core_app = typer.Typer(help="Manage the Armorer Core Service")

    @core_app.command("status")
    def core_status():
        state = cli_lifecycle.inspect_armorer_core_runtime()
        status = str(state.get("status") or "").strip()
        mode = str(state.get("mode") or "none").strip()
        cli_common.console.print(Rule("Armorer Core Status", style="cyan"))
        if not state.get("exists"):
            cli_common.console.print("[yellow]Core is not installed.[/yellow]")
        elif state.get("running") and mode == "host":
            cli_common.console.print(f"[green]● Active[/green] ({status}; host mode)")
        elif state.get("running"):
            cli_common.console.print(f"[green]● Active[/green] ({status})")
        else:
            cli_common.console.print(
                f"[red]○ Inactive[/red] ({status or 'not running'})"
            )

    @core_app.command("logs")
    def core_logs():
        subprocess.run(["docker", "logs", "--tail", "50", "-f", "armorer-core"])

    @core_app.command("restart")
    def core_restart():
        subprocess.run(["docker", "rm", "-f", "armorer-core"], capture_output=True)
        cli_lifecycle.ensure_armorer_core()

    return core_app
