import yaml
import os
import subprocess
from rich.console import Console
from armorer.installers.base import BaseInstaller
from armorer.profiles import NetworkPolicy, FilesystemPolicy

console = Console()

class OpenClawInstaller(BaseInstaller):
    OUTPUT_DIR = "openclaw_secure"

    def install(self):
        console.print(f"[bold cyan]Configuring OpenClaw for profile: {self.profile.name}[/bold cyan]")
        
        # 1. Generate docker-compose.yml with Secrets
        compose_config = self._generate_compose()
        
        os.makedirs(self.OUTPUT_DIR, exist_ok=True)
        
        with open(f"{self.OUTPUT_DIR}/docker-compose.yml", "w") as f:
            yaml.dump(compose_config, f, default_flow_style=False)
            
        console.print(f"✅ Generated secure configuration in [bold]{self.OUTPUT_DIR}/[/bold]")
        console.print(f"\n[bold]Instructions:[/bold]")
        console.print(f"1. cd {self.OUTPUT_DIR}")
        console.print(f"2. armorer run openclaw (Handling secrets automatically)")

    def run(self):
        self.run_app()

    @staticmethod
    def run_app():
        """Starts the application using Docker Compose with Secrets."""
        console.print(f"[bold cyan]Starting OpenClaw...[/bold cyan]")
        
        # Retrieve secret from keyring
        from armorer.config import ConfigManager
        config = ConfigManager()
        api_key = config.get_key("OPENAI_API_KEY")
        
        # Write to temporary secret file for Docker mount
        secrets_dir = os.path.join(OpenClawInstaller.OUTPUT_DIR, ".secrets")
        os.makedirs(secrets_dir, exist_ok=True)
        secret_file = os.path.join(secrets_dir, "openai_api_key")
        
        # Secure write (owner read/write only)
        # Note: In production, consider cleanup or tmpfs, but standard practice for Compose standalone is file mount.
        try:
            fd = os.open(secret_file, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w") as f:
                if api_key:
                    f.write(api_key)
                else:
                    console.print("[yellow]Warning: OPENAI_API_KEY not found in keychain.[/yellow]")
        except OSError as e:
            console.print(f"[bold red]Error writing secret:[/bold red] {e}")
            return

        try:
            # Check if docker is available
            subprocess.run(["docker", "--version"], check=True, capture_output=True)
            
            # Run Docker Compose
            # Docker Compose will look for .secrets/openai_api_key as defined in the yaml
            subprocess.run(["docker", "compose", "up", "-d"], cwd=OpenClawInstaller.OUTPUT_DIR, check=True)
            console.print(f"[bold green]✅ OpenClaw started successfully![/bold green]")
            
        except FileNotFoundError:
            console.print("[bold red]Error:[/bold red] Docker not found. Please ensure Docker is installed and in your PATH.")
        except subprocess.CalledProcessError as e:
            console.print(f"[bold red]Error:[/bold red] Failed to start OpenClaw using docker compose.\n{e}")

    def _generate_compose(self) -> dict:
        # Base service definition
        service = {
            "image": "openclaw/openclaw:latest",
            "secrets": ["openai_api_key"],
            "environment": {
                "EXEC_APPROVALS": "true" if self.profile.human_in_loop else "false",
                # Mitigation for RCE: Force localhost binding where possible, though Docker handles networking
                "HOST": "0.0.0.0",
                # Note: Start command of image needs to read /run/secrets/openai_api_key if not automatically handled by helper
            },
            "ports": [
                "127.0.0.1:3000:3000" # Strict localhost binding for UI
            ],
            "volumes": []
        }

        # Network Policy
        if self.profile.network_policy == NetworkPolicy.NONE:
            service["network_mode"] = "none"
        # Docker default is open, whitelisting is hard in pure docker-compose without external firewall
        
        # Filesystem Policy
        if self.profile.filesystem_policy == FilesystemPolicy.SCOPED and self.mount_paths:
            for path in self.mount_paths:
                folder_name = os.path.basename(path)
                mode = "ro" if self.profile.name == "SCOPED_READ" else "rw"
                service["volumes"].append(f"{path}:/workspace/{folder_name}:{mode}")
        
        elif self.profile.filesystem_policy == FilesystemPolicy.ISOLATED:
            service["volumes"].append("openclaw_memory:/app/memory")

        return {
            "version": "3.8",
            "services": {
                "openclaw": service
            },
            "secrets": {
                "openai_api_key": {
                    "file": "./.secrets/openai_api_key"
                }
            },
            "volumes": {
                "openclaw_memory": {}
            }
        }
