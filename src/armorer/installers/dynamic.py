import os
import re
import sys
import time
import yaml
import subprocess
import typer
import json
from typing import List, Dict, Any, Optional
from pathlib import Path
from rich.console import Console
from rich.prompt import Confirm
from strands import tool
from rich.panel import Panel
from rich.syntax import Syntax
from rich.text import Text
from rich.rule import Rule
from rich.table import Table
from questionary import Separator

from armorer.installers.base import BaseInstaller
from armorer.profiles import RiskProfile
from armorer.registry import AppRegistry, AppMetadata
from armorer.tools.search import SearchTool
from armorer.agent import BaseAgent as ArmorerAgent

console = Console()

# ── Step Display Helpers ─────────────────────────────────────────────────────

_STEP_OK = "[green]  ✓[/green]"
_STEP_FAIL = "[red]  ✗[/red]"
_STEP_SKIP = "[dim]  ○[/dim]"


def _step_header(app_name: str):
    console.print()
    console.print(Rule(f"[bold cyan]🛡️  Installing {app_name}[/bold cyan]", style="cyan"))
    console.print()


def _step_start(label: str) -> "console.status":
    return console.status(f"[bold cyan]  ⠿ {label}[/bold cyan]")


def _step_done(label: str, detail: str = ""):
    suffix = f"  [dim]{detail}[/dim]" if detail else ""
    console.print(f"{_STEP_OK} {label}{suffix}")


def _step_fail(label: str, detail: str = ""):
    suffix = f"  [dim]{detail}[/dim]" if detail else ""
    console.print(f"{_STEP_FAIL} [red]{label}[/red]{suffix}")


# ── Content Extraction Helpers ───────────────────────────────────────────────


def _extract_fenced_block(text: str, lang: str = "") -> Optional[str]:
    if lang:
        pattern = rf"```{lang}\s*\n(.*?)```"
        m = re.search(pattern, text, re.DOTALL)
        if m:
            return m.group(1).strip()
    pattern = r"```\w*\s*\n(.*?)```"
    m = re.search(pattern, text, re.DOTALL)
    if m:
        return m.group(1).strip()
    return None


def _extract_yaml(text: str) -> str:
    """Aggressively extract YAML from text."""
    # Try fenced blocks first
    block = _extract_fenced_block(text, "yaml") or _extract_fenced_block(text, "yml")
    if block:
        return block
    
    # Try searching for YAML keywords if no blocks found
    lines = text.splitlines()
    yaml_lines = []
    found_start = False
    for line in lines:
        if not found_start and (line.strip().startswith("version:") or line.strip().startswith("services:")):
            found_start = True
        if found_start:
            # Stop if we hit prose (non-indented text after indentation started)
            if yaml_lines and line.strip() and not line.startswith(" ") and not line.strip().startswith(("#", "version", "services", "volumes", "networks")):
                break
            yaml_lines.append(line)
            
    if yaml_lines:
        return "\n".join(yaml_lines).strip()

    return text.replace("```yaml", "").replace("```yml", "").replace("```", "").strip()


def _extract_json(text: str) -> Optional[dict]:
    block = _extract_fenced_block(text, "json")
    if block:
        try:
            return json.loads(block)
        except json.JSONDecodeError:
            pass
    m = re.search(r'\{[^{}]*\}', text, re.DOTALL)
    if m:
        try:
            return json.loads(m.group(0))
        except json.JSONDecodeError:
            pass
    return None


# ── Installer ────────────────────────────────────────────────────────────────


class DynamicInstaller(BaseInstaller):

    def __init__(
        self,
        app_name: str,
        profile: RiskProfile,
        mount_paths: List[str],
        options: Dict[str, Any] = None,
    ):
        super().__init__(profile, mount_paths)
        self.app_name = app_name
        self.options = options or {}
        self.search_tool = SearchTool()
        self.armorer = ArmorerAgent()
        self.registry = AppRegistry()
        self.install_dir = Path.cwd() / "installed" / self.app_name

    def install(self):
        _step_header(self.app_name)
        self._ensure_docker_running()
        if self._is_git_url(self.app_name):
            self._install_from_git()
        else:
            self._install_dynamic()

    # ── Docker ───────────────────────────────────────────────────────────────

    def _ensure_docker_running(self):
        label = "Checking Docker"
        try:
            subprocess.run(
                ["docker", "info"],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            _step_done(label)
        except Exception:
            _step_fail(label, "Docker is not reachable")
            console.print(
                "[bold red]    Docker Desktop / daemon must be running.[/bold red]"
            )
            raise typer.Exit(code=1)

    # ── URL detection ────────────────────────────────────────────────────────

    def _is_git_url(self, source: str) -> bool:
        return source.startswith("http") and (
            "github.com" in source or "gitlab.com" in source
        )

    # ── Git flow ─────────────────────────────────────────────────────────────

    def _install_from_git(self):
        repo_name = self.app_name.split("/")[-1].replace(".git", "")
        self.install_dir = Path.cwd() / "installed" / repo_name

        # Clone / update
        label = f"Cloning {repo_name}"
        if self.install_dir.exists():
            label = f"Updating {repo_name}"
            with _step_start(label):
                subprocess.run(
                    ["git", "pull"],
                    cwd=self.install_dir,
                    check=False,
                    capture_output=True,
                )
            _step_done(label)
        else:
            with _step_start(label):
                subprocess.run(
                    ["git", "clone", self.app_name, str(self.install_dir)],
                    check=True,
                    capture_output=True,
                )
            _step_done(label)

        self.app_name = repo_name

        # Analyse repo & generate plan
        label = "Analysing repository"
        with _step_start(label):
            has_compose = (self.install_dir / "docker-compose.yml").exists() or (
                self.install_dir / "docker-compose.yaml"
            ).exists()
            if has_compose:
                compose_file = (
                    (self.install_dir / "docker-compose.yml")
                    if (self.install_dir / "docker-compose.yml").exists()
                    else (self.install_dir / "docker-compose.yaml")
                )
                plan = self._refine_existing_plan(compose_file.read_text())
                detail = "existing docker-compose found"
            elif (self.install_dir / "Dockerfile").exists():
                plan = self._plan_from_dockerfile()
                detail = "Dockerfile found"
            else:
                files = [f.name for f in self.install_dir.iterdir() if f.is_file()]
                readme = ""
                if (self.install_dir / "README.md").exists():
                    readme = (self.install_dir / "README.md").read_text()[:2000]
                plan = self._plan(
                    f"Files: {files}\n\nREADME: {readme}",
                    context="git_repo",
                )
                detail = "plan generated from README"
        _step_done(label, detail)

        if not self._confirm_execution(plan):
            console.print("[yellow]Installation cancelled.[/yellow]")
            return

        self._run_post_plan(plan, is_git=True)

    # ── Dynamic (search-based) flow ──────────────────────────────────────────

    def _install_dynamic(self):
        label = f"Researching {self.app_name}"
        with _step_start(label):
            research_summary = self._research()
        _step_done(label)

        label = "Generating deployment plan"
        with _step_start(label):
            plan = self._plan(research_summary)
        _step_done(label)

        if not self._confirm_execution(plan):
            console.print("[yellow]Installation cancelled.[/yellow]")
            return

        self._run_post_plan(plan, is_git=False)

    # ── Shared post-plan steps ───────────────────────────────────────────────

    def _run_post_plan(self, plan: Dict[str, Any], is_git: bool = False):
        label = "Preparing files"
        with _step_start(label):
            self._prepare_files(plan)
        _step_done(label)

        self._maybe_configure_env()

        # Detect and offer run commands (setup, onboard, etc)
        run_commands = self._detect_run_commands()

        label = "Registering with Armorer"
        with _step_start(label):
            self._register(is_git=is_git, run_commands=run_commands)
        _step_done(label)

        if self.options.get("run_after_install", True):
            self._start_and_stabilize()
        
        # Post-install menu
        if run_commands:
            self._offer_run_menu(run_commands)

        console.print()
        console.print(
            f"[bold green]✅ {self.app_name} installed successfully![/bold green]"
        )
        console.print()

    def _detect_run_commands(self) -> List[Dict[str, str]]:
        """Ask Armorer to identify setup/run commands from docs, mapped to services."""
        repo_docs = self._gather_repo_docs(max_chars=4000)
        
        compose_content = ""
        compose_path = self.install_dir / "docker-compose.yml"
        if not compose_path.exists(): compose_path = self.install_dir / "docker-compose.yaml"
        if compose_path.exists(): compose_content = compose_path.read_text()

        prompt = (
            f"Analyze the documentation for '{self.app_name}' and its docker-compose.yml to find useful setup/run commands.\n\n"
            f"--- docker-compose.yml ---\n{compose_content}\n\n"
            f"--- Documentation ---\n{repo_docs}\n\n"
            "Your goal is to identify commands that should be run via 'docker compose run <service> <command>'.\n"
            "Identify commands for:\n"
            "- First-time setup/onboarding\n"
            "- Running the main CLI tool\n"
            "- Database migrations\n\n"
            "Return ONLY a JSON list of objects with these keys:\n"
            '  "label": "Friendly name (e.g. Setup Wizard)",\n'
            '  "service": "The service name from docker-compose.yml (e.g. openclaw-cli)",\n'
            '  "command": "The actual command to run (e.g. onboard)"\n'
        )
        try:
            raw = self.armorer.run(
                system_prompt="You are a DevOps analyst. Map setup commands to their correct Docker services.",
                user_input=prompt,
                tools=[],
                silent=True,
            )
            data = _extract_json(raw)
            return data if isinstance(data, list) else []
        except:
            return []

    def _offer_run_menu(self, commands: List[Dict[str, str]]):
        if not commands: return
        
        console.print()
        console.print(Panel(
            "[bold cyan]🚀 Available Commands[/bold cyan]\n"
            "Armorer found some commands that might be useful for setting up or running this agent.",
            border_style="cyan", expand=False
        ))
        
        # Build display labels
        menu_options = [c.get("label", "Unknown") for c in commands] + ["Skip"]
        import questionary
        
        while True:
            choice = questionary.select("Run a command?", choices=menu_options).ask()
            if not choice or choice == "Skip": break
            
            # Find the command data
            cmd_data = next((c for c in commands if c.get("label") == choice), None)
            if not cmd_data: continue

            service = cmd_data.get("service")
            cmd = cmd_data.get("command")
            
            history = []
            for attempt in range(10):
                console.print(f"\n[cyan]▶ Armorer Running: docker compose run --rm {service} {cmd}[/cyan]")
                
                # IMPORTANT: We MUST run this with stdin/stdout connected for interactive wizards
                # to work correctly. We don't capture_output on the first try.
                res = subprocess.run(
                    ["docker", "compose", "run", "--rm", service] + cmd.split(),
                    cwd=self.install_dir, stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr
                )
                
                if res.returncode == 0:
                    break
                
                # Command failed - Now we run it once with capture to get logs for Armorer diagnosis
                diag_res = subprocess.run(
                    ["docker", "compose", "run", "--rm", "-T", service] + cmd.split(),
                    cwd=self.install_dir, capture_output=True, text=True
                )
                error_context = (diag_res.stdout or "") + (diag_res.stderr or "")
                
                console.print(f"  [yellow]⚠  Command failed. Armorer is diagnosing...[/yellow]")
                
                fix = self._get_auto_fix_for_command(service, cmd, error_context, history)
                if fix and fix.get("fix_type") == "command_edit":
                    cmd = fix.get("new_command", cmd)
                    console.print(f"  [cyan]↻  Armorer adjusted the command. Retrying...[/cyan]")
                    history.append({"diagnosis": fix.get("diagnosis"), "attempt": attempt+1})
                    continue
                elif fix and self._apply_fix(fix):
                    console.print(f"  [cyan]↻  Armorer fixed the environment. Retrying command...[/cyan]")
                    history.append({"diagnosis": fix.get("diagnosis"), "attempt": attempt+1})
                    continue
                else:
                    console.print("[red]❌ Armorer could not resolve this command failure.[/red]")
                    break

            console.print()

    def _get_auto_fix_for_command(self, service: str, command: str, error: str, history: list) -> Optional[dict]:
        """Specific brain for fixing failed run-menu commands."""
        prompt = (
            f"The following command failed for '{self.app_name}' in service '{service}':\n"
            f"COMMAND: {command}\n"
            f"ERROR: {error}\n\n"
            "Goal: Determine if the command is wrong, if the container is missing a tool, or if the environment needs fixing.\n"
            "Return JSON with:\n"
            '  "diagnosis": "why it failed",\n'
            '  "fix_type": "command_edit" OR "compose_edit" OR "skip",\n'
            '  "new_command": "the corrected command string" (if command_edit),\n'
            '  "compose_yml": "full content" (if compose_edit)\n'
        )
        try:
            raw = self.armorer(
                user_input=prompt,
                system_prompt=self._build_system_prompt("Expert troubleshooter"),
                tools=[]
            )
            return _extract_json(raw)
        except:
            return None

    def _start_and_stabilize(self, max_attempts: int = 10):
        """
        Autonomous loop to deploy and stabilize the service.
        """
        label = f"Deploying {self.app_name}"
        history = []
        actual_attempts = 0

        for attempt in range(1, max_attempts + 1):
            actual_attempts = attempt
            # 1. Attempt Deployment
            console.print(f"\n[bold cyan]  ⠿ {label} — Launching...[/bold cyan]")
            
            # Use Popen to stream output line-by-line for transparency
            process = subprocess.Popen(
                ["docker", "compose", "up", "-d", "--build", "--remove-orphans"],
                cwd=self.install_dir, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True
            )
            
            output_lines = []
            for line in process.stdout:
                line_text = line.strip()
                output_lines.append(line_text)
                console.print(f"    [dim]{line_text}[/dim]")
            
            process.wait()
            
            if process.returncode != 0:
                console.print(f"  [yellow]⚠  {label} — Deployment failed. Investigating...[/yellow]")
                self._diagnose_and_repair(f"DOCKER UP FAILED:\n" + "\n".join(output_lines), history)
                continue # Try next attempt

            # 2. Stabilization Check
            stable = False
            start_time = time.time()
            with console.status(f"[bold cyan]  ⠿ {label} — Verifying stability...[/bold cyan]") as status:
                while time.time() - start_time < 30:
                    containers = self._get_containers()
                    failed = [c for c in containers if c.get("ExitCode", 0) != 0]
                    
                    if failed:
                        status.update("[bold red]  ! Crash detected![/bold red]")
                        failed_name = failed[0].get("Name", "unknown")
                        logs = subprocess.run(["docker", "logs", failed_name], capture_output=True, text=True).stdout
                        self._diagnose_and_repair(f"CONTAINER CRASH: {failed_name}\nLOGS:\n{logs}", history)
                        break # Go to next attempt
                    
                    time.sleep(2)
                else:
                    stable = True

            if stable:
                _step_done(label, "System is stable")
                return

        _step_fail(label, f"Could not stabilize {self.app_name}.")
        raise typer.Exit(1)

    def _diagnose_and_repair(self, error_context: str, history: list) -> bool:
        """Agentic debugger. Uses shell, write, and KB to fix errors."""
        compose_path = self.install_dir / "docker-compose.yml"
        compose_content = compose_path.read_text()
        repo_docs = self._gather_repo_docs(max_chars=3000)
        
        # Get actual filesystem view, system status, AND config validation
        fs_view = subprocess.run(["ls", "-R"], cwd=self.install_dir, capture_output=True, text=True).stdout
        sys_context = subprocess.run(["docker", "ps", "-a"], capture_output=True, text=True).stdout
        config_check = subprocess.run(["docker", "compose", "config"], cwd=self.install_dir, capture_output=True, text=True).stderr
        
        full_error = (
            f"ERROR CONTEXT:\n{error_context}\n\n"
            f"DOCKER CONFIG ERROR (stderr):\n{config_check}\n\n"
            f"FILESYSTEM:\n{fs_view}\n\n"
            f"SYSTEM DOCKER STATUS:\n{sys_context}"
        )

        fix = self._get_auto_fix(compose_content, full_error, repo_docs, history)
        if fix and self._apply_fix(fix):
            history.append({"diagnosis": fix.get("diagnosis")})
            console.print(f"  [cyan]↻  Fix applied: {fix.get('diagnosis')}. Retrying...[/cyan]")
            return True
        
        return False

    # ── Internal helpers ─────────────────────────────────────────────────────

    def _prepare_files(self, plan: Dict[str, Any]):
        self.install_dir.mkdir(parents=True, exist_ok=True)
        if not plan.get("use_existing"):
            (self.install_dir / "docker-compose.yml").write_text(plan["docker-compose"])
        self._precreate_volume_dirs()

    def _precreate_volume_dirs(self):
        compose_path = self.install_dir / "docker-compose.yml"
        if not compose_path.exists():
            return
        try:
            compose_data = yaml.safe_load(compose_path.read_text())
            for svc in (compose_data or {}).get("services", {}).values():
                for vol in svc.get("volumes", []):
                    if isinstance(vol, str):
                        parts = vol.split(":")
                        if len(parts) >= 2:
                            host_part = parts[0].strip()
                            resolved = re.sub(
                                r'\$\{[^:}]+:-([^}]+)\}', r'\1', host_part
                            )
                            if resolved.startswith("./") or resolved.startswith("../"):
                                dir_path = self.install_dir / resolved
                                if not dir_path.exists():
                                    dir_path.mkdir(parents=True, exist_ok=True)
        except Exception:
            pass

    def _gather_repo_docs(self, max_chars: int = 6000) -> str:
        """Read README, AGENTS.md, setup docs, .env.example from the cloned repo."""
        docs_parts: list[str] = []
        budget = max_chars

        doc_files = [
            ("README.md", 2500),
            ("AGENTS.md", 1500),
            ("CLAUDE.md", 1500),
            (".env.example", 500),
            (".env.sample", 500),
            ("docker-compose.yml", 1000),
            ("docker-compose.yaml", 1000),
            ("Dockerfile", 1000),
            ("docs/setup.md", 1000),
            ("docs/install.md", 1000),
            ("docs/docker.md", 1000),
            ("INSTALL.md", 1000),
            ("docker-setup.sh", 800),
        ]

        for filename, file_budget in doc_files:
            if budget <= 0:
                break
            filepath = self.install_dir / filename
            if filepath.exists() and filepath.is_file():
                try:
                    content = filepath.read_text(errors="replace")
                    trimmed = content[: min(file_budget, budget)]
                    docs_parts.append(f"=== {filename} ===\n{trimmed}")
                    budget -= len(trimmed)
                except Exception:
                    pass

        return "\n\n".join(docs_parts) if docs_parts else ""

    # ── Armorer calls ────────────────────────────────────────────────────────────

    def _build_system_prompt(
        self,
        role: str = "DevOps architect",
        topics: Optional[list[str]] = None,
    ) -> str:
        """Build a system prompt for the DevOps agent."""
        
        # Check if we have specific knowledge for this app
        from armorer.tools.knowledge import list_knowledge_topics
        available_topics = list_knowledge_topics()
        
        # Simple fuzzy match (e.g. "openclaw" matches "openclaw")
        relevant_topic = next((t for t in available_topics if t in self.app_name.lower()), None)
        
        knowledge_hint = ""
        if relevant_topic:
            knowledge_hint = (
                f"\n\n🚨 IMPORTANT: A dedicated Knowledge Base topic '{relevant_topic}' exists. "
                f"You MUST use the `get_knowledge_topic` tool with the argument '{relevant_topic}' "
                "to read it BEFORE generating any plans. It contains critical security and deployment rules."
            )

        return (
            f"You are a {role} specialising in Docker deployments.\n\n"
            "KNOWLEDGE ON-DEMAND: You have access to a Knowledge Base via tools. "
            "If you need information on Docker best practices, security, or specific platforms, "
            f"use `search_knowledge` or `get_knowledge_topic` to retrieve relevant guidance.{knowledge_hint}\n\n"
            "UNIVERSAL RULES:\n"
            "1. IMAGE VALIDATION: If you decide to use an existing image (e.g. 'alpine/openclaw'), you MUST first use the `shell` tool to run `docker search <image_name>` to verify it exists and is reputable (check stars).\n"
            "2. NO EMPTY PROPOSALS: You are strictly forbidden from proposing an empty docker-compose.yml. Every plan must contain at least one functional service.\n"
            "3. ACCURACY: Follow established best practices. Read the app documentation carefully before generating YAML.\n"
            "Output ONLY what is asked — no prose, no explanations."
        )

    def _research(self) -> str:
        """Agentically explore installation options using web and docker search."""
        
        # Create a specific tool for the agent to use during research
        @tool
        def web_search(query: str) -> str:
            """Search the web for installation guides, docker-compose examples, or documentation."""
            return self.search_tool.search(query)

        # We pass the shell tool so it can run 'docker search'
        from armorer.agent import shell
        
        prompt = (
            f"You are a DevOps Researcher. Your goal is to find the BEST way to install '{self.app_name}' using Docker.\n\n"
            "INSTRUCTIONS:\n"
            "1. EXPLORE OPTIONS: Don't just pick the first result. Look for official images, community images, and build-from-source options.\n"
            "2. VERIFY IMAGES: Use the `shell` tool to run `docker search <image_name>` to see what images actually exist on Docker Hub. If an image is mentioned in a guide, verify its popularity (stars).\n"
            "3. CHECK FOR DOCKERFILES: If you are installing from a Git repo, assume you might need to build locally if no good public image exists. USE `shell` to list files (`ls -F`) to check for Dockerfiles.\n"
            "4. COMPARE: Summarize the pros/cons of at least 2-3 different approaches (e.g. 'Official Image' vs 'Build from Source').\n"
            "5. RECOMMEND: Conclude with a clear recommendation on which approach to use for the deployment plan.\n\n"
            "Start by listing the files in the repo to see if a Dockerfile exists, then search for the app on Docker Hub."
        )
        
        return self.armorer.run(
            system_prompt=self._build_system_prompt("DevOps researcher"),
            user_input=prompt,
            tools=[web_search, shell],
            silent=True,
        )

    def _plan(self, research_summary: str, context: str = "search") -> Dict[str, Any]:
        repo_docs = self._gather_repo_docs() if self.install_dir.exists() else ""
        prompt = (
            f"Generate a secure docker-compose.yml for '{self.app_name}'.\n"
            f"Research: {research_summary}\n\n"
        )
        if repo_docs:
            prompt += (
                "App documentation (READ CAREFULLY for CLI flags, "
                "setup steps, env vars):\n"
                f"{repo_docs}\n\n"
            )
        prompt += (
            "IMPORTANT RULES:\n"
            "- IMAGE VALIDATION: Before deciding on an image, use the `shell` tool to run `docker search <image_name>`.\n"
            "- Read the app docs above to understand correct CLI flags, bind options, env vars.\n"
            "- Do NOT invent flags or env vars the app doesn't actually use.\n"
            "- MINIMAL INTERFERENCE: If using a public image (like 'alpine/openclaw'), TRUST its default `entrypoint` and `command`. Do NOT override them unless the documentation explicitly says to.\n"
            "- If the app has a CLI and a daemon, create separate services.\n"
            "- For utility CLI services (like 'openclaw-cli'), use `command: sleep infinity` to keep them running if needed.\n"
            "- NO EMPTY OUTPUT: You must provide a full, valid YAML file. Proposing an empty file is an absolute failure.\n"
            "- Add a YAML comment at the top if first-time setup is needed.\n\n"
            "Reply with ONLY the YAML content inside a ```yaml fenced block. "
            "No explanations, no markdown headings, no extra text."
        )
        from armorer.agent import shell
        
        last_error = None
        for _ in range(10):
            try:
                raw = self.armorer.run(
                    system_prompt=self._build_system_prompt(),
                    user_input=prompt,
                    tools=[shell],
                    silent=True,
                )
                yaml_content = _extract_yaml(raw)
                if not yaml_content:
                    raise ValueError("Armorer failed to generate a valid docker-compose.yml")
                    
                return {"docker-compose": yaml_content}
            except Exception as e:
                last_error = e
                time.sleep(1)
                
        raise ValueError(f"Armorer failed to generate a valid docker-compose.yml: {last_error}")

    def _plan_from_dockerfile(self) -> Dict[str, Any]:
        dockerfile_content = (self.install_dir / "Dockerfile").read_text()[:3000]
        repo_docs = self._gather_repo_docs()
        return self._plan(
            f"Existing Dockerfile:\n{dockerfile_content}\n\nApp docs:\n{repo_docs}",
            context="dockerfile",
        )

    def _refine_existing_plan(self, content: str) -> Dict[str, Any]:
        repo_docs = self._gather_repo_docs()
        prompt = (
            f"Review and improve this docker-compose.yml for '{self.app_name}'.\n"
            f"Current docker-compose.yml:\n```yaml\n{content}\n```\n\n"
        )
        if repo_docs:
            prompt += (
                "App documentation (READ CAREFULLY — this tells you the correct "
                "CLI flags, bind options, env vars, and setup steps):\n"
                f"{repo_docs}\n\n"
            )
        prompt += (
            "IMPORTANT RULES:\n"
            "- Keep the existing structure but fix any issues.\n"
            "- Read the app docs to verify correct CLI flags "
            "(e.g. --bind values).\n"
            "- Do NOT change flags/options to values the app doesn't support.\n"
            "- Ensure CLI services have explicit `entrypoint` "
            "for subcommand support.\n"
            "- Add a YAML comment at the top if first-time setup is needed.\n"
            "- Remove env vars the app doesn't actually use.\n\n"
            "Reply with ONLY the fixed YAML inside a ```yaml fenced block. "
            "No explanations, no markdown headings, no extra text."
        )
        
        last_error = None
        for _ in range(10):
            try:
                raw = self.armorer.run(
                    system_prompt=self._build_system_prompt(),
                    user_input=prompt,
                    tools=[],
                    silent=True,
                )
                yaml_content = _extract_yaml(raw)
                if not yaml_content:
                    raise ValueError("Armorer failed to generate a valid docker-compose.yml")
                    
                return {
                    "docker-compose": yaml_content,
                    "use_existing": False,
                }
            except Exception as e:
                last_error = e
                time.sleep(1)
                
        raise ValueError(f"Armorer failed to generate a valid docker-compose.yml: {last_error}")

    def _confirm_execution(self, plan: Dict[str, Any]) -> bool:
        if not self.options.get("confirm", True):
            return True
        console.print()
        console.print(Rule("[bold]Proposed docker-compose.yml[/bold]", style="dim"))
        try:
            syntax = Syntax(
                plan["docker-compose"],
                "yaml",
                theme="monokai",
                line_numbers=True,
                padding=1,
            )
            console.print(syntax)
        except Exception:
            console.print(plan["docker-compose"])
        console.print()
        return Confirm.ask(
            f"Proceed with installation of [bold]{self.app_name}[/bold]?"
        )

    # ── Post-start Health Check & Auto-fix Loop ──────────────────────────────

    def _verify_and_fix(self, max_attempts: int = 10):
        """
        Aggressively monitor and fix container health.
        - Polls for stability (up to 30s)
        - If crash: Grabs logs, asks Armorer for fix, applies fix, retries.
        - Maintains history of failed attempts to avoid loops.
        """
        history = []
        
        for attempt in range(1, max_attempts + 1):
            label = "Health Check"
            
            # 1. Stabilization Loop (Wait for up to 30s for containers to settle)
            #    We check every 2s. If they crash early, we catch it fast.
            stable = False
            start_time = time.time()
            
            with console.status(f"[bold cyan]  ⠿ {label} — Monitoring stability...[/bold cyan]") as status:
                while time.time() - start_time < 30:
                    containers = self._get_containers()
                    
                    if not containers:
                        # No containers found yet? Wait.
                        time.sleep(2)
                        continue
                    
                    # Check for explicit failures (ExitCode != 0)
                    failed = [c for c in containers if c.get("ExitCode", 0) != 0]
                    if failed:
                        status.update("[bold red]  ! Crash detected![/bold red]")
                        time.sleep(1) # Let logs flush
                        break
                    
                    # Check if all critical services are running
                    # Ignore CLI/setup containers that are expected to exit cleanly
                    critical = [
                        c for c in containers 
                        if not (c.get("ExitCode") == 0 and "cli" in (c.get("Service","").lower()))
                    ]
                    
                    if all("running" in (c.get("State", "") or "").lower() for c in critical):
                        # Looks good so far...
                        pass
                    else:
                        # Still starting or restarting...
                        pass
                    
                    time.sleep(2)
                else:
                    # If we exited the loop without breaking, it means we survived 30s
                    stable = True

            if stable:
                # Final verify
                containers = self._get_containers()
                failed = [c for c in containers if c.get("ExitCode", 0) != 0]
                if not failed:
                    _step_done("Health check", "System stable")
                    return

            # 2. Diagnosis & Repair
            console.print(f"  [yellow]⚠  {label} — Unstable. Gathering diagnostics...[/yellow]")
            
            # Fetch deeper logs (100 lines)
            logs = subprocess.run(
                ["docker", "compose", "logs", "--tail", "100"],
                cwd=self.install_dir, capture_output=True, text=True,
            )
            error_logs = (logs.stdout or "") + (logs.stderr or "")

            compose_content = ""
            compose_path = self.install_dir / "docker-compose.yml"
            if compose_path.exists(): compose_content = compose_path.read_text()

            repo_docs = self._gather_repo_docs(max_chars=3000)

            # Get Agentic Fix
            fix = self._get_auto_fix(compose_content, error_logs, repo_docs, history)
            
            if not fix:
                _step_fail(label, "Auto-fixer ran out of ideas.")
                break # Give up if Armorer gives up

            # Apply
            applied = self._apply_fix(fix)
            if not applied:
                _step_fail(label, "Fix application failed.")
                continue # Retry loop might trigger different logic?

            # Record history
            history.append({
                "diagnosis": fix.get("diagnosis"),
                "attempt": attempt
            })

            console.print("  [cyan]↻  Restarting stack with new configuration...[/cyan]")
            subprocess.run(["docker", "compose", "down"], cwd=self.install_dir, capture_output=True)
            subprocess.run(["docker", "compose", "up", "-d"], cwd=self.install_dir, capture_output=True)
            # Loop continues to next attempt...

        # If we fall through here, we failed all attempts
        _step_fail("Installation failed", f"Could not stabilize after {max_attempts} attempts.")
        console.print(Panel(
             "Armorer exhausted all retry attempts. \n"
             "You may need to manually inspect 'docker logs' or edit docker-compose.yml.",
             title="❌ Auto-Recovery Failed", border_style="red"
        ))

    def _get_containers(self) -> list:
        try:
            result = subprocess.run(
                ["docker", "compose", "ps", "--format", "json"],
                cwd=self.install_dir, capture_output=True, text=True,
            )
            containers = []
            for line in (result.stdout or "").splitlines():
                if line.strip():
                    try: 
                        data = json.loads(line)
                        if isinstance(data, list):
                            containers.extend(data)
                        else:
                            containers.append(data)
                    except: pass
            return containers
        except: return []

    def _get_auto_fix(
        self, compose_yml: str, error_logs: str, repo_docs: str, history: list
    ) -> Optional[dict]:
        
        # Gather file structure context
        try:
            file_structure = subprocess.run(
                ["ls", "-R"], cwd=self.install_dir, capture_output=True, text=True
            ).stdout
        except:
            file_structure = "(Unable to list files)"

        prompt = (
            f"Deployment of '{self.app_name}' is FAILING.\n"
            "Your goal is to aggressively debug and fix it. \n\n"
            f"--- docker-compose.yml ---\n```yaml\n{compose_yml}\n```\n\n"
            f"--- Actual File Structure (Use this to fix paths!) ---\n```\n{file_structure}\n```\n\n"
            f"--- Recent Logs/Errors ---\n```\n{error_logs[-4000:]}\n```\n\n"
        )
        if repo_docs:
            prompt += f"--- Docs Context ---\n{repo_docs[:2000]}\n\n"
            
        prompt += (
            "INSTRUCTIONS:\n"
            "1. LITERAL ERROR FIRST: If the error logs contain a specific error (e.g. 'invalid spec', 'no such file', 'port already in use'), you MUST fix that exact problem immediately. Do NOT use exploratory tools if the error is obvious.\n"
            "2. ANALYZE: Compare the error against the File Structure. If a file is missing, use `file_write` to create it.\n"
            "3. VOLUME SPECS: If you see 'invalid spec' for volumes, it means a path is empty. Use literal relative paths like `./data` instead of variables that might be empty.\n"
            "4. KNOWLEDGE CHECK: Use `get_knowledge_topic` to check for app-specific fixes.\n"
            "5. STRATEGY: If build fails due to missing files, switch to using a public image.\n"
            "   - CRITICAL: If you use 'alpine/openclaw', do NOT override the command or entrypoint.\n"
            "6. PERSISTENCE: You have access to your previous attempts in this chat history. LEARN from them. If a previous fix didn't work, DO NOT suggest it again.\n"
            "7. FIX: Respond ONLY with valid JSON:\n"
            '  "diagnosis": "concise reason",\n'
            '  "fix_type": "compose_edit" OR "run_command" OR "skip",\n'
            '  "compose_yml": "full new content" (if compose_edit),\n'
            '  "commands": ["cmd1", "cmd2"] (if run_command),\n'
            '  "service": "service_name" (if run_command)\n'
        )
        try:
            from armorer.agent import shell, file_write
            from armorer.tools.knowledge import search_knowledge, get_knowledge_topic
            
            # Use stateful __call__ to persist conversation
            raw = self.armorer(
                user_input=prompt,
                system_prompt=self._build_system_prompt("Expert debugger", ["troubleshooting", "docker"]),
                tools=[shell, file_write, search_knowledge, get_knowledge_topic]
            )
            
            # DEBUG LOGGING
            console.print(f"[dim]DEBUG: Armorer Raw Response:\n{raw}[/dim]")
            
            fix = _extract_json(raw)
            if fix and fix.get("fix_type"):
                console.print(f"  [cyan]🔍 Diagnosis:[/cyan] {fix.get('diagnosis')}")
                console.print(f"  [cyan]🛠️  Proposed Fix:[/cyan] {fix.get('fix_type')}")
                return fix
            else:
                console.print("[red]❌ Failed to parse valid JSON fix from Armorer response.[/red]")
        except Exception as e:
            console.print(f"[red]❌ Error in auto-fix generation: {e}[/red]")
        return None


    def _apply_fix(self, fix: dict) -> bool:
        fix_type = fix.get("fix_type", "")

        if fix_type == "compose_edit":
            new_yml = fix.get("compose_yml", "")
            if not new_yml or not new_yml.strip():
                console.print("[red]❌ Armorer proposed an empty docker-compose.yml. Ignoring fix.[/red]")
                return False
            clean = _extract_yaml(new_yml) if "```" in new_yml else new_yml
            if not clean or not clean.strip():
                console.print("[red]❌ Failed to extract valid YAML from proposal. Ignoring fix.[/red]")
                return False
            
            compose_path = self.install_dir / "docker-compose.yml"
            compose_path.write_text(clean)
            self._precreate_volume_dirs()
            console.print("  [green]✎  Updated docker-compose.yml[/green]")
            return True

        if fix_type == "run_command":
            service = fix.get("service", "")
            commands = fix.get("commands", [])
            if not service or not commands:
                return False

            compose_path = self.install_dir / "docker-compose.yml"
            if compose_path.exists():
                try:
                    data = yaml.safe_load(compose_path.read_text())
                    services = data.get("services", {})
                    if service not in services:
                        for svc_name in services:
                            if "cli" in svc_name.lower():
                                service = svc_name
                                break
                        else:
                            if services:
                                service = list(services.keys())[0]
                except Exception:
                    pass

            for cmd_str in commands:
                console.print(
                    f"  [cyan]▶  Running:[/cyan] {cmd_str} (via {service})"
                )
                subprocess.run(
                    [
                        "docker", "compose", "run", "--rm", "-T",
                        service, "sh", "-c", cmd_str,
                    ],
                    cwd=self.install_dir,
                    capture_output=True,
                )
            return True

        if fix_type == "skip":
            console.print(
                "  [dim]○  Armorer suggests no fix needed "
                "— may be expected behaviour.[/dim]"
            )
            return False

        return False

    # ── Environment Configuration ────────────────────────────────────────────

    def _maybe_configure_env(self):
        compose_path = self.install_dir / "docker-compose.yml"
        if not compose_path.exists():
            return

        vars_needed = set(
            re.findall(r'\$\{([A-Z_][A-Z0-9_]*)\}', compose_path.read_text())
        )
        if not vars_needed:
            _step_done("Configuring environment", "no env vars required")
            return

        env_path = self.install_dir / ".env"
        if env_path.exists():
            _step_done("Configuring environment", ".env already exists")
            return

        from armorer.config import ConfigManager
        config_manager = ConfigManager()
        
        env_content = [f"# {self.app_name} — Environment Configuration", ""]
        missing_vars = []

        # 1. Try to auto-resolve from Vault
        for var in sorted(vars_needed):
            vault_val = config_manager.find_vault_key(var)
            if vault_val:
                env_content.append(f"{var}={vault_val}")
            else:
                missing_vars.append(var)

        # 2. If non-interactive, just dump empty placeholders for missing
        if not self.options.get("confirm", True):
            for var in missing_vars:
                env_content.append(f"{var}=")
            env_path.write_text("\n".join(env_content) + "\n")
            _step_done("Configuring environment", f"generated template at {env_path}")
            return

        # 3. Interactive: Dashboard for missing variables
        if missing_vars:
            import questionary
            
            # Map of var_name -> current_value
            config_state = {v: "" for v in missing_vars}
            
            console.print(Panel(
                "[bold yellow]🛡️  Configuration Dashboard[/bold yellow]\n"
                "Select a variable to set its value. You can configure as many or as few as you like.\n\n"
                "• [bold cyan]Save & Proceed[/bold cyan]: Writes currently SET values to .env and continues.\n"
                "• [bold cyan]Skip All[/bold cyan]: Continues without writing these missing variables.",
                border_style="yellow",
                expand=False
            ))

            while True:
                console.print()
                table = Table(title=f"Environment Variables: {self.app_name}", border_style="yellow", expand=False)
                table.add_column("Variable", style="bold cyan")
                table.add_column("Status", justify="center")
                table.add_column("Value (Masked)", style="dim")
                
                for var in sorted(missing_vars):
                    val = config_state.get(var, "")
                    status = "[green]SET[/green]" if val else "[red]MISSING[/red]"
                    masked = "*" * len(val) if val else "-"
                    table.add_row(var, status, masked)
                
                console.print(table)
                
                # Build choices for selection
                action_choices = [f"Set {v}" for v in sorted(missing_vars)]
                action_choices.append(Separator())
                action_choices.append("Save & Proceed")
                action_choices.append("Skip All (I'll edit .env later)")

                action = questionary.select(
                    "What would you like to do?",
                    choices=action_choices,
                    style=questionary.Style([('separator', 'fg:#666666 italic')])
                ).ask()

                if not action or "Skip All" in action:
                    # Write placeholders anyway to prevent Docker WARN spam
                    for var in missing_vars:
                        env_content.append(f"{var}=")
                    _step_done("Configuring environment", "skipped (placeholders created to mute warnings)")
                    break
                
                if action == "Save & Proceed":
                    # Update env_content with whatever was set
                    for var, val in config_state.items():
                        env_content.append(f"{var}={val or ''}")
                    break
                
                # Extract variable name from "Set VAR_NAME"
                var_to_set = action.replace("Set ", "")
                val = questionary.text(f"Enter value for {var_to_set}:").ask()
                
                if val:
                    config_state[var_to_set] = val
                    if config_manager.is_secret(var_to_set):
                        if questionary.confirm(f"Save {var_to_set} to vault for future use?", default=True).ask():
                            config_manager.save_to_vault(var_to_set, val, description=f"Saved during {self.app_name} installation")
                else:
                    config_state[var_to_set] = "" # Allow clearing if they change their mind
                
        env_path.write_text("\n".join(env_content) + "\n")
        _step_done("Configuring environment", "configuration finalized")

    # ── Registration ─────────────────────────────────────────────────────────

    def _discover_config_structure(self) -> Dict[str, Any]:
        files = [
            str(f.relative_to(self.install_dir))
            for f in self.install_dir.rglob("*")
            if f.is_file()
        ]
        readme = ""
        if (self.install_dir / "README.md").exists():
            readme = (self.install_dir / "README.md").read_text()[:3000]
        prompt = (
            f"Analyze '{self.app_name}'. Files: {files[:100]}\n"
            f"README: {readme}\n\n"
            "Respond with ONLY a JSON object (no markdown) with these keys:\n"
            '  "env": ".env filename or null",\n'
            '  "main": "main config file path or null",\n'
            '  "monitor_targets": ["list", "of", "file patterns to monitor"]\n'
        )
        try:
            raw = self.armorer.run(
                system_prompt=(
                    "You are a system analyst. "
                    "Output only valid JSON, nothing else."
                ),
                user_input=prompt,
                tools=[],
                silent=True,
            )
            result = _extract_json(raw)
            if result:
                return result
        except Exception:
            pass
        return {"env": ".env", "main": None, "monitor_targets": []}

    def _register(self, is_git: bool = False, run_commands: List[Dict[str, str]] = None):
        discovery = self._discover_config_structure()
        metadata = AppMetadata(
            name=self.app_name,
            install_path=str(self.install_dir),
            description=f"Installed {self.app_name}",
            config_files={
                k: v for k, v in discovery.items() if k in ["env", "main"]
            },
            monitor_targets=discovery.get("monitor_targets", []),
            run_commands=run_commands or [],
        )
        self.registry.add_app(metadata)
        (self.install_dir / ".armorer_monitor.json").write_text(
            json.dumps({"targets": metadata.monitor_targets})
        )
