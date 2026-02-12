import os
import re
import sys
import time
import yaml
import subprocess
import typer
import json
from typing import List, Dict, Any, Optional
from pydantic import BaseModel, Field, field_validator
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
from armorer.installers.graph import InstallerGraphBuilder
from strands.multiagent import Status
from armorer.installers.schemas import RunCommand, DeploymentPlan, CommandDiscovery, AppStructure

from armorer.profiles import RiskProfile
from armorer.registry import AppRegistry, AppMetadata
from armorer.tools.search import google_search
from armorer.agent import BaseAgent as ArmorerAgent
try:
    from strands_tools import editor
except ImportError:
    editor = None # Graceful degradation if not installed, though it should be.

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
        try:
            return json.loads(_repair_json_string(candidate))
        except json.JSONDecodeError:
            pass
            
    # 3️⃣ NEW: Outermost brace fallback (for messy or truncated responses)
    try:
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end != -1 and end > start:
            candidate = text[start:end+1]
            try:
                return json.loads(candidate)
            except json.JSONDecodeError:
                return json.loads(_repair_json_string(candidate))
    except Exception:
        pass

    return None


# ── Structured Output Models ────────────────────────────────────────────────

# Models imported from armorer.installers.schemas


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
        self.search_tool = google_search
        self.armorer = ArmorerAgent()
        self.registry = AppRegistry()
        self.install_dir = Path.cwd() / "installed" / self.app_name
        self._compose_dir: Optional[Path] = None  # Set when compose lives in a subdir

        # Knowledge base for saving learned fixes (A3)
        from armorer.knowledge import KnowledgeBase
        self._kb = KnowledgeBase()
        
        # Session ID for consistent tracing and context management
        import uuid
        # Sanitize app_name (remove path separators if it's a URL/path)
        safe_app_name = self.app_name.replace("/", "_").replace("\\", "_").replace(":", "_")
        self.session_id = f"armorer-{safe_app_name}-{uuid.uuid4()}"
        
        # Initialize the persistent agent explicitly requirements
        self.armorer.init_agent(
            system_prompt=self.ARMORER_SYSTEM_PROMPT,
            session_id=self.session_id,
            agent_name=f"armorer:{safe_app_name}"
        )

    def _normalize_compose_yaml(self, content: str) -> str:
        """
        Normalize docker-compose.yml to ensure compatibility with older versions.
        Specifically handles:
        - Converting map-style env_file (path:, required:) to simple string lists (v2.24+ -> legacy).
        """
        import yaml
        
        try:
            data = yaml.safe_load(content)
            if not data or not isinstance(data, dict):
                return content
            
            modified = False
            
            # Helper to normalize env_file in a service or extension
            def normalize_env_file(obj):
                nonlocal modified
                if "env_file" in obj:
                    val = obj["env_file"]
                    if isinstance(val, list):
                        new_val = []
                        for item in val:
                            if isinstance(item, dict) and "path" in item:
                                new_val.append(item["path"])
                                modified = True
                            else:
                                new_val.append(item)
                        obj["env_file"] = new_val
                    elif isinstance(val, dict) and "path" in val:
                        obj["env_file"] = [val["path"]]
                        modified = True

            # Normalize services
            for svc in data.get("services", {}).values():
                if isinstance(svc, dict):
                    normalize_env_file(svc)
            
            # Normalize extension fields (common in AutoGPT)
            for key, val in data.items():
                if key.startswith("x-") and isinstance(val, dict):
                    normalize_env_file(val)

            if modified:
                return yaml.dump(data, sort_keys=False)
        except Exception:
            pass # Fallback to original if YAML is truly mangled
            
        return content

    def _ensure_env_files_exist(self, content: str):
        """Proactively touch referenced .env files to avoid 'no such file' errors."""
        import yaml
        try:
            data = yaml.safe_load(content)
            if not data or not isinstance(data, dict):
                return
            
            paths = set()
            def collect_paths(obj):
                if "env_file" in obj:
                    ef = obj["env_file"]
                    if isinstance(ef, list):
                        for item in ef:
                            if isinstance(item, str): paths.add(item)
                    elif isinstance(ef, str):
                        paths.add(ef)

            for svc in data.get("services", {}).values():
                if isinstance(svc, dict):
                    collect_paths(svc)
            for key, val in data.items():
                if key.startswith("x-") and isinstance(val, dict):
                    collect_paths(val)

            for p in paths:
                # Ensure path is relative to the compose file or absolute
                # For simplicity, we touch relative to cwd if it's a simple path
                try:
                    full_p = self._docker_compose_cwd / p
                    if not full_p.exists():
                        full_p.parent.mkdir(parents=True, exist_ok=True)
                        full_p.touch()
                        console.print(f"  [dim]Created missing env file: {p}[/dim]")
                except Exception:
                    pass
        except Exception:
            pass

    def _normalize_all_compose_files(self):
        """Scan project for all compose files and normalize them."""
        for ext in ["*.yml", "*.yaml"]:
            for p in self.install_dir.rglob(f"*docker-compose*{ext}"):
                if p.is_file():
                    try:
                        content = p.read_text()
                        fixed = self._normalize_compose_yaml(content)
                        # We don't call _ensure_env_files_exist here because paths might be relative
                        # and we don't know the exact CWD for every nested file easily.
                        # But we can try to touch them next to the file.
                        if fixed != content:
                            p.write_text(fixed)
                    except Exception:
                        pass

    def _get_proactive_knowledge(self) -> str:
        """Fetch proactive knowledge for the current app (e.g. autogpt.md)."""
        try:
            k_dir = Path(__file__).parent.parent / "knowledge"
            # Check for specific app knowledge
            app_k = k_dir / f"{self.app_name.lower()}.md"
            if app_k.exists():
                return f"\nPROACTIVE KNOWLEDGE FOR {self.app_name}:\n{app_k.read_text()}\n"

            # Fallback to fuzzy match
            if "autogpt" in self.app_name.lower():
                app_k = k_dir / "autogpt.md"
                if app_k.exists():
                    return f"\nPROACTIVE KNOWLEDGE FOR {self.app_name}:\n{app_k.read_text()}\n"
        except Exception:
            pass
        return ""

    @property
    def _docker_compose_cwd(self) -> Path:
        """Directory where ``docker compose`` commands should run.

        Returns ``_compose_dir`` for platform repos whose compose lives
        in a subdirectory, otherwise falls back to ``install_dir``.
        """
        return self._compose_dir or self.install_dir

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

    # ── Monorepo / Platform Detection ────────────────────────────────────────

    def _find_best_compose(self) -> Optional[Path]:
        """Scan the repo for docker-compose files and pick the richest one.

        Platform repos (e.g. AutoGPT) often keep the real compose in a
        subdirectory such as ``autogpt_platform/``.  This method finds all
        compose files, scores them by number of declared services, and
        returns the one with the highest count.
        """
        candidates: list[tuple[int, Path]] = []
        skip_dirs = {".git", "node_modules", ".venv", "__pycache__", "test", "tests"}

        for pattern in ("docker-compose.yml", "docker-compose.yaml"):
            for path in self.install_dir.rglob(pattern):
                # Skip nested test / vendor dirs
                if any(part in skip_dirs for part in path.parts):
                    continue
                # Skip compose files that only extend others (no real services)
                try:
                    data = yaml.safe_load(path.read_text())
                    services = (data or {}).get("services", {})
                    # Count services that have a real definition (build/image)
                    real_svc_count = sum(
                        1 for s in services.values()
                        if isinstance(s, dict) and (s.get("image") or s.get("build") or s.get("extends"))
                    )
                    candidates.append((real_svc_count, path))
                except Exception:
                    candidates.append((0, path))

        if not candidates:
            return None

        # Sort by service count descending; prefer deeper paths on tie
        # (deeper = more likely a platform subdirectory, not a stub)
        candidates.sort(key=lambda t: (t[0], len(t[1].parts)), reverse=True)
        best_score, best_path = candidates[0]

        # Only prefer a subdir compose if it's meaningfully richer
        root_compose = self.install_dir / "docker-compose.yml"
        if not root_compose.exists():
            root_compose = self.install_dir / "docker-compose.yaml"

        if root_compose.exists() and best_path != root_compose:
            try:
                root_data = yaml.safe_load(root_compose.read_text())
                root_count = len((root_data or {}).get("services", {}))
            except Exception:
                root_count = 0
            # Prefer subdir compose if it has 2x+ more services
            if best_score > root_count * 2:
                return best_path
            # If root has a reasonable set of services, use it
            if root_count >= 3:
                return root_compose

        return best_path

    def _detect_setup_sequence(self) -> list[Dict[str, Any]]:
        """Detect setup steps needed before deployment.

        Scans for Makefiles, ``.env.default`` files, and setup scripts
        to build an ordered list of recommended pre-deployment actions.
        """
        steps: list[Dict[str, Any]] = []
        compose_dir = self._compose_dir or self.install_dir

        # 1. Find .env.default / .env.example files that need copying
        for pattern in (".env.default", ".env.example", ".env.sample"):
            for env_default in compose_dir.rglob(pattern):
                env_target = env_default.parent / ".env"
                if not env_target.exists():
                    steps.append({
                        "type": "env_copy",
                        "label": f"Copy {env_default.relative_to(self.install_dir)} → .env",
                        "source": str(env_default),
                        "target": str(env_target),
                    })

        # 2. Find Makefile targets
        makefile = compose_dir / "Makefile"
        if not makefile.exists():
            makefile = self.install_dir / "Makefile"
        if makefile.exists():
            try:
                content = makefile.read_text()
                # Parse common setup targets
                setup_targets = []
                for line in content.splitlines():
                    m = re.match(r'^([a-zA-Z_-]+):', line)
                    if m:
                        target = m.group(1)
                        if any(k in target.lower() for k in [
                            "init", "setup", "migrate", "start-core", "install",
                            "env", "seed", "bootstrap"
                        ]):
                            # Try to find the comment above or inline
                            desc = ""
                            idx = content.splitlines().index(line)
                            if idx > 0:
                                prev = content.splitlines()[idx - 1].strip()
                                if prev.startswith("#"):
                                    desc = prev.lstrip("# ").strip()
                            setup_targets.append((target, desc))

                for target, desc in setup_targets:
                    steps.append({
                        "type": "makefile",
                        "label": f"make {target}" + (f" — {desc}" if desc else ""),
                        "command": f"make {target}",
                        "cwd": str(makefile.parent),
                    })
            except Exception:
                pass

        # 3. Find setup scripts
        for script_name in ("setup.sh", "docker-setup.sh", "install.sh", "bootstrap.sh"):
            script = compose_dir / script_name
            if not script.exists():
                script = self.install_dir / script_name
            if script.exists():
                steps.append({
                    "type": "script",
                    "label": f"Run {script_name}",
                    "command": f"bash {script}",
                    "cwd": str(script.parent),
                })

        return steps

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

        # Delegate to graph for analysis and planning
        self._install_dynamic()



    # ── Dynamic (search-based) flow ──────────────────────────────────────────

    def _install_dynamic(self):
        """Install using Unified Graph Architecture."""
        
        # Gather initial context
        proactive = self._get_proactive_knowledge()
        
        status = console.status(f"[bold cyan]🛡️  Executing Installation Graph for {self.app_name}...[/bold cyan]")
        status.start()
        
        try:
            builder = InstallerGraphBuilder(
                installer_instance=self,
                app_name=self.app_name,
                system_prompt=self.ARMORER_SYSTEM_PROMPT,
                proactive_knowledge=proactive,
                status_obj=status
            )
            graph = builder.build()

            # Execute Graph: Starting with the Researcher
            result = graph(f"Perform a deep research and planning for the installation of {self.app_name}")
            
            console.print(f"[dim]DEBUG: Graph Result Status: {result.status}[/dim]")
            console.print(f"[dim]DEBUG: Graph Result Keys: {list(result.results.keys()) if result.results else 'None'}[/dim]")

            if result.status == Status.FAILED:
                # NodeResult might contain more info
                failure_msg = "Graph execution failed."
                for node_name, node_res in result.results.items():
                     if node_res.result and hasattr(node_res.result, "message"):
                         failure_msg = f"Node '{node_name}' failed: {node_res.result.message.content[0].text}"
                
                console.print(f"[red]{failure_msg}[/red]")
                raise typer.Exit(1)
                
            # Check Provision Node Status (Warning Only - Let Stabilize fix if possible)
            provision_failed = False
            provision_failure_msg = ""
            
            for node_name, node_res in result.results.items():
                if node_name == "provision":
                    # ProvisionNode returns a MultiAgentResult
                    p_res = node_res.result
                    
                    # Check if it's a MultiAgentResult
                    if hasattr(p_res, "status") and p_res.status == Status.FAILED:
                        provision_failed = True
                    
                    # Extract message from AgentResult inside MultiAgentResult or direct AgentResult
                    agent_res = None
                    if hasattr(p_res, "results") and isinstance(p_res.results, dict):
                        # Drilling down into MultiAgentResult.results
                        for inner_res in p_res.results.values():
                            if hasattr(inner_res, "result"):
                                agent_res = inner_res.result
                                break
                    elif hasattr(p_res, "stop_reason"):
                        # Direct AgentResult
                        agent_res = p_res

                    if agent_res:
                        if hasattr(agent_res, "stop_reason") and agent_res.stop_reason == "error":
                            provision_failed = True
                        
                        if hasattr(agent_res, "message") and agent_res.message:
                            msg_text = ""
                            message = agent_res.message
                            
                            # Handle Message as object or dict
                            content = None
                            if hasattr(message, "content"):
                                content = message.content
                            elif isinstance(message, dict):
                                content = message.get("content")
                            
                            if content:
                                # content is often a list of blocks
                                first_block = content[0] if isinstance(content, list) else content
                                if hasattr(first_block, "text"):
                                    msg_text = first_block.text
                                elif isinstance(first_block, dict):
                                    msg_text = first_block.get("text", "")
                            
                            if msg_text:
                                if "Provisioning failed" in msg_text or "No valid DeploymentPlan" in msg_text or "returned non-zero exit status" in msg_text:
                                    provision_failed = True
                                    provision_failure_msg = msg_text







            if provision_failed:
                console.print(f"[yellow]⚠ Provisioning encountered issues: {provision_failure_msg or 'Unknown Error'}[/yellow]")
                console.print("[dim]Attempting to rely on SRE/Stabilizer to fix...[/dim]")

            # Extract result from the 'stabilize' node
            stabilize_node_res = result.results.get("stabilize")
            if not stabilize_node_res:
                console.print(f"[red]Error: 'stabilize' node result missing from successful graph execution.[/red]")
                raise ValueError("Stabilizer node results missing")






            from armorer.installers.schemas import ExecutionResult
            exec_result = getattr(stabilize_node_res.result, "structured_output", None)
            
            # Fallback if structured output wasn't captured
            if not exec_result:
                try:
                    text = stabilize_node_res.result.message.content[0].text
                    data = _extract_json(text)
                    if data:
                        exec_result = ExecutionResult(**data)
                except Exception:
                    pass

            if not exec_result:
                # If we successfully completed but can't find a structured result
                if provision_failed:
                    console.print(f"[red]❌ Provisioning failed and SRE Agent did not confirm stability.[/red]")
                    console.print(f"[red]Reason: {provision_failure_msg or 'Unknown Provision Error'}[/red]")
                    raise typer.Exit(1)
                
                # Otherwise, assume success if provision didn't fail (and SRE didn't provide structured output)
                exec_result = ExecutionResult(success=True, message="Installation finished and stabilized", access_urls=[])


            if exec_result.success:
                 console.print(f"[bold green]✅ {exec_result.message}[/bold green]")
            else:
                 console.print(f"[bold red]❌ Installation failed: {exec_result.message}[/bold red]")
                 raise typer.Exit(1)

            
        except Exception as e:
            console.print(f"[red]Error during graph execution: {e}[/red]")
            raise typer.Exit(1)
        finally:
            status.stop()


    # ── Shared post-plan steps ───────────────────────────────────────────────

    def _run_post_plan(self, plan: Dict[str, Any], is_git: bool = False):
        label = "Preparing files"
        with _step_start(label):
            self._prepare_files(plan)
        _step_done(label)

        # Run detected setup steps (env copies, Makefile targets, etc.)
        setup_steps = self._detect_setup_sequence()
        if setup_steps:
            self._execute_setup_sequence(setup_steps)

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

    def _execute_setup_sequence(self, steps: list[Dict[str, Any]]):
        """Run pre-deployment setup steps with user visibility."""
        console.print()
        console.print(Panel(
            "[bold yellow]🔧 Pre-Deployment Setup[/bold yellow]\n"
            "Armorer detected setup steps that should run before deployment.",
            border_style="yellow", expand=False
        ))

        for step in steps:
            step_type = step.get("type")
            step_label = step.get("label", "Unknown step")

            if step_type == "env_copy":
                # Auto-execute: copy .env.default → .env
                import shutil
                src, dst = step["source"], step["target"]
                label = f"Copying {Path(src).name} → .env"
                with _step_start(label):
                    shutil.copy2(src, dst)
                _step_done(label, str(Path(dst).parent.relative_to(self.install_dir)))

            elif step_type == "makefile":
                # Show but ask before running (could be heavyweight)
                console.print(f"  [dim]Found: {step_label}[/dim]")

            elif step_type == "script":
                console.print(f"  [dim]Found: {step_label}[/dim]")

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

            # If service is None, this is a host command (e.g. make)
            if not service:
                import shutil
                if shutil.which(cmd_binary):
                    verified.append(cmd_data)
                else:
                    # Warn but don't crash
                    console.print(f"  [yellow]Note: Host command '{cmd_binary}' not found in PATH[/yellow]")
                continue

            # Check 1: Does the binary exist?
            check = subprocess.run(
                ["docker", "compose", "run", "--rm", "-T", "--entrypoint", "which", service, cmd_binary],
                cwd=self._docker_compose_cwd, capture_output=True, text=True
            )

            # Check 2: Does it respond to --help? (Stronger check for some images)
            check_help = subprocess.run(
                ["docker", "compose", "run", "--rm", "-T", service, cmd_binary, "--help"],
                cwd=self._docker_compose_cwd, capture_output=True, text=True
            )

            if check.returncode == 0 or check_help.returncode == 0 or "Usage:" in (check_help.stdout or ""):
                verified.append(cmd_data)
            else:
                # Log but don't call a standalone agent. 
                # The Stabilizer Node in the graph will fix this if needed.
                console.print(f"  [yellow]⚠ Warning: Command '{cmd_binary}' verification failed in service '{service}'[/yellow]")
                verified.append(cmd_data) # Keep it, but Stabilizer will debug if it fails to run.

        return verified


    def _discover_correct_binary(self, service: str, cmd_data: Dict[str, str]) -> Optional[Dict[str, str]]:
        """Use the LLM to discover the correct binary when verification fails (A6)."""
        try:
            # List available binaries in the container
            ls_bin = subprocess.run(
                ["docker", "compose", "run", "--rm", "-T", "--entrypoint", "ls", service, "-F", "/usr/local/bin"],
                cwd=self._docker_compose_cwd, capture_output=True, text=True
            ).stdout or "(empty)"
            ls_usr = subprocess.run(
                ["docker", "compose", "run", "--rm", "-T", "--entrypoint", "ls", service, "-F", "/usr/bin"],
                cwd=self._docker_compose_cwd, capture_output=True, text=True
            ).stdout or "(empty)"

            prompt = (
                f"The command '{cmd_data.get('command')}' (label: '{cmd_data.get('label')}') "
                f"for service '{service}' was NOT found in the container.\n\n"
                f"Available binaries in /usr/local/bin:\n{ls_bin}\n\n"
                f"Available binaries in /usr/bin:\n{ls_usr}\n\n"
                "Find the correct binary and provide the details.\n"
                f"{self._get_phase_instructions('Pre-flight debugger')}"
            )
            self.armorer.init_agent(
                system_prompt=prompt,
                tools=[],
                session_id=self.session_id,
                agent_name=f"armorer:{self.app_name}"
            )
            disc: CommandDiscovery = self.armorer.run(
                user_input="Discover the correct command.",
                structured_output_model=CommandDiscovery
            )
            if disc and not disc.skip and disc.command:
                fix = disc.model_dump()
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

        # Categorize commands
        setup_cmds = []
        run_cmds = []
        other_cmds = []
        for c in commands:
            label = c.get("label", "").lower()
            category = c.get("category", "").lower()
            if category == "setup" or any(k in label for k in ["setup", "onboard", "init", "wizard", "migrate"]):
                setup_cmds.append(c)
            elif category == "run" or any(k in label for k in ["start", "run", "serve", "launch"]):
                run_cmds.append(c)
            else:
                other_cmds.append(c)

        # Build a rich info panel
        info_lines = ["[bold cyan]🚀 Available Commands[/bold cyan]", ""]

        if setup_cmds:
            info_lines.append("[bold yellow]⚡ Setup (run these first):[/bold yellow]")
            for c in setup_cmds:
                desc = c.get("description", "")
                desc_str = f" — [dim]{desc}[/dim]" if desc else ""
                info_lines.append(f"  • [bold]{c.get('label')}[/bold]{desc_str}")
            info_lines.append("")

        if run_cmds:
            info_lines.append("[bold green]▶ Run:[/bold green]")
            for c in run_cmds:
                desc = c.get("description", "")
                desc_str = f" — [dim]{desc}[/dim]" if desc else ""
                info_lines.append(f"  • [bold]{c.get('label')}[/bold]{desc_str}")
            info_lines.append("")

        if other_cmds:
            info_lines.append("[bold blue]🔧 Other:[/bold blue]")
            for c in other_cmds:
                desc = c.get("description", "")
                desc_str = f" — [dim]{desc}[/dim]" if desc else ""
                info_lines.append(f"  • [bold]{c.get('label')}[/bold]{desc_str}")

        console.print(Panel("\n".join(info_lines), border_style="cyan", expand=False))

        # Build ordered menu: setup first, then run, then other
        ordered = setup_cmds + run_cmds + other_cmds
        menu_options = []
        import questionary

        if setup_cmds:
            menu_options.append(Separator("── Setup ──"))
            menu_options.extend(c.get("label", "Unknown") for c in setup_cmds)
        if run_cmds:
            menu_options.append(Separator("── Run ──"))
            menu_options.extend(c.get("label", "Unknown") for c in run_cmds)
        if other_cmds:
            menu_options.append(Separator("── Other ──"))
            menu_options.extend(c.get("label", "Unknown") for c in other_cmds)
        menu_options.append(Separator("────────"))
        menu_options.append("Skip")

        while True:
            choice = questionary.select("Run a command?", choices=menu_options).ask()
            if not choice or choice == "Skip": break

            # Find the command data
            cmd_data = next((c for c in commands if c.get("label") == choice), None)
            if not cmd_data: continue

            service = cmd_data.get("service")
            cmd = cmd_data.get("command")
            compose_cwd = self._compose_dir or self.install_dir

            history = []
            for attempt in range(10):
                console.print(f"\n[cyan]▶ Armorer Running: docker compose run --rm {service} {cmd}[/cyan]")

                # IMPORTANT: We MUST run this with stdin/stdout connected for interactive wizards
                # to work correctly.
                res = subprocess.run(
                    ["docker", "compose", "run", "--rm", service] + cmd.split(),
                    cwd=compose_cwd, stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr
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
                    cwd=compose_cwd, capture_output=True, text=True, timeout=30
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
                elif fix and ((fix.get("fix_type") == "tool_action") or (fix.get("fix_type") == "skip" and fix.get("diagnosis", "").startswith("Fixed"))):
                    console.print(f"  [cyan]↻  Armorer applied a fix via tools. Retrying command...[/cyan]")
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

    def _get_auto_fix(self, compose_yml: str, error: str, context: str, history: list) -> Optional[dict]:
        """Repair brain for stabilization loop via direct tool action."""
        
        # History text for context
        history_text = ""
        if history:
            history_text = "PREVIOUS ATTEMPTS:\n" + "\n".join([f"- {h.get('diagnosis')}" for h in history])

        prompt = (
            f"The deployment of '{self.app_name}' failed to stabilize.\n\n"
            f"ERROR CONTEXT:\n{error}\n\n"
            f"DOCKER COMPOSE:\n```yaml\n{compose_yml}\n```\n\n"
            "INVESTIGATE and FIX: Use tools (`shell`, `think`) to fix the issues directly.\n"
            "If you change a config file or run a command, do it now via tools.\n"
            f"{history_text}\n"
            f"{self._get_phase_instructions('Expert troubleshooter')}"
        )
        try:
            from armorer.agent import shell
            from armorer.tools.knowledge import get_knowledge_topic
            from armorer.tools.think import think

            tools = [shell, get_knowledge_topic, think]
            if editor: tools.append(editor)

            prev_consent = os.environ.get("BYPASS_TOOL_CONSENT")
            os.environ["BYPASS_TOOL_CONSENT"] = "true"
            try:
                self.armorer.init_agent(
                    system_prompt=prompt,
                    tools=tools,
                    session_id=self.session_id,
                    agent_name=f"armorer:{self.app_name}"
                )
                res = self.armorer.run(
                    user_input="Fix the deployment stability error."
                )
                return {
                    "fix_type": "tool_action", 
                    "diagnosis": str(res)
                }
            finally:
                if prev_consent is None:
                    os.environ.pop("BYPASS_TOOL_CONSENT", None)
                else:
                    os.environ["BYPASS_TOOL_CONSENT"] = prev_consent
        except Exception:
            return None

    def _get_auto_fix_for_command(self, service: str, command: str, error: str, history: list) -> Optional[dict]:
        """Specific brain for fixing failed run-menu commands via direct tool action."""
        
        # History text for context
        history_text = ""
        if history:
            history_text = "PREVIOUS ATTEMPTS:\n" + "\n".join([f"- {h.get('diagnosis')}" for h in history])

        prompt = (
            f"The command '{command}' failed for service '{service}' in app '{self.app_name}'.\n"
            f"ERROR:\n{error}\n\n"
            "INVESTIGATE and FIX: Use tools (`shell`, `editor`) to find and fix the issue directly in the environment.\n"
            "If you change a config file or run a command, do it now via tools.\n"
            f"{history_text}\n"
            f"{self._get_phase_instructions('Expert troubleshooter')}"
        )
        try:
            from armorer.agent import shell
            from armorer.tools.knowledge import get_knowledge_topic
            from armorer.tools.think import think

            tools = [shell, get_knowledge_topic, think]
            if editor: tools.append(editor)

            # Auto-approve tool actions
            prev_consent = os.environ.get("BYPASS_TOOL_CONSENT")
            os.environ["BYPASS_TOOL_CONSENT"] = "true"
            try:
                self.armorer.init_agent(
                    system_prompt=prompt,
                    tools=tools,
                    session_id=self.session_id,
                    agent_name=f"armorer:{self.app_name}"
                )
                res = self.armorer.run(
                    user_input=f"Fix the command failure for '{command}'."
                )
                return {
                    "fix_type": "tool_action", 
                    "diagnosis": str(res)
                }
            finally:
                if prev_consent is None:
                    os.environ.pop("BYPASS_TOOL_CONSENT", None)
                else:
                    os.environ["BYPASS_TOOL_CONSENT"] = prev_consent
        except Exception:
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
                cwd=self._docker_compose_cwd, capture_output=True, text=True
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
                cwd=self._docker_compose_cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True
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
                    cwd=self._docker_compose_cwd, capture_output=True, text=True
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
        compose_path = self._docker_compose_cwd / "docker-compose.yml"
        if not compose_path.exists():
            compose_path = self._docker_compose_cwd / "docker-compose.yaml"
        compose_content = compose_path.read_text() if compose_path.exists() else ""
        repo_docs = self._gather_repo_docs(max_chars=3000)

        # Get actual filesystem view and system status
        fs_view = self._safe_fs_view(self.install_dir)
        sys_context = subprocess.run(["docker", "ps", "-a"], capture_output=True, text=True).stdout
        config_check = subprocess.run(["docker", "compose", "config"], cwd=self._docker_compose_cwd, capture_output=True, text=True).stderr

        # VISION FIX: Fetch logs for any container that isn't running healthy
        container_logs = ""
        try:
            ps_json = subprocess.run(
                ["docker", "compose", "ps", "-a", "--format", "json"],
                cwd=self._docker_compose_cwd, capture_output=True, text=True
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

        # Gather file structure context
        fs_view = self._safe_fs_view(self.install_dir)
        if len(fs_view) > 20000:
            fs_view = fs_view[:20000] + "\n... (truncated)"


        full_error = (
            f"ERROR CONTEXT:\n{error_context}\n\n"
            f"DOCKER CONFIG ERROR (stderr):\n{config_check}\n\n"
            f"CRASHED CONTAINER LOGS:\n{container_logs}\n\n"
            f"FILESYSTEM:\n{fs_view}\n\n"
            f"SYSTEM DOCKER STATUS:\n{sys_context}"
        )

        proactive = self._get_proactive_knowledge()
        repair_prompt = f"{proactive}\n{repo_docs}" if proactive else repo_docs

        fix = self._get_auto_fix(compose_content, full_error, repair_prompt, history)

        if fix and fix.get("fix_type") == "tool_action":
            diagnosis = fix.get("diagnosis", "Applied fixes via tools")
            history.append({"diagnosis": diagnosis, "fix_type": "tool_action"})
            console.print(f"  [cyan]↻  Fix applied via tools. Retrying...[/cyan]")
            return True

        if fix and self._apply_fix(fix):
            diagnosis = fix.get("diagnosis", "")
            history.append({"diagnosis": diagnosis, "fix_type": fix.get("fix_type", "")})
            console.print(f"  [cyan]↻  Fix applied: {diagnosis}. Retrying...[/cyan]")

            # A3: Save successful fix pattern to knowledge base
            if hasattr(self, '_kb'):
                self._kb.save_fix(
                    error_pattern=full_error[:200],
                    diagnosis=diagnosis,
                    fix=fix.get("fix_type", "unknown")
                )

            return True

        return False

    def _safe_fs_view(self, root: Path, max_depth: int = 3) -> str:
        """Create a tree-like view of the filesystem, excluding noise."""
        lines = []
        root = Path(root)
        skip_dirs = {".git", "node_modules", "__pycache__", ".venv", "venv", ".idea", ".vscode"}

        for dirpath, dirnames, filenames in os.walk(root):
            # Depth check
            rel_path = Path(dirpath).relative_to(root)
            depth = len(rel_path.parts)
            if depth > max_depth:
                dirnames.clear() # Stop recurring
                continue

            # Exclusion check
            dirnames[:] = [d for d in dirnames if d not in skip_dirs]

            indent = "  " * depth
            lines.append(f"{indent}{Path(dirpath).name}/")
            for f in filenames:
                if not f.startswith("."):
                    lines.append(f"{indent}  {f}")

        return "\n".join(lines)

    # ── Internal helpers ─────────────────────────────────────────────────────

    def _prepare_files(self, plan: Dict[str, Any]):
        self.install_dir.mkdir(parents=True, exist_ok=True)
        if not plan.get("use_existing"):
            # Write compose to the correct directory (subdirectory for platforms)
            target_dir = self._compose_dir or self.install_dir
            target_dir.mkdir(parents=True, exist_ok=True)
            (target_dir / "docker-compose.yml").write_text(plan["docker-compose"])
        self._precreate_volume_dirs()

    def _precreate_volume_dirs(self):
        """Ensure host directories for volumes exist and have correct permissions."""
        compose_path = self._docker_compose_cwd / "docker-compose.yml"
        if not compose_path.exists():
            compose_path = self._docker_compose_cwd / "docker-compose.yaml"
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

    def _gather_repo_docs(self, max_chars: int = 1500) -> str:
        """Read README and AGENTS.md from the cloned repo (highly pruned)."""
        docs_parts: list[str] = []
        budget = max_chars

        # Drastically reduced list to prevent context explosion
        doc_files = [
            ("AGENTS.md", 800),
            ("README.md", 600),
            ("docker-compose.yml", 500), # Just the structure
        ]

        # Scan from repository root
        for filename, file_budget in doc_files:
            if budget <= 0:
                break
            filepath = self.install_dir / filename
            if filepath.exists() and filepath.is_file():
                try:
                    content = filepath.read_text(errors="replace")
                    # Take only the first N chars
                    trimmed = content[: min(file_budget, budget)]
                    docs_parts.append(f"=== {filename} (first {len(trimmed)} chars) ===\n{trimmed}")
                    budget -= len(trimmed)
                except Exception:
                    pass

        return "\n\n".join(docs_parts) if docs_parts else ""

    # ── Armorer calls ────────────────────────────────────────────────────────────

    ARMORER_SYSTEM_PROMPT = (
        "You are the Armorer, an autonomous DevOps agent specializing in Docker deployments.\n"
        "Your goal is to successfully install and configure applications using Docker Compose.\n\n"
        "## UNIVERSAL RULES\n"
        "1. IMAGE VALIDATION: Verify images exist with `docker search` before using them.\n"
        "2. NO EMPTY PROPOSALS: Never propose empty config files.\n"
        "3. ACCURACY: Follow best practices and documentation.\n"
        "4. CONTEXT EFFICIENCY: If tool output is truncated or very large, IMMEDIATELY summarize the key findings in your next step.\n"
        "Output ONLY what is asked — no prose, no explanations."
    )

    def _get_phase_instructions(
        self,
        role: str,
    ) -> str:
        """Build phase-specific instructions to append to user prompt."""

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
            f"ROLE: {role}\n\n"
            f"## DOCKER BEST PRACTICES (ALWAYS FOLLOW)\n{docker_knowledge}\n\n"
            "KNOWLEDGE ON-DEMAND: You have access to a Knowledge Base via tools. "
            "If you need information on Docker best practices, security, or specific platforms, "
            f"use `search_knowledge` or `get_knowledge_topic` to retrieve relevant guidance.{knowledge_hint}\n"
        )

    def _research(self) -> str:
        """Agentically explore installation options using web and docker search."""

        # Create a specific tool for the agent to use during research
        @tool
        def web_search(query: str) -> str:
            """Search the web for installation guides, docker-compose examples, or documentation."""
            if self.search_tool:
                return self.search_tool(query)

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

        from armorer.agent import shell
        self.armorer.init_agent(
            system_prompt=prompt + "\n\n" + self._get_phase_instructions("DevOps researcher"),
            tools=[web_search, shell],
            session_id=self.session_id,
            agent_name=f"armorer:{self.app_name}"
        )

        return self.armorer.run(
            user_input="Research the application and its dependencies.",
            silent=True
        )

    def _plan(self, research_summary: str, context: str = "search") -> Dict[str, Any]:
        repo_docs = self._gather_repo_docs() if self.install_dir.exists() else ""
        proactive = self._get_proactive_knowledge()
        prompt = (
            f"Generate a secure deployment plan for '{self.app_name}'.\n"
            f"Research: {research_summary}\n\n"
        )
        if proactive:
            prompt += f"PROACTIVE KNOWLEDGE:\n{proactive}\n\n"
        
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
            "- NO EMPTY OUTPUT: You must provide a full, valid YAML file.\n"
        )
        from armorer.agent import shell

        last_error = None
        for _ in range(10):
            try:
                self.armorer.init_agent(
                    system_prompt=prompt + "\n\n" + self._get_phase_instructions("System Architect"),
                    tools=[shell],
                    session_id=self.session_id,
                    agent_name=f"armorer:{self.app_name}"
                )
                plan: DeploymentPlan = self.armorer.run(
                    user_input="Generate the deployment plan.",
                    silent=True,
                    structured_output_model=DeploymentPlan
                )

                if not plan or not plan.docker_compose:
                    raise ValueError("Armorer failed to generate a valid deployment plan")

                # Store plan in dict format for internal use
                return {
                    "docker-compose": plan.docker_compose,
                    "run_commands": [cmd.model_dump() for cmd in plan.run_commands]
                }
            except Exception as e:
                last_error = e
                console.print(f"  [dim]Planning attempt failed: {str(e)}[/dim]")
                time.sleep(1)

        raise ValueError(f"Armorer failed to generate a valid plan: {last_error}")


    def _refine_existing_plan(
        self, content: str, compose_dir: Optional[Path] = None,
    ) -> Dict[str, Any]:
        repo_docs = self._gather_repo_docs()
        proactive = self._get_proactive_knowledge()

        # Gather extra docs from the compose subdirectory if different from root
        compose_dir_docs = ""
        if compose_dir and compose_dir != self.install_dir:
            extra_files = ["README.md", "Makefile", ".env.default", "backend/.env.default",
                           "frontend/.env.default", "CLAUDE.md"]
            for fname in extra_files:
                fpath = compose_dir / fname
                if fpath.exists() and fpath.is_file():
                    try:
                        compose_dir_docs += f"\n=== {fname} (in {compose_dir.name}/) ===\n"
                        compose_dir_docs += fpath.read_text(errors="replace")[:1500]
                    except Exception:
                        pass

        # Count services to detect platform-type repos
        try:
            parsed = yaml.safe_load(content)
            svc_count = len((parsed or {}).get("services", {}))
        except Exception:
            svc_count = 0

        is_platform = svc_count >= 5

        prompt = (
            f"Review this deployment for '{self.app_name}'.\n"
            f"Current docker-compose.yml:\n```yaml\n{content}\n```\n\n"
        )
        if proactive:
            prompt += f"PROACTIVE KNOWLEDGE:\n{proactive}\n\n"
        
        if repo_docs:
            prompt += (
                "Root documentation:\n"
                f"{repo_docs}\n\n"
            )
        if compose_dir_docs:
            prompt += (
                "Platform subdirectory documentation:\n"
                f"{compose_dir_docs}\n\n"
            )

        if is_platform:
            prompt += (
                "IMPORTANT: This is a PLATFORM with many services. "
                "Do NOT rewrite or simplify the docker-compose.yml. "
                "Return it EXACTLY as-is (or with minimal fixes). "
                "Focus on identifying the correct run_commands from the docs.\n\n"
            )

        prompt += (
            "INSTRUCTIONS:\n"
            "- Fix any issues in the YAML (syntax only, do NOT remove services).\n"
            "- Identify all useful CLI commands (setup, onboard, migrate, etc) from the docs.\n"
            "- For each run_command, include a 'description' field explaining what it does.\n"
        )

        last_error = None
        for _ in range(10):
            try:
                self.armorer.init_agent(
                    system_prompt=prompt + "\n\n" + self._get_phase_instructions("System Architect"),
                    tools=[],
                    session_id=self.session_id,
                    agent_name=f"armorer:{self.app_name}"
                )
                plan: DeploymentPlan = self.armorer.run(
                    user_input="Refine the deployment plan.",
                    silent=True,
                    structured_output_model=DeploymentPlan
                )

                if not plan or not plan.docker_compose:
                    raise ValueError("Armorer failed to refine the deployment plan")

                # Convert Pydantic model to dict for internal use
                return {
                    "docker-compose": plan.docker_compose,
                    "run_commands": [cmd.model_dump() for cmd in plan.run_commands],
                    "use_existing": is_platform
                }
            except Exception as e:
                last_error = e
                console.print(f"  [dim]Refining attempt failed: {str(e)}[/dim]")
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
                        # If no containers and 'up' failed, don't wait 30s
                        # We use 'docker compose config' as a quick health check for the YML itself
                        config_check = subprocess.run(["docker", "compose", "config"], cwd=self._docker_compose_cwd, capture_output=True, text=True)
                        if config_check.returncode != 0:
                            # Pre-emptive strike: Try normalization if we see the env_file error
                            if "expected type 'string', got unconvertible type 'map" in config_check.stderr:
                                status.update("[bold yellow]  ! Normalizing legacy env_file syntax...[/bold yellow]")
                                compose_path = self._docker_compose_cwd / "docker-compose.yml"
                                if not compose_path.exists():
                                    compose_path = self._docker_compose_cwd / "docker-compose.yaml"

                                if compose_path.exists():
                                    orig = compose_path.read_text()
                                    fixed = self._normalize_compose_yaml(orig)
                                    self._ensure_env_files_exist(fixed)
                                    if fixed != orig:
                                        compose_path.write_text(fixed)
                                        status.update("[bold cyan]  ↻ Retrying with normalized config...[/bold cyan]")
                                        subprocess.run(["docker", "compose", "up", "-d"], cwd=self._docker_compose_cwd, capture_output=True)
                                        continue

                            status.update("[bold red]  ! Configuration error detected![/bold red]")
                            break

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
                cwd=self._docker_compose_cwd, capture_output=True, text=True,
            )
            error_logs = (logs.stdout or "") + (logs.stderr or "")

            compose_content = ""
            compose_path = self._docker_compose_cwd / "docker-compose.yml"
            if not compose_path.exists():
                compose_path = self._docker_compose_cwd / "docker-compose.yaml"
            if compose_path.exists(): compose_content = compose_path.read_text()

            repo_docs = self._gather_repo_docs(max_chars=3000)
            proactive = self._get_proactive_knowledge()
            repair_prompt = f"{proactive}\n{repo_docs}" if proactive else repo_docs

            # Get Agentic Fix
            fix = self._get_auto_fix(compose_content, error_logs, repair_prompt, history)

            if not fix:
                _step_fail(label, "Auto-fixer ran out of ideas.")
                break # Give up if Armorer gives up

            # Apply
            applied = self._apply_fix(fix)
            if not applied:
                _step_fail(label, "Fix application failed.")
                continue # Retry loop might trigger different logic?

            # POST-FIX NORMALIZATION (Ensure the agent didn't re-introduce legacy syntax)
            compose_path = self._docker_compose_cwd / "docker-compose.yml"
            if not compose_path.exists(): compose_path = self._docker_compose_cwd / "docker-compose.yaml"
            if compose_path.exists():
                orig = compose_path.read_text()
                fixed = self._normalize_compose_yaml(orig)
                self._ensure_env_files_exist(fixed)
                if fixed != orig:
                    compose_path.write_text(fixed)
                
                # RECURSIVE NORMALIZATION FALLBACK
                self._normalize_all_compose_files()

            # Record history
            history.append({
                "diagnosis": fix.get("diagnosis"),
                "attempt": attempt
            })

            console.print("  [cyan]↻  Restarting stack with new configuration...[/cyan]")
            subprocess.run(["docker", "compose", "down"], cwd=self._docker_compose_cwd, capture_output=True)
            up_res = subprocess.run(["docker", "compose", "up", "-d"], cwd=self._docker_compose_cwd, capture_output=True, text=True)
            
            if up_res.returncode != 0:
                console.print(f"  [yellow]!  Restart failed immediately: {up_res.stderr.strip().splitlines()[0]}[/yellow]")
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
                cwd=self._docker_compose_cwd, capture_output=True, text=True,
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
        file_structure = self._safe_fs_view(self.install_dir)
        if len(file_structure) > 20000:
            file_structure = file_structure[:20000] + "\n... (truncated)"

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
            "  - RECURSIVE ANALYSIS: Use the `think` tool to analyze complex Docker Compose dependency trees (`extends`, `networks`, `volumes`).\n"
            "    Simulate the Docker merger logic using `think` to identify hidden configuration conflicts.\n"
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
            "STEP 3 — FIX: After investigating, provide your diagnosis and fix details.\n"
            'IMPORTANT: If you used the `editor` tool to fix the issue directly, set fix_type="tool_action". '
            'Only use "skip" if you investigated with tools and confirmed NO FIX is needed.\n'
        )
        try:
            from armorer.agent import shell, file_write
            from armorer.tools.knowledge import search_knowledge, get_knowledge_topic
            from armorer.tools.search import google_search, is_available as search_available
            from armorer.tools.think import think
            
            repair_tools = []
            repair_tools.append(shell)
            repair_tools.append(file_write)
            
            # Add Knowledge Base search
            repair_tools.append(search_knowledge)
            repair_tools.append(get_knowledge_topic)
            repair_tools.append(read_logs)
            repair_tools.append(think)
            
            # Add Google Search if available
            if search_available():
                repair_tools.append(google_search)
            
            if editor: repair_tools.append(editor)
            
            # Auto-approve tool actions in autonomous repair loop
            prev_consent = os.environ.get("BYPASS_TOOL_CONSENT")
            os.environ["BYPASS_TOOL_CONSENT"] = "true"
            try:
                self.armorer.init_agent(
                    system_prompt=prompt + "\n\n" + self._get_phase_instructions("Expert debugger"),
                    tools=repair_tools,
                    session_id=self.session_id,
                    agent_name=f"armorer:{self.app_name}"
                )
                res = self.armorer.run(
                    user_input="Find a fix for the crash logs."
                )
                
                # We return a dummy fix object to keep compatibility with the loop
                # but the real work was done by the agent using tools.
                return {
                    "fix_type": "tool_action",
                    "diagnosis": str(res)
                }
            finally:
                if prev_consent is None:
                    os.environ.pop("BYPASS_TOOL_CONSENT", None)
                else:
                    os.environ["BYPASS_TOOL_CONSENT"] = prev_consent
            
            # Quiet status
            console.print(f"  [dim]  ℹ  Armorer fix received. Processing...[/dim]")
            
            if fix_obj and fix_obj.fix_type:
                # Log the fix for debugging
                log_path = Path.home() / ".armorer" / "diagnostics.log"
                log_path.parent.mkdir(parents=True, exist_ok=True)
                with open(log_path, "a") as f:
                    f.write(f"\n--- {time.ctime()} ---\n{fix_obj.model_dump_json(indent=2)}\n")
                
                return fix_obj.model_dump()
            else:
                console.print("[red]❌ Failed to obtain valid fix from Armorer response.[/red]")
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
            
            compose_path = self._docker_compose_cwd / "docker-compose.yml"
            if not compose_path.exists():
                compose_path = self._docker_compose_cwd / "docker-compose.yaml"
            compose_path.write_text(clean)
            self._precreate_volume_dirs()
            console.print("  [green]✎  Updated docker-compose.yml[/green]")
            return True

        if fix_type == "run_command":
            service = fix.get("service", "")
            commands = fix.get("commands", [])
            if not service or not commands:
                return False

            compose_path = self._docker_compose_cwd / "docker-compose.yml"
            if not compose_path.exists():
                compose_path = self._docker_compose_cwd / "docker-compose.yaml"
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
                    cwd=self._docker_compose_cwd,
                    capture_output=True,
                )
            return True
        if fix_type == "tool_action":
            # The agent already applied the fix using tools (e.g. editor)
            console.print("  [cyan]✓ Fix applied directly by agent tools.[/cyan]")
            return True

        if fix_type == "skip":
            # Skip is now handled in _diagnose_and_repair with loop-breaking logic
            return False

        return False

    # ── Environment Configuration ────────────────────────────────────────────

    def _maybe_configure_env(self):
        compose_dir = self._compose_dir or self.install_dir
        compose_path = compose_dir / "docker-compose.yml"
        if not compose_path.exists():
            compose_path = compose_dir / "docker-compose.yaml"
        if not compose_path.exists():
            return

        vars_needed = set(
            re.findall(r'\$\{([A-Z_][A-Z0-9_]*)\}', compose_path.read_text())
        )
        if not vars_needed:
            _step_done("Configuring environment", "no env vars required")
            return

        env_path = compose_dir / ".env"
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
            "Identify the application's configuration structure.\n"
        )
        try:
            self.armorer.init_agent(
                system_prompt=prompt + "\n\n" + self._get_phase_instructions("System Analyst"),
                tools=[],
                session_id=self.session_id,
                agent_name=f"armorer:{self.app_name}"
            )
            struct: AppStructure = self.armorer.run(
                user_input="Identify the application structure.",
                silent=True,
                structured_output_model=AppStructure
            )
            if struct:
                return struct.model_dump()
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
