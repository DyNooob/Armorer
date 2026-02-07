import os
import sys
import yaml
import subprocess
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
        console.print(f"[bold cyan]🔍 Researching installation for: {self.app_name}[/bold cyan]")
        
        # Check if it's a URL
        if self._is_git_url(self.app_name):
            self._install_from_git()
        else:
            self._install_dynamic()

    def _is_git_url(self, source: str) -> bool:
        return source.startswith("http") and ("github.com" in source or "gitlab.com" in source)

    def _install_from_git(self):
        """Handle installation from a git repository."""
        # Derive name from URL
        repo_name = self.app_name.split("/")[-1].replace(".git", "")
        self.install_dir = Path.cwd() / "installed" / repo_name
        
        if self.install_dir.exists():
            console.print(f"[yellow]Directory {self.install_dir} already exists. Updating...[/yellow]")
            # Simple pull
            subprocess.run(["git", "pull"], cwd=self.install_dir, check=False)
        else:
            console.print(f"[bold cyan]Cloning {self.app_name}...[/bold cyan]")
            subprocess.run(["git", "clone", self.app_name, str(self.install_dir)], check=True)

        self.app_name = repo_name # Update app name to repo name for registration

        # Analyze Repo
        if (self.install_dir / "docker-compose.yml").exists() or (self.install_dir / "docker-compose.yaml").exists():
            console.print("[green]Found docker-compose.yml. Using existing configuration.[/green]")
            # TODO: We might want to inject secrets or overlay here, but for now we trust the user provided URL
            plan = {"docker-compose": None, "use_existing": True}
        elif (self.install_dir / "Dockerfile").exists():
            console.print("[green]Found Dockerfile. Generating docker-compose.yml to build it...[/green]")
            plan = self._plan_from_dockerfile()
        else:
            console.print("[yellow]No Docker configuration found. Analyzing structure...[/yellow]")
            # List files for LLM context
            files = [f.name for f in self.install_dir.iterdir() if f.is_file()]
            readme = ""
            if (self.install_dir / "README.md").exists():
                 readme = (self.install_dir / "README.md").read_text()[:2000] # Truncate for token limit
            
            research_summary = f"Repository contains: {files}\n\nREADME Preview:\n{readme}"
            plan = self._plan(research_summary, context="git_repo")

        # Execute
        if self._confirm_execution(plan):
            self._execute(plan)
            self._register(is_git=True)

    def _install_dynamic(self):
        """Handle installation from search."""
        # 1. Research
        research_summary = self._research()
        
        # 2. Plan
        console.print(f"[bold cyan]📝 Generating installation plan...[/bold cyan]")
        plan = self._plan(research_summary)
        
        # 3. Review & Execute
        if self._confirm_execution(plan):
            self._execute(plan)
            self._register()

    def _plan_from_dockerfile(self) -> Dict[str, Any]:
        """Generate simple build compose."""
        yaml_content = f"""
version: '3.8'
services:
  {self.app_name}:
    build: .
    ports:
      - "8080:8080" # Default assumption, user can edit
    restart: unless-stopped
"""
        return {"docker-compose": yaml_content.strip()}
        
    def _research(self) -> str:
        """Search for installation instructions."""
        query = f"how to install {self.app_name} using docker compose"
        search_results = self.search_tool.search(query)
        
        # Synthesize research
        prompt = f"""
        You are an expert DevOps engineer. 
        Analyze the following search results to determine the best way to install '{self.app_name}' using Docker Compose.
        Identify the official image, required environment variables, and any security best practices.
        
        Search Results:
        {search_results}
        
        Summary:
        """
        return self.llm.run(system_prompt="You are a helpful assistant.", user_input=prompt)

    def _plan(self, research_summary: str, context: str = "search") -> Dict[str, Any]:
        """Generate docker-compose.yml content."""
        if context == "git_repo":
            prompt = f"""
            I have a git repository for '{self.app_name}'. 
            
            Analysis of the repo:
            {research_summary}
            
            Generate a `docker-compose.yml` to run this application. 
            If it's a Node.js app, use a node image and mount the volume.
            If it's Python, use python image.
            Try to infer the start command (e.g., `npm start`, `python main.py`).
            
            Return ONLY the raw YAML content.
            """
        else:
            prompt = f"""
            Based on the following research, generate a secure `docker-compose.yml` for '{self.app_name}'.
            
            Research Summary:
            {research_summary}
            
            Requirements:
            - Use official images where possible.
            - Expose necessary ports to localhost only (127.0.0.1).
            - Use a restart policy.
            - Return ONLY the raw YAML content, no markdown blocks.
            """
        yaml_content = self.llm.run(system_prompt="You are a DevOps expert.", user_input=prompt)
        # Clean up code blocks if present
        yaml_content = yaml_content.replace("```yaml", "").replace("```", "").strip()
        
        return {"docker-compose": yaml_content}

    def _confirm_execution(self, plan: Dict[str, Any]) -> bool:
        """Ask user for confirmation unless --yes is used."""
        if plan.get("use_existing"):
             console.print("\n[bold]Using existing docker-compose.yml found in repository.[/bold]")
        else:
            console.print("\n[bold]Proposed Configuration (docker-compose.yml):[/bold]")
            console.print(plan["docker-compose"])
        
        if self.options.get("confirm", True):
            return Confirm.ask(f"\nProceed with installation of {self.app_name}?")
        return True

    def _execute(self, plan: Dict[str, Any]):
        """Write config and start service with iterative recovery."""
        self.install_dir.mkdir(parents=True, exist_ok=True)
        
        if not plan.get("use_existing"):
            # Write docker-compose.yml
            compose_path = self.install_dir / "docker-compose.yml"
            with open(compose_path, "w") as f:
                f.write(plan["docker-compose"])
            console.print(f"[green]✅ Configuration saved to {self.install_dir}[/green]")
        
        # Initial Env Configuration
        self._configure_env()
        
        max_retries = 3
        attempt = 1
        
        while attempt <= max_retries:
            try:
                console.print(f"[bold cyan]🚀 Starting {self.app_name} (Attempt {attempt}/{max_retries})...[/bold cyan]")
                
                # Check for build requirement
                result = subprocess.run(
                    ["docker", "compose", "up", "-d", "--build"], 
                    cwd=self.install_dir, 
                    check=True,
                    capture_output=True,
                    text=True
                )
                console.print(f"[green]✅ {self.app_name} started successfully![/green]")
                break
                
            except subprocess.CalledProcessError as e:
                console.print(f"[bold red]Installation failed on attempt {attempt}:[/bold red]")
                error_msg = e.stderr or e.stdout
                console.print(f"[red]{error_msg}[/red]")
                
                if attempt == max_retries:
                    console.print("[bold red]❌ max retries reached. Installation failed.[/bold red]")
                    raise
                
                console.print("[bold yellow]🚑 Attempting to diagnose and fix...[/bold yellow]")
                self._diagnose_and_fix(error_msg)
                attempt += 1

    def _diagnose_and_fix(self, error_log: str):
        """Use LLM to fix configuration based on error log."""
        compose_path = self.install_dir / "docker-compose.yml"
        env_path = self.install_dir / ".env"
        
        context = f"Error Log:\n{error_log}\n\n"
        
        if compose_path.exists():
            context += f"docker-compose.yml content:\n{compose_path.read_text()}\n\n"
        
        if env_path.exists():
            context += f".env content:\n{env_path.read_text()}\n\n"
            
        prompt = f"""
        I am trying to run 'docker compose up' but it failed.
        
        {context}
        
        Diagnose the error and provide fixed content for the files.
        Common issues:
        - Missing environment variables (add them to .env with valid defaults).
        - Invalid volume paths (fix in docker-compose.yml or create directories).
        - Port conflicts (change port in docker-compose.yml).
        - Syntax errors.

        Return a JSON object with the file names as keys and the FULL corrected content as values.
        Example:
        {{
            "docker-compose.yml": "version: ...",
            ".env": "VAR=VAL..."
        }}
        Only return the JSON.
        """
        
        response = self.llm.run(system_prompt="You are an expert DevOps engineer who fixes broken configurations.", user_input=prompt)
        
        # Parse JSON from response
        import json
        try:
             # Clean up markdown
            clean_response = response.replace("```json", "").replace("```", "").strip()
            fixes = json.loads(clean_response)
            
            for filename, content in fixes.items():
                if filename in ["docker-compose.yml", "docker-compose.yaml", ".env"]:
                    file_path = self.install_dir / filename
                    with open(file_path, "w") as f:
                        f.write(content)
                    console.print(f"[green]🛠️  Applied fix for {filename}[/green]")
                    
                    # If .env was updated, check for new directories to create
                    if filename == ".env":
                         for line in content.splitlines():
                            if "=" in line and ("./" in line or "/" in line):
                                try:
                                    key, val = line.split("=", 1)
                                    val = val.strip().strip("'").strip('"')
                                    # Very basic heuristic for directory paths
                                    if val.startswith("./") and "." not in val.split("/")[-1]:
                                         (self.install_dir / val).mkdir(parents=True, exist_ok=True)
                                except:
                                    pass

        except json.JSONDecodeError:
            console.print("[red]Failed to parse fix from LLM. manual intervention required.[/red]")
            # Fallback: maybe print the raw response?
            console.print(response)

    def _configure_env(self):
        """Analyze docker-compose.yml and generate .env if needed."""
        compose_path = self.install_dir / "docker-compose.yml"
        if not compose_path.exists():
            return

        content = compose_path.read_text()
        
        # Simple regex to find ${VAR} without defaults
        import re
        # Matches ${VAR} but checks to ensure it doesn't have :-default inside (simplified)
        # Actually we should look for all variables and let LLM decide valid values.
        # But specifically we care about those that might break things if empty.
        vars_needed = set(re.findall(r'\$\{([A-Z_][A-Z0-9_]*)\}', content))
        
        if not vars_needed:
            return

        env_path = self.install_dir / ".env"
        if env_path.exists():
            console.print("[yellow].env already exists. Skipping auto-configuration.[/yellow]")
            return

        console.print(f"[bold cyan]🔧 Configuring environment variables: {', '.join(vars_needed)}[/bold cyan]")
        
        prompt = f"""
        I am setting up '{self.app_name}' using docker-compose.
        The docker-compose.yml uses the following environment variables which are currently unset:
        {list(vars_needed)}

        Please generate a valid `.env` file content with secure and functional defaults for a local developer environment.
        - For directories (like CONFIG_DIR, WORKSPACE_DIR), use relative paths like './config' or './workspace'.
        - For secrets (keys, tokens), generate random secure strings.
        - Ensure the values are compatible with Linux.
        
        Return ONLY the .env content.
        """
        
        env_content = self.llm.run(system_prompt="You are a DevOps expert.", user_input=prompt)
        # Clean up
        env_content = env_content.replace("```env", "").replace("```", "").strip()
        
        with open(env_path, "w") as f:
            f.write(env_content)
            
        console.print(f"[green]✅ Generated .env configuration.[/green]")
        # Create directories if they are referenced (heuristic)
        for line in env_content.splitlines():
            if "=" in line:
                key, val = line.split("=", 1)
                if val.startswith("./") or val.startswith("/"):
                    # It's likely a path, try to create it if it looks like a directory config
                    # This is a bit unsafe to blindly create, but for ./config etc it's fine.
                    clean_val = val.strip().strip("'").strip('"')
                    if clean_val.startswith("./"):
                        (self.install_dir / clean_val).mkdir(parents=True, exist_ok=True)

    def _register(self, is_git: bool = False):
        """Register the installed app."""
        description = f"Installed from git: {self.app_name}" if is_git else f"Dynamically installed {self.app_name}"
        metadata = AppMetadata(
            name=self.app_name,
            install_path=str(self.install_dir),
            description=description,
            install_type="docker-compose"
        )
        self.registry.add_app(metadata)
        console.print(f"[bold green]🎉 {self.app_name} installed and registered successfully![/bold green]")
