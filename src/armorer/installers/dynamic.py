import os
import sys
import time
import yaml
import subprocess
import typer
import json
from typing import List, Dict, Any
from pathlib import Path
from rich.console import Console
from rich.prompt import Confirm

from armorer.installers.base import BaseInstaller
from armorer.profiles import RiskProfile
from armorer.registry import AppRegistry, AppMetadata
from armorer.tools.search import SearchTool
from armorer.agent import BaseAgent as LLMAgent

console = Console()

class DynamicInstaller(BaseInstaller):
    def __init__(self, app_name: str, profile: RiskProfile, mount_paths: List[str], options: Dict[str, Any] = None):
        super().__init__(profile, mount_paths)
        self.app_name = app_name
        self.options = options or {}
        self.search_tool = SearchTool()
        self.llm = LLMAgent()
        self.registry = AppRegistry()
        # Install in CWD/installed/<app_name>
        self.install_dir = Path.cwd() / "installed" / self.app_name

    def install(self):
        self._ensure_docker_running()
        console.print(f"[bold cyan]🔍 Researching installation for: {self.app_name}[/bold cyan]")
        
        # Check if it's a URL
        if self._is_git_url(self.app_name):
            self._install_from_git()
        else:
            self._install_dynamic()

    def _ensure_docker_running(self):
        """Check if Docker daemon is running."""
        try:
            subprocess.run(["docker", "info"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return
        except Exception:
             console.print("[bold red]Docker is not reachable. Ensure Docker Desktop is running.[/bold red]")
             raise typer.Exit(code=1)

    def _is_git_url(self, source: str) -> bool:
        return source.startswith("http") and ("github.com" in source or "gitlab.com" in source)

    def _install_from_git(self):
        """Handle installation from a git repository."""
        repo_name = self.app_name.split("/")[-1].replace(".git", "")
        self.install_dir = Path.cwd() / "installed" / repo_name
        
        if self.install_dir.exists():
            console.print(f"[yellow]Updating {self.install_dir}...[/yellow]")
            subprocess.run(["git", "pull"], cwd=self.install_dir, check=False)
        else:
            console.print(f"[bold cyan]Cloning {self.app_name}...[/bold cyan]")
            subprocess.run(["git", "clone", self.app_name, str(self.install_dir)], check=True)

        self.app_name = repo_name

        if (self.install_dir / "docker-compose.yml").exists() or (self.install_dir / "docker-compose.yaml").exists():
            compose_file = (self.install_dir / "docker-compose.yml") if (self.install_dir / "docker-compose.yml").exists() else (self.install_dir / "docker-compose.yaml")
            plan = self._refine_existing_plan(compose_file.read_text())
        elif (self.install_dir / "Dockerfile").exists():
            plan = self._plan_from_dockerfile()
        else:
            files = [f.name for f in self.install_dir.iterdir() if f.is_file()]
            readme = (self.install_dir / "README.md").read_text()[:2000] if (self.install_dir / "README.md").exists() else ""
            plan = self._plan(f"Files: {files}\n\nREADME: {readme}", context="git_repo")

        if self._confirm_execution(plan):
            self._prepare_files(plan)
            self._register(is_git=True)
            if self.options.get("run_after_install", True):
                self._start_service()

    def _refine_existing_plan(self, content: str) -> Dict[str, Any]:
        """Review and fix an existing docker-compose.yml."""
        docker_images = self._find_docker_image()
        prompt = f"Review/fix docker-compose.yml for '{self.app_name}'. Use official images if possible. Info: {docker_images}\n\nContent:\n{content}"
        yaml_content = self.llm.run(system_prompt="DevOps Expert.", user_input=prompt, tools=[])
        return {"docker-compose": yaml_content.replace("```yaml", "").replace("```", "").strip(), "use_existing": False}

    def _install_dynamic(self):
        research_summary = self._research()
        plan = self._plan(research_summary)
        if self._confirm_execution(plan):
            self._prepare_files(plan)
            self._register()
            if self.options.get("run_after_install", True):
                self._start_service()

    def _prepare_files(self, plan: Dict[str, Any]):
        self.install_dir.mkdir(parents=True, exist_ok=True)
        if not plan.get("use_existing"):
            (self.install_dir / "docker-compose.yml").write_text(plan["docker-compose"])
        self._configure_env()

    def _start_service(self):
        """Start service with path translation for sandbox inception."""
        # When running in Docker, we must use the HOST path for the daemon
        host_root = os.getenv("HOST_PROJECT_ROOT")
        if host_root:
            # We are in inception. docker compose up will use the host's daemon.
            # But the 'cwd' must be the path inside the container.
            pass

        try:
            with console.status(f"[bold cyan]Starting {self.app_name}..."):
                subprocess.run(["docker", "compose", "up", "-d", "--build"], cwd=self.install_dir, check=True, capture_output=True)
            console.print(f"[green]✅ {self.app_name} started successfully![/green]")
        except subprocess.CalledProcessError as e:
            self._diagnose_and_fix(e.stderr.decode() or e.stdout.decode())

    def _find_docker_image(self) -> str:
        try:
            result = subprocess.run(["docker", "search", "--format", "json", "--limit", "5", self.app_name], capture_output=True, text=True, check=True)
            images = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
            return "\n".join([f"- {img.get('Name')} (⭐ {img.get('StarCount')})" for img in images])
        except: return "No Docker Hub images found."

    def _research(self) -> str:
        query = f"how to install {self.app_name} using docker compose"
        search_results = self.search_tool.search(query)
        docker_images = self._find_docker_image()
        prompt = f"DevOps Expert. Determine best install for '{self.app_name}'. Hub: {docker_images}\nSearch: {search_results}"
        return self.llm.run(system_prompt="DevOps Expert.", user_input=prompt, tools=[])

    def _plan(self, research_summary: str, context: str = "search") -> Dict[str, Any]:
        prompt = f"Generate secure docker-compose.yml for '{self.app_name}'. Research: {research_summary}"
        yaml_content = self.llm.run(system_prompt="Supervisor Architect.", user_input=prompt, tools=[])
        return {"docker-compose": yaml_content.replace("```yaml", "").replace("```", "").strip()}

    def _confirm_execution(self, plan: Dict[str, Any]) -> bool:
        if not self.options.get("confirm", True): return True
        console.print(f"\n[bold]Proposed docker-compose.yml:[/bold]\n{plan['docker-compose']}")
        return Confirm.ask(f"\nProceed with installation of {self.app_name}?")

    def _diagnose_and_fix(self, error_log: str):
        prompt = f"Fix 'docker compose up' failure for '{self.app_name}' in {self.install_dir}. Log:\n{error_log}"
        response = self.llm.run(system_prompt="Expert DevOps.", user_input=prompt)
        console.print(f"[bold green]🤖 Agent Report:[/bold green] {response}")

    def _configure_env(self):
        compose_path = self.install_dir / "docker-compose.yml"
        if not compose_path.exists(): return
        import re
        vars_needed = set(re.findall(r'\$\{([A-Z_][A-Z0-9_]*)\}', compose_path.read_text()))
        if not vars_needed: return
        
        env_path = self.install_dir / ".env"
        if env_path.exists(): return

        from armorer.config import ConfigManager
        config_manager = ConfigManager()
        user_values = {}

        # Automated Vault Fill
        for var_name in vars_needed:
            val = config_manager.find_vault_key(var_name)
            if val: user_values[var_name] = val

        prompt = f"Generate .env for '{self.app_name}'. Vars: {list(vars_needed)}. User: {user_values}"
        env_content = self.llm.run(system_prompt="DevOps Expert.", user_input=prompt, tools=[])
        env_path.write_text(env_content.replace("```env", "").replace("```", "").strip())

    def _discover_config_structure(self) -> Dict[str, Any]:
        files = [str(f.relative_to(self.install_dir)) for f in self.install_dir.rglob("*") if f.is_file()]
        readme = (self.install_dir / "README.md").read_text()[:3000] if (self.install_dir / "README.md").exists() else ""
        prompt = f"Analyze '{self.app_name}'. Files: {files[:100]}\nREADME: {readme}\nIdentify 'env', 'main' config, and 'monitor_targets' list."
        try:
            response = self.llm.run(system_prompt="System Architect.", user_input=prompt, tools=[])
            return json.loads(response.replace("```json", "").replace("```", "").strip())
        except: return {"env": ".env", "main": None, "monitor_targets": []}

    def _register(self, is_git: bool = False):
        discovery = self._discover_config_structure()
        metadata = AppMetadata(
            name=self.app_name, install_path=str(self.install_dir),
            description=f"Installed {self.app_name}",
            config_files={k: v for k, v in discovery.items() if k in ["env", "main"]},
            monitor_targets=discovery.get("monitor_targets", [])
        )
        self.registry.add_app(metadata)
        (self.install_dir / ".armorer_monitor.json").write_text(json.dumps({"targets": metadata.monitor_targets}))