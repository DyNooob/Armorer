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


def _find_balanced_braces(text: str) -> Optional[str]:
    """Find the outermost balanced { ... } in text, supporting nesting."""
    start = text.find("{")
    if start == -1:
        return None
    depth = 0
    in_string = False
    escape = False
    for i in range(start, len(text)):
        ch = text[i]
        if escape:
            escape = False
            continue
        if ch == "\\":
            escape = True
            continue
        if ch == '"':
            in_string = not in_string
            continue
        if in_string:
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return text[start : i + 1]
    return None


def _repair_json_string(raw: str) -> str:
    """Attempt to fix common LLM JSON quirks.

    Many LLMs emit literal newlines inside JSON string values instead of
    the escape sequence ``\\n``.  This causes ``json.loads`` to fail.
    We walk the string and replace unescaped literal newlines (only those
    that appear *inside* a JSON string value) with ``\\n``.
    """
    out: list[str] = []
    in_string = False
    escape = False
    for ch in raw:
        if escape:
            out.append(ch)
            escape = False
            continue
        if ch == "\\":
            out.append(ch)
            escape = True
            continue
        if ch == '"':
            in_string = not in_string
            out.append(ch)
            continue
        if in_string and ch == "\n":
            out.append("\\n")
            continue
        out.append(ch)
    return "".join(out)


def _extract_json(text: str) -> Optional[dict]:
    """Robustly extract JSON from LLM output.

    Handles fenced code blocks, nested braces, and unescaped newlines.
    """
    # 1️⃣ Try fenced block first
    block = _extract_fenced_block(text, "json")
    candidates = [block] if block else []

    # 2️⃣ Balanced-brace extraction as fallback
    balanced = _find_balanced_braces(text)
    if balanced and balanced != block:
        candidates.append(balanced)

    for candidate in candidates:
        # Try raw parse
        try:
            return json.loads(candidate)
        except json.JSONDecodeError:
            pass
        # Try with newline repair
        try:
            return json.loads(_repair_json_string(candidate))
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

        # Knowledge base for saving learned fixes (A3)
        from armorer.knowledge import KnowledgeBase
        self._kb = KnowledgeBase()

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
        
        # CACHE CHECK: Do we already have this app analyzed?
        existing_meta = self.registry.get_app(repo_name)
        if existing_meta and existing_meta.run_commands and not self.options.get("force_rescan"):
            if not self.options.get("confirm", True) or Confirm.ask(
                f"Armorer found cached analysis for [bold]{repo_name}[/bold]. Reuse it?", 
                default=True
            ):
                # Load plan from existing docker-compose if possible
                compose_file = self.install_dir / "docker-compose.yml"
                if not compose_file.exists(): compose_file = self.install_dir / "docker-compose.yaml"
                
                if compose_file.exists():
                    plan = {
                        "docker-compose": compose_file.read_text(),
                        "run_commands": existing_meta.run_commands,
                        "use_existing": True
                    }
                    _step_done(label, "reusing cached analysis")
                    self._run_post_plan(plan, is_git=True)
                    return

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

        # REALITY CHECK: Verify identified commands actually exist in the container
        run_commands = self._verify_run_commands(plan.get("run_commands", []))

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

    def _verify_run_commands(self, found_commands: List[Dict[str, str]]) -> List[Dict[str, str]]:
        """Verify that Armorer-identified commands actually exist in the container.
        
        If a command fails verification, asks the LLM to discover the correct
        binary name instead of silently dropping it (A6).
        """
        if not found_commands: return []
        
        verified = []
        for cmd_data in found_commands:
            service = cmd_data.get("service")
            command_str = cmd_data.get("command", "")
            if not command_str: continue
            
            cmd_binary = command_str.split()[0]
            
            # Check 1: Does the binary exist?
            check = subprocess.run(
                ["docker", "compose", "run", "--rm", "-T", "--entrypoint", "which", service, cmd_binary],
                cwd=self.install_dir, capture_output=True, text=True
            )
            
            # Check 2: Does it respond to --help? (Stronger check for some images)
            check_help = subprocess.run(
                ["docker", "compose", "run", "--rm", "-T", service, cmd_binary, "--help"],
                cwd=self.install_dir, capture_output=True, text=True
            )
            
            if check.returncode == 0 or check_help.returncode == 0 or "Usage:" in (check_help.stdout or ""):
                verified.append(cmd_data)
            else:
                # A6: Ask the LLM to discover the correct binary
                discovered = self._discover_correct_binary(service, cmd_data)
                if discovered:
                    verified.append(discovered)
        
        return verified

    def _discover_correct_binary(self, service: str, cmd_data: Dict[str, str]) -> Optional[Dict[str, str]]:
        """Use the LLM to discover the correct binary when verification fails (A6)."""
        try:
            # List available binaries in the container
            ls_bin = subprocess.run(
                ["docker", "compose", "run", "--rm", "-T", "--entrypoint", "ls", service, "-F", "/usr/local/bin"],
                cwd=self.install_dir, capture_output=True, text=True
            ).stdout or "(empty)"
            ls_usr = subprocess.run(
                ["docker", "compose", "run", "--rm", "-T", "--entrypoint", "ls", service, "-F", "/usr/bin"],
                cwd=self.install_dir, capture_output=True, text=True
            ).stdout or "(empty)"

            prompt = (
                f"The command '{cmd_data.get('command')}' (label: '{cmd_data.get('label')}') "
                f"for service '{service}' was NOT found in the container.\n\n"
                f"Available binaries in /usr/local/bin:\n{ls_bin}\n\n"
                f"Available binaries in /usr/bin:\n{ls_usr}\n\n"
                "Find the correct binary and respond ONLY with JSON:\n"
                '{"command": "correct-binary args", "label": "description", "service": "service"}\n'
                'If no suitable binary exists, respond with: {"skip": true}'
            )
            raw = self.armorer(
                user_input=prompt,
                system_prompt=self._build_system_prompt("Expert troubleshooter"),
                tools=[]
            )
            fix = _extract_json(raw)
            if fix and not fix.get("skip") and fix.get("command"):
                fix.setdefault("service", service)
                fix.setdefault("label", cmd_data.get("label", "Discovered"))
                console.print(f"  [cyan]↻  Armorer discovered: {fix['command']}[/cyan]")
                return fix
        except Exception:
            pass
        return None

    def _offer_run_menu(self, commands: List[Dict[str, str]]):
        if not commands: return
        
        console.print()
        
        # Identify critical setup commands
        setup_cmds = [
            c for c in commands 
            if any(k in c.get("label", "").lower() for k in ["setup", "onboard", "init", "wizard"])
        ]
        
        if setup_cmds:
            console.print(Panel(
                f"[bold yellow]💡 Recommended Next Step[/bold yellow]\n"
                f"Armorer identified that this agent requires a setup process.\n"
                f"It is highly recommended to run: [bold cyan]{setup_cmds[0].get('label')}[/bold cyan]",
                border_style="yellow", expand=False
            ))
        else:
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
                # to work correctly.
                res = subprocess.run(
                    ["docker", "compose", "run", "--rm", service] + cmd.split(),
                    cwd=self.install_dir, stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr
                )
                
                if res.returncode == 0:
                    break
                
                # Check for user interrupt (Ctrl+C) or SIGKILL
                if res.returncode in (130, 137):
                    console.print("\n[yellow]○ Command interrupted by user.[/yellow]")
                    break
                
                # E1: Re-run with captured stderr to give the agent actual error text
                console.print(f"  [yellow]⚠  Command failed (Exit Code {res.returncode}). Capturing error output...[/yellow]")
                
                capture_res = subprocess.run(
                    ["docker", "compose", "run", "--rm", "-T", service] + cmd.split(),
                    cwd=self.install_dir, capture_output=True, text=True, timeout=30
                )
                captured_error = (
                    (capture_res.stderr or "") + "\n" + (capture_res.stdout or "")
                ).strip() or f"Interactive command failed with exit code {res.returncode}. No captured output."
                
                console.print(f"  [yellow]⚠  Armorer is diagnosing...[/yellow]")
                fix = self._get_auto_fix_for_command(service, cmd, captured_error, history)
                
                if fix and fix.get("fix_type") == "command_edit":
                    cmd = fix.get("new_command", cmd)
                    console.print(f"  [cyan]↻  Armorer adjusted the command. Retrying...[/cyan]")
                    history.append({"diagnosis": fix.get("diagnosis"), "attempt": attempt+1})
                    continue
                elif fix and fix.get("fix_type") == "skip":
                    console.print(f"  [dim]○  Armorer suggests no fix needed — may be expected behaviour.[/dim]")
                    break # Stop retrying, but don't show failure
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
        # Add exploration context: what's inside this container?
        ls_context = subprocess.run(
            ["docker", "compose", "run", "--rm", "-T", "--entrypoint", "ls", service, "-F", "/usr/local/bin"],
            cwd=self.install_dir, capture_output=True, text=True
        ).stdout or "(ls failed)"

        prompt = (
            f"The command '{command}' failed for service '{service}' in app '{self.app_name}'.\n"
            f"ERROR: {error}\n\n"
            f"BINARY DISCOVERY (/usr/local/bin):\n{ls_context}\n\n"
            "INSTRUCTIONS:\n"
            "1. LITERAL ERROR: If the error says 'MODULE_NOT_FOUND', it means the image's default entrypoint (e.g. node) is trying to run your command as a script. You likely need to change the 'entrypoint' in docker-compose.yml to the actual binary.\n"
            "2. KNOWLEDGE CHECK: Use `get_knowledge_topic` to see the MANDATORY configuration for this app.\n"
            "3. EXPLORE: If binaries aren't where you expect, use the `shell` tool to run `docker run --rm <image_name> ls -F /` to find them.\n"
            "4. PERSISTENCE: You have your previous attempts in history. LEARN from them. Do NOT suggest the same fix twice.\n"
            "5. FIX: Respond ONLY with JSON:\n"
            '  "diagnosis": "why it failed",\n'
            '  "fix_type": "command_edit" OR "compose_edit" OR "skip",\n'
            '  "new_command": "the corrected command string" (if command_edit),\n'
            '  "compose_yml": "full content" (if compose_edit)\n'
        )
        try:
            from armorer.agent import shell
            from armorer.tools.knowledge import get_knowledge_topic
            
            raw = self.armorer(
                user_input=prompt,
                system_prompt=self._build_system_prompt("Expert troubleshooter"),
                tools=[shell, get_knowledge_topic]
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

        for attempt in range(1, max_attempts + 1):
            # 0. Pre-Flight Config Check (Catch syntax/variable errors early)
            config_check = subprocess.run(
                ["docker", "compose", "config"], 
                cwd=self.install_dir, capture_output=True, text=True
            )
            if config_check.returncode != 0:
                console.print(f"  [yellow]⚠  Configuration invalid. Armorer is fixing...[/yellow]")
                # Force focus on the config error
                self._diagnose_and_repair(
                    f"CRITICAL: 'docker compose config' failed. You MUST fix the YAML syntax or variables.\n\nERROR:\n{config_check.stderr}\n{config_check.stdout}", 
                    history
                )
                continue

            # 1. Attempt Deployment
            console.print(f"\n[bold cyan]  ⠿ {label} — Launching...[/bold cyan]")
            
            # Use Popen to stream output line-by-line for transparency
            process = subprocess.Popen(
                ["docker", "compose", "up", "-d", "--build", "--remove-orphans"],
                cwd=self.install_dir, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True
            )
            
            output_buffer = []
            for line in process.stdout:
                line_text = line.strip()
                output_buffer.append(line_text)
                console.print(f"    [dim]{line_text}[/dim]")
            
            process.wait()
            
            if process.returncode != 0:
                # VISION FIX: Capture everything, putting stderr FIRST
                full_capture = subprocess.run(
                    ["docker", "compose", "up", "-d"], 
                    cwd=self.install_dir, capture_output=True, text=True
                )
                # Prepend stderr so it's the first thing the LLM sees
                error_context = (full_capture.stderr or "") + "\n" + (full_capture.stdout or "") + "\n" + "\n".join(output_buffer)
                
                console.print(f"  [yellow]⚠  {label} — Deployment failed. Investigating...[/yellow]")
                self._diagnose_and_repair(error_context, history)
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
                        lr = subprocess.run(
                            ["docker", "logs", "--tail", "100", failed_name],
                            capture_output=True, text=True
                        )
                        logs = (lr.stderr or "") + "\n" + (lr.stdout or "")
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
        """Agentic debugger. Uses shell, write, KB, grounding search, and log reader."""
        compose_path = self.install_dir / "docker-compose.yml"
        compose_content = compose_path.read_text()
        repo_docs = self._gather_repo_docs(max_chars=3000)
        
        # Get actual filesystem view and system status
        fs_view = subprocess.run(["ls", "-R"], cwd=self.install_dir, capture_output=True, text=True).stdout
        sys_context = subprocess.run(["docker", "ps", "-a"], capture_output=True, text=True).stdout
        config_check = subprocess.run(["docker", "compose", "config"], cwd=self.install_dir, capture_output=True, text=True).stderr
        
        # VISION FIX: Fetch logs for any container that isn't running healthy
        container_logs = ""
        try:
            ps_json = subprocess.run(
                ["docker", "compose", "ps", "-a", "--format", "json"], 
                cwd=self.install_dir, capture_output=True, text=True
            ).stdout
            for line in ps_json.splitlines():
                try:
                    c = json.loads(line)
                    if c.get("State") != "running" or c.get("Health") == "unhealthy":
                        name = c.get("Name")
                        lr = subprocess.run(
                            ["docker", "logs", "--tail", "80", name], 
                            capture_output=True, text=True
                        )
                        logs = (lr.stderr or "") + "\n" + (lr.stdout or "")
                        container_logs += f"\n--- LOGS FOR {name} (stderr+stdout) ---\n{logs}\n"
                except: pass
        except: pass

        full_error = (
            f"ERROR CONTEXT:\n{error_context}\n\n"
            f"DOCKER CONFIG ERROR (stderr):\n{config_check}\n\n"
            f"CRASHED CONTAINER LOGS:\n{container_logs}\n\n"
            f"FILESYSTEM:\n{fs_view}\n\n"
            f"SYSTEM DOCKER STATUS:\n{sys_context}"
        )

        fix = self._get_auto_fix(compose_content, full_error, repo_docs, history)
        
        if fix and fix.get("fix_type") == "skip":
            # Count consecutive skips to detect stuck loops
            consecutive_skips = sum(1 for h in reversed(history) if h.get("fix_type") == "skip")
            
            if consecutive_skips >= 1:
                # Force-gather docker logs for all services and retry with enriched context
                console.print("  [yellow]⚠  Agent is stuck. Force-gathering container logs...[/yellow]")
                forced_logs = ""
                try:
                    ps_out = subprocess.run(
                        ["docker", "compose", "ps", "-a", "--format", "json"],
                        cwd=self.install_dir, capture_output=True, text=True
                    ).stdout
                    for line in ps_out.splitlines():
                        try:
                            c = json.loads(line)
                            name = c.get("Name", "")
                            if name:
                                lr = subprocess.run(
                                    ["docker", "logs", "--tail", "100", name],
                                    capture_output=True, text=True
                                )
                                forced_logs += f"\n--- FULL LOGS FOR {name} ---\n"
                                forced_logs += (lr.stderr or "") + "\n" + (lr.stdout or "") + "\n"
                        except Exception:
                            pass
                except Exception:
                    pass
                
                if forced_logs.strip():
                    # Retry with the forced logs injected as extra context
                    enriched_error = full_error + f"\n\nFORCE-GATHERED CONTAINER LOGS:\n{forced_logs}"
                    fix = self._get_auto_fix(compose_content, enriched_error, repo_docs, history)
            
            # If still skip, record it and give up this attempt
            if fix and fix.get("fix_type") == "skip":
                history.append({"diagnosis": fix.get("diagnosis", "skip"), "fix_type": "skip"})
                console.print(
                    "  [dim]○  Armorer suggests no fix needed "
                    "— may be expected behaviour.[/dim]"
                )
                return False
        
        if fix and self._apply_fix(fix):
            diagnosis = fix.get("diagnosis", "")
            history.append({"diagnosis": diagnosis, "fix_type": fix.get("fix_type", "")})
            console.print(f"  [cyan]↻  Fix applied: {diagnosis}. Retrying...[/cyan]")
            
            # A3: Feed the fix result back into the agent's conversation
            try:
                self.armorer(
                    user_input=(
                        f"I applied your fix: {diagnosis}\n"
                        "The system is restarting now. If the next attempt fails, "
                        "you will see the new error. Build on this context."
                    ),
                    system_prompt=self._build_system_prompt("Expert debugger", ["troubleshooting", "docker"]),
                )
            except Exception:
                pass
            
            # A3: Save successful fix pattern to knowledge base
            if hasattr(self, '_kb'):
                self._kb.save_fix(
                    error_pattern=full_error[:200],
                    diagnosis=diagnosis,
                    fix=fix.get("fix_type", "unknown")
                )
            
            return True
        
        return False

    # ── Internal helpers ─────────────────────────────────────────────────────

    def _prepare_files(self, plan: Dict[str, Any]):
        self.install_dir.mkdir(parents=True, exist_ok=True)
        if not plan.get("use_existing"):
            (self.install_dir / "docker-compose.yml").write_text(plan["docker-compose"])
        self._precreate_volume_dirs()

    def _precreate_volume_dirs(self):
        """Ensure host directories for volumes exist and have correct permissions."""
        compose_path = self.install_dir / "docker-compose.yml"
        if not compose_path.exists():
            return
        try:
            compose_data = yaml.safe_load(compose_path.read_text())
            for svc in (compose_data or {}).get("services", {}).values():
                for vol in svc.get("volumes", []):
                    host_part = None
                    if isinstance(vol, str):
                        parts = vol.split(":")
                        if len(parts) >= 2:
                            host_part = parts[0].strip()
                    elif isinstance(vol, dict):
                        host_part = vol.get("source")

                    if host_part:
                        # Resolve variables if any
                        resolved = re.sub(r'\$\{[^:}]+:-([^}]+)\}', r'\1', host_part)
                        if resolved.startswith("./") or resolved.startswith("../"):
                            dir_path = (self.install_dir / resolved).resolve()
                            if not dir_path.exists():
                                dir_path.mkdir(parents=True, exist_ok=True)
                            
                            # CRITICAL: Ensure the directory is writable by the container user
                            try:
                                os.chmod(dir_path, 0o777)
                            except: pass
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
        
        # Always inject core Docker knowledge directly into the prompt
        from armorer.knowledge import KnowledgeBase
        docker_knowledge = self._kb.get("docker")
        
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
            f"## DOCKER BEST PRACTICES (ALWAYS FOLLOW)\n{docker_knowledge}\n\n"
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
            f"Generate a secure deployment plan for '{self.app_name}'.\n"
            f"Research: {research_summary}\n\n"
        )
        if repo_docs:
            prompt += (
                "App documentation (READ CAREFULLY for entrypoints, CLI flags, "
                "setup steps, env vars):\n"
                f"{repo_docs}\n\n"
            )
        prompt += (
            "IMPORTANT RULES:\n"
            "- IMAGE VALIDATION: Before deciding on an image, use the `shell` tool to run `docker search <image_name>`.\n"
            "- ENTRYPOINTS: Identify all useful CLI commands (setup, onboard, migrate, etc) and which service they belong to.\n"
            "- MINIMAL INTERFERENCE: If using a public image, TRUST its default `entrypoint` and `command`.\n"
            "- NO EMPTY OUTPUT: You must provide a full, valid YAML file.\n\n"
            "Reply ONLY with a JSON object:\n"
            '  "docker-compose": "the full YAML content",\n'
            '  "run_commands": [ {"label": "Friendly Name", "service": "service_name", "command": "cmd_string"} ]\n'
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
                data = _extract_json(raw)
                if not data or not data.get("docker-compose"):
                    raise ValueError("Armorer failed to generate a valid deployment plan")
                    
                return data
            except Exception as e:
                last_error = e
                time.sleep(1)
                
        raise ValueError(f"Armorer failed to generate a valid plan: {last_error}")

    def _refine_existing_plan(self, content: str) -> Dict[str, Any]:
        repo_docs = self._gather_repo_docs()
        prompt = (
            f"Review and improve this deployment for '{self.app_name}'.\n"
            f"Current docker-compose.yml:\n```yaml\n{content}\n```\n\n"
        )
        if repo_docs:
            prompt += (
                "App documentation (READ CAREFULLY for entrypoints and setup steps):\n"
                f"{repo_docs}\n\n"
            )
        prompt += (
            "INSTRUCTIONS:\n"
            "- Fix any issues in the YAML.\n"
            "- Identify all useful CLI commands (setup, onboard, etc) from the docs.\n"
            "Reply ONLY with a JSON object:\n"
            '  "docker-compose": "the updated YAML content",\n'
            '  "run_commands": [ {"label": "Friendly Name", "service": "service_name", "command": "cmd_string"} ]\n'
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
                data = _extract_json(raw)
                if not data or not data.get("docker-compose"):
                    raise ValueError("Armorer failed to refine the deployment plan")
                    
                data["use_existing"] = False
                return data
            except Exception as e:
                last_error = e
                time.sleep(1)
                
        raise ValueError(f"Armorer failed to refine the plan: {last_error}")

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
        
        # Format history for Armorer (explicit memory)
        history_text = ""
        if history:
            history_text = "PREVIOUS ATTEMPTS (DO NOT REPEAT THE SAME FIX):\n"
            for i, h in enumerate(history, 1):
                ftype = h.get('fix_type', 'unknown')
                diag = h.get('diagnosis', '?')
                history_text += f"  Attempt {i} [{ftype}]: {diag}\n"

        # Gather file structure context
        try:
            file_structure = subprocess.run(
                ["ls", "-R"], cwd=self.install_dir, capture_output=True, text=True
            ).stdout
        except:
            file_structure = "(Unable to list files)"

        # E4: Store full logs and provide head+tail summary + read_logs tool
        from armorer.tools.log_reader import store_log, get_log_summary, read_logs, clear_log
        log_session_id = store_log(error_logs)
        log_summary = get_log_summary(log_session_id, head=40, tail=40)

        prompt = (
            f"Deployment of '{self.app_name}' has DEFINITELY FAILED.\n"
            "Even if you think the logs look clean, the system reported a non-zero exit code. \n\n"
            f"--- docker-compose.yml ---\n```yaml\n{compose_yml}\n```\n\n"
            f"--- Actual File Structure ---\n```\n{file_structure}\n```\n\n"
            f"--- LOGS SUMMARY (session: {log_session_id}) ---\n```\n{log_summary}\n```\n"
            f"NOTE: Use the `read_logs` tool with session_id='{log_session_id}' to navigate the full log "
            f"if the summary above is not enough. You can read any batch of lines.\n\n"
            f"{history_text}\n\n"
        )
        if repo_docs:
            prompt += f"--- Docs Context ---\n{repo_docs[:2000]}\n\n"
            
        prompt += (
            "WORKFLOW (follow in order):\n"
            "STEP 1 — INVESTIGATE: Before proposing any fix, you MUST use your tools to gather information.\n"
            "  - Use `shell` to run `docker logs --tail 100 <container_name>` to see the actual error.\n"
            "  - Use `read_logs` to navigate the log summary if it's incomplete.\n"
            "  - Use `shell` to run `docker inspect <container_name>` if you need config details.\n"
            "  - If unfamiliar with the error, use `google_search` to research it.\n"
            "  DO NOT skip this step. DO NOT return 'skip' without investigating first.\n\n"
            "STEP 2 — DIAGNOSE: Based on what you found:\n"
            "  - QUOTE THE ERROR: Copy the exact error message from the logs.\n"
            "  - If 'invalid spec' or 'empty section between colons': replace ${VAR} with literal paths like './data'.\n"
            "  - If YAML parse error: fix the YAML (never use 'run_command' for parse errors).\n"
            "  - If a file is missing: use `file_write` to create it.\n"
            "  - PERSISTENCE: Do NOT suggest the same fix as a previous attempt.\n\n"
            "STEP 3 — FIX: After investigating, respond with valid JSON:\n"
            '{\n'
            '  "diagnosis": "QUOTE THE ERROR: then explain the fix",\n'
            '  "fix_type": "compose_edit" | "run_command" | "skip",\n'
            '  "compose_yml": "full new content (if compose_edit)",\n'
            '  "commands": ["cmd1"] , "service": "svc" (if run_command)\n'
            '}\n'
            'IMPORTANT: "skip" is ONLY acceptable if you investigated with tools and confirmed '
            'there is genuinely no fix needed. Never skip without investigating first.\n'
        )
        try:
            from armorer.agent import shell, file_write
            from armorer.tools.knowledge import search_knowledge, get_knowledge_topic
            from armorer.tools.grounding import google_search, is_available as grounding_available
            
            # A4: google_search only when a Gemini key is configured
            repair_tools = [shell, file_write, search_knowledge, get_knowledge_topic, read_logs]
            if grounding_available():
                repair_tools.append(google_search)
            
            raw = self.armorer(
                user_input=prompt,
                system_prompt=self._build_system_prompt("Expert debugger", ["troubleshooting", "docker", "error_patterns"]),
                tools=repair_tools
            )
            
            # Quiet status — full response is logged to file below
            console.print(f"  [dim]  ℹ  Armorer response received ({len(raw)} chars). Parsing fix...[/dim]")
            
            # Silent logging to file remains
            log_path = Path.home() / ".armorer" / "diagnostics.log"
            log_path.parent.mkdir(parents=True, exist_ok=True)
            with open(log_path, "a") as f:
                f.write(f"\n--- {time.ctime()} ---\n{raw}\n")
            
            fix = _extract_json(raw)
            if fix and fix.get("fix_type"):
                return fix
            else:
                console.print("[red]❌ Failed to parse valid JSON fix from Armorer response.[/red]")
        except Exception as e:
            # E6: Log full stack trace instead of just the message
            import traceback
            tb = traceback.format_exc()
            console.print(f"[red]❌ Error in auto-fix generation: {e}[/red]")
            log_path = Path.home() / ".armorer" / "diagnostics.log"
            log_path.parent.mkdir(parents=True, exist_ok=True)
            with open(log_path, "a") as f:
                f.write(f"\n--- EXCEPTION {time.ctime()} ---\n{tb}\n")
        finally:
            # Clean up the log store
            clear_log(log_session_id)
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
            # Skip is now handled in _diagnose_and_repair with loop-breaking logic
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
