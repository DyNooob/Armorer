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
        """Check if Docker daemon is running and attempt to start it if not."""
        try:
            subprocess.run(["docker", "info"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return
        except subprocess.CalledProcessError:
            pass
        except FileNotFoundError:
             console.print("[bold red]Docker is not installed or not in PATH.[/bold red]")
             raise typer.Exit(code=1)

        console.print("[yellow]Docker daemon is not running.[/yellow]")
        
        if sys.platform == "darwin":
            console.print("[cyan]Attempting to start Docker Desktop...[/cyan]")
            try:
                subprocess.run(["open", "-a", "Docker"], check=True)
                
                # Wait for Docker to start
                max_retries = 30
                with console.status("[bold green]Waiting for Docker to start...[/bold green]") as status:
                    for i in range(max_retries):
                        try:
                            subprocess.run(["docker", "info"], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                            console.print("[green]Docker started successfully![/green]")
                            return
                        except subprocess.CalledProcessError:
                            time.sleep(2)
                            continue
                
                console.print("[bold red]Timed out waiting for Docker to start.[/bold red]")
                
            except Exception as e:
                console.print(f"[bold red]Failed to start Docker automatically: {e}[/bold red]")
        
        console.print("[bold red]Please start Docker Desktop manually and try again.[/bold red]")
        # We raise an error or exit here to prevent further crashes
        raise typer.Exit(code=1)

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
            console.print("[green]Found docker-compose.yml. Analyzing and refining configuration...[/green]")
            compose_file = (self.install_dir / "docker-compose.yml") if (self.install_dir / "docker-compose.yml").exists() else (self.install_dir / "docker-compose.yaml")
            content = compose_file.read_text()
            
            # Use LLM to validate and fix the existing file (e.g. fix image names)
            plan = self._refine_existing_plan(content)
            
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
            self._prepare_files(plan)
            self._register(is_git=True)
            if self.options.get("run_after_install", True):
                self._start_service()

    def _refine_existing_plan(self, content: str) -> Dict[str, Any]:
        """Review and fix an existing docker-compose.yml."""
        # Check Docker Hub for images first to inform the fix
        docker_images = self._find_docker_image()
        
        prompt = f"""
        I have a `docker-compose.yml` from the git repository for '{self.app_name}'.
        I need to ensure it is valid and secure for a local deployment.
        
        Current Content:
        {content}
        
        Available Docker Hub Images (Reference):
        {docker_images}
        
        Instructions:
        1. **Check Image Names**: If the file uses a generic name like `image: openclaw` or `image: app`, and a better one exists (like `ghcr.io/openclaw/openclaw` or `openclaw/openclaw`), REPLACE IT.
        2. **Build vs Image**: If no image is found, ensure `build: .` is used correctly.
        3. **Environment**: Keep variable placeholders like `${{VAR}}`.
        4. **Ports**: Ensure ports are exposed.
        5. **Security**: Ensure no privileged mode unless absolutely necessary (for docker-in-docker).
        
        Return ONLY the corrected raw YAML content.
        """
        
        yaml_content = self.llm.run(system_prompt="You are a DevOps expert.", user_input=prompt, tools=[])
        yaml_content = yaml_content.replace("```yaml", "").replace("```", "").strip()
        
        return {"docker-compose": yaml_content, "use_existing": False} # Set False to force overwrite

    def _install_dynamic(self):
        """Handle installation from search."""
        # 1. Research
        research_summary = self._research()
        
        # 2. Plan
        console.print(f"[bold cyan]📝 Generating installation plan...[/bold cyan]")
        plan = self._plan(research_summary)
        
        # 3. Review & Execute
        if self._confirm_execution(plan):
            self._prepare_files(plan)
            self._register()
            if self.options.get("run_after_install", True):
                self._start_service()

    def _prepare_files(self, plan: Dict[str, Any]):
        """Write config and configure environment."""
        self.install_dir.mkdir(parents=True, exist_ok=True)
        
        if not plan.get("use_existing"):
            # Write docker-compose.yml
            compose_path = self.install_dir / "docker-compose.yml"
            with open(compose_path, "w") as f:
                f.write(plan["docker-compose"])
            console.print(f"[green]✅ Configuration saved to {self.install_dir}[/green]")
        
        # Initial Env Configuration
        self._configure_env()

    def _start_service(self):
        """Start service with iterative recovery."""
        max_retries = 3
        attempt = 1
        
        while attempt <= max_retries:
            try:
                with console.status(f"[bold cyan]Starting {self.app_name}..."):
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

    def _find_docker_image(self) -> str:
        """Search Docker Hub for official or high-star images."""
        try:
            # Run docker search
            result = subprocess.run(
                ["docker", "search", "--format", "json", "--limit", "5", self.app_name],
                capture_output=True,
                text=True,
                check=True
            )
            # Parse line-by-line JSON (Docker search outputs one JSON object per line)
            images = []
            for line in result.stdout.splitlines():
                if line.strip():
                    try:
                        images.append(json.loads(line))
                    except json.JSONDecodeError:
                        pass
            
            if not images:
                return "No Docker Hub images found."

            # Format for LLM
            info = "Available Docker Hub Images:\n"
            for img in images:
                name = img.get('Name')
                stars = img.get('StarCount')
                desc = img.get('Description')
                official = "[OFFICIAL]" if img.get('IsOfficial') else ""
                info += f"- {name} {official} (⭐ {stars}): {desc}\n"
            
            return info

        except Exception as e:
            return f"Docker search failed: {e}"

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
        
        # Search Docker Hub
        docker_images = self._find_docker_image()
        console.print(f"[dim]{docker_images}[/dim]")

        # Synthesize research
        prompt = f"""
        You are an expert DevOps engineer. 
        Analyze the following search results to determine the best way to install '{self.app_name}' using Docker Compose.
        Identify the official image, required environment variables, and any security best practices.
        
        Docker Hub Results:
        {docker_images}

        Search Results:
        {search_results}
        
        Summary:
        """
        return self.llm.run(system_prompt="You are a helpful assistant.", user_input=prompt, tools=[])

    def _plan(self, research_summary: str, context: str = "search") -> Dict[str, Any]:
        """Generate docker-compose.yml content."""
        if context == "git_repo":
            prompt = f"""
            I have a git repository for '{self.app_name}'. 
            
            Analysis of the repo:
            {research_summary}
            
            Generate a `docker-compose.yml` to run this application. 
            
            CRITICAL DOCKER IMAGE RULES:
            1. **Do NOT guess** image names. `image: openclaw` is likely WRONG unless you saw it on Docker Hub.
            2. If the research mentions GitHub Container Registry, use `ghcr.io/owner/repo:latest`.
            3. If you found an official image in research, use it.
            4. If NO official image is found, but the repo has a Dockerfile (implied), use `build: .`.
            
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
            - **CRITICAL**: Do NOT invent image names. If the app is "OpenClaw", do NOT assume `image: openclaw` exists. Check for `ghcr.io` or `quay.io` paths in the research.
            - If unsure of the image, assume `build: .` is safer if context allows, or fail gracefully.
            - Expose necessary ports to localhost only (127.0.0.1).
            - Use a restart policy.
            - Return ONLY the raw YAML content, no markdown blocks.
            """
        yaml_content = self.llm.run(system_prompt="You are a DevOps expert.", user_input=prompt, tools=[])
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
        
        Your task is to FIX the issue so the next attempt succeeds.
        
        Instructions:
        1. Analyze the error log.
        2. Use your tools (`file_write`, `shell`) to fix the `docker-compose.yml`, `.env`, or perform system cleanup (e.g. `docker system prune`, removing locks).
        3. Do NOT try to start the application (docker compose up) yourself. I will do that after you return.
        4. Briefly explain what you fixed.
        """
        
        # Allow tools here!
        response = self.llm.run(system_prompt="You are an expert DevOps engineer who fixes broken configurations.", user_input=prompt)
        
        console.print(f"[bold green]🤖 Agent Report:[/bold green] {response}")

    def _configure_env(self):
        """Analyze docker-compose.yml and interactively generate .env."""
        compose_path = self.install_dir / "docker-compose.yml"
        if not compose_path.exists():
            return

        content = compose_path.read_text()
        
        # Simple regex to find ${VAR}
        import re
        vars_needed = set(re.findall(r'\$\{([A-Z_][A-Z0-9_]*)\}', content))
        
        if not vars_needed:
            return

        env_path = self.install_dir / ".env"
        if env_path.exists():
            console.print("[yellow].env already exists. Skipping auto-configuration.[/yellow]")
            return

        console.print(f"[bold cyan]🔧 Analyzing configuration requirements...[/bold cyan]")
        
        # Step 1: Classify Variables
        classification_prompt = f"""
        I am installing '{self.app_name}'. The docker-compose.yml requires these environment variables:
        {list(vars_needed)}

        Classify each variable into one of these categories:
        - "internal": Can be securely auto-generated (random secrets, tokens, internal paths like ./config).
        - "required": Requires specific user input (External API keys, usernames, passwords for external services).
        - "optional": Standard configuration options that have safe defaults (Port numbers, log levels).

        Return a JSON list of objects with keys: "name", "category", "description".
        Example: [{{"name": "API_KEY", "category": "required", "description": "The API key for Service X"}}]
        Only return the JSON.
        """
        
        response = self.llm.run(system_prompt="You are a DevOps expert.", user_input=classification_prompt, tools=[])
        
        import json
        from rich.prompt import Prompt
        
        user_values = {}
        
        from armorer.config import ConfigManager
        config_manager = ConfigManager()
        
        try:
            # Clean up markdown
            clean_response = response.replace("```json", "").replace("```", "").strip()
            variables = json.loads(clean_response)
            
            # Step 2: Prompt User
            required_vars = [v for v in variables if v['category'] == 'required']
            
            if required_vars:
                should_prompt = self.options.get("confirm", True)
                
                for var in required_vars:
                    var_name = var['name']
                    description = var.get('description', '')
                    
                    # Try to find in Vault
                    vault_value = config_manager.find_vault_key(var_name)
                    
                    if vault_value:
                        if should_prompt:
                            console.print(f"[green]🔓 Found existing credential for {var_name} in Vault.[/green]")
                            if Confirm.ask(f"Use stored value for {var_name}?"):
                                user_values[var_name] = vault_value
                                continue
                        else:
                            # Silent Auto-fill
                            user_values[var_name] = vault_value
                            console.print(f"[green]🔓 Auto-filled {var_name} from Vault.[/green]")
                            continue
                    
                    # Not in vault or user said no: Prompt if allowed
                    if should_prompt:
                        val = Prompt.ask(f"[bold green]?[/bold green] Enter value for [cyan]{var_name}[/cyan] ({description})")
                        user_values[var_name] = val
                        
                        # Save to Vault?
                        if val and Confirm.ask(f"Save {var_name} to Secure Vault for future use?"):
                            config_manager.save_to_vault(var_name, val, description=description, aliases=[var_name])
                            console.print(f"[dim]Saved to Vault.[/dim]")
                    else:
                        console.print(f"[dim]No vault match for {var_name}, using placeholder.[/dim]")

        except json.JSONDecodeError:
            console.print("[yellow]Could not automatically classify variables. Falling back to auto-generation.[/yellow]")

        # Step 3: Generate Final .env
        console.print(f"[bold cyan]⚙️  Generating secure configuration...[/bold cyan]")
        
        generation_prompt = f"""
        Generate a valid `.env` file content for '{self.app_name}'.
        
        Variables required: {list(vars_needed)}
        
        User provided values (MUST USE THESE EXACTLY):
        {user_values}
        
        CRITICAL RULES:
        1. Every variable in the list above MUST have a value assigned.
        2. Do NOT leave variables empty (e.g. `VAR=`).
        3. For all other variables not in user provided values:
           - If it is a directory (CONFIG_DIR, WORKSPACE_DIR), use './config' or './workspace'.
           - If it is a secret/token, generate a secure random 32-character hex string.
           - If it is a port, use the standard default or a high port like 18789.
           - If unsure, provide a reasonable default.
        
        Return ONLY the raw .env content.
        """
        
        env_content = self.llm.run(system_prompt="You are a DevOps expert.", user_input=generation_prompt, tools=[])
        env_content = env_content.replace("```env", "").replace("```", "").strip()
        
        with open(env_path, "w") as f:
            f.write(env_content)
            
        console.print(f"[green]✅ Generated .env configuration.[/green]")
        
        # Create directories
        for line in env_content.splitlines():
            if "=" in line and not line.startswith("#"):
                try:
                    key, val = line.split("=", 1)
                    val = val.strip().strip("'").strip('"')
                    if val.startswith("./") and "." not in val.split("/")[-1]:
                        (self.install_dir / val).mkdir(parents=True, exist_ok=True)
                except:
                    pass

    def _discover_config_structure(self) -> Dict[str, str]:
        """Analyze the installation to find config files."""
        # Simple heuristic first
        files = [f.name for f in self.install_dir.glob("**/*") if f.is_file()]
        files_str = "\n".join(files[:50]) # Limit context
        
        prompt = f"""
        I have installed an application in this directory.
        File list:
        {files_str}
        
        Identify the paths for:
        1. "env": The environment variable file (usually .env).
        2. "main": The main configuration file (usually config.json, app.yaml, etc).
        
        Return a JSON object. Use relative paths.
        Example: {{"env": ".env", "main": "config/openclaw.json"}}
        If not found, return null for that key.
        """
        
        try:
            response = self.llm.run(system_prompt="You are a file structure analyzer.", user_input=prompt, tools=[])
            clean = response.replace("```json", "").replace("```", "").strip()
            return json.loads(clean)
        except:
            return {}

    def _register(self, is_git: bool = False):
        """Register the installed app."""
        description = f"Installed from git: {self.app_name}" if is_git else f"Dynamically installed {self.app_name}"
        
        config_files = self._discover_config_structure()
        
        metadata = AppMetadata(
            name=self.app_name,
            install_path=str(self.install_dir),
            description=description,
            install_type="docker-compose",
            config_files=config_files
        )
        self.registry.add_app(metadata)
        console.print(f"[bold green]🎉 {self.app_name} installed and registered successfully![/bold green]")
        if config_files:
            console.print(f"[dim]Detected config files: {config_files}[/dim]")