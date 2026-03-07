import os
import json
import time
import logging
import uuid
from pathlib import Path
from watchdog.observers import Observer
from watchdog.events import FileSystemEventHandler
from armorer.agent import BaseAgent
from armorer.registry import AppRegistry
from armorer.tools.interaction import redact_secret, update_app_metadata

logging.basicConfig(level=logging.INFO, format='%(asctime)s - %(levelname)s - %(message)s')
logger = logging.getLogger("ArmorerCore")


def _normalize_core_response(raw: object) -> dict:
    """Normalize agent output to a stable chat payload shape."""
    if isinstance(raw, dict):
        msg = str(raw.get("message", "")).strip()
        ui_action = raw.get("ui_action")
        out = {"message": msg or str(raw)}
        if isinstance(ui_action, dict) and ui_action.get("type"):
            out["ui_action"] = ui_action
        if "requires_confirmation" in raw:
            out["requires_confirmation"] = bool(raw.get("requires_confirmation"))
        return out

    text = str(raw or "").strip()
    if not text:
        return {"message": ""}

    # If model already returned JSON payload, pass through allowed fields.
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return _normalize_core_response(parsed)
    except Exception:
        pass

    return {"message": text}

class ArmorerCoreHandler(FileSystemEventHandler):
    """Handles both security oversight and incoming command tasks."""
    
    def __init__(self, config_dir: Path):
        self.registry = AppRegistry()
        
        # Tools we might want to pre-load or check availability
        try:
             # Just checking imports/availability
             pass
        except:
            pass 

        self.config_dir = config_dir
        self.inbox = config_dir / "inbox"
        self.outbox = config_dir / "outbox"
        self.status_dir = config_dir / "status"
        self.inbox.mkdir(exist_ok=True)
        self.outbox.mkdir(exist_ok=True)
        self.status_dir.mkdir(exist_ok=True)
        
        self.last_processed = {} # path -> timestamp
        self.is_processing = False

    def on_created(self, event):
        """Handle new commands appearing in the inbox."""
        if not event.is_directory and str(event.src_path).endswith(".json"):
            if "inbox" in str(event.src_path):
                self._process_inbox_task(event.src_path)

    def on_modified(self, event):
        """Handle security oversight for agent files."""
        if event.is_directory or "inbox" in str(event.src_path) or "outbox" in str(event.src_path) or "status" in str(event.src_path):
            return
        
        file_path = Path(event.src_path)
        app = self._identify_app(file_path)
        
        if not app or not self._is_monitor_target(file_path, app):
            return
        
        # Debounce
        current_time = time.time()
        if event.src_path in self.last_processed and current_time - self.last_processed[event.src_path] < 1.5:
            return
        
        self.last_processed[event.src_path] = current_time
        self._inspect_and_sanitize(event.src_path, app)

    def _translate_to_container_path(self, host_path: str) -> str:
        """
        Translates a host path (e.g. /Users/name/project/installed/app) 
        to the container's internal mount point (/app/installed/app).
        """
        if not os.path.exists('/.dockerenv'):
            return host_path

        if "/installed/" in host_path:
            parts = host_path.split("/installed/", 1)
            return f"/app/installed/{parts[1]}"
            
        return host_path

    def _process_inbox_task(self, task_path: str):
        """Execute a command received from an interface (CLI/Signal)."""
        if self.is_processing:
            # We don't skip, we just let the poller try again later
            return

        task_file = Path(task_path)
        if not task_file.exists(): return

        self.is_processing = True
        status_file = None 
        
        try:
            with open(task_path, "r") as f:
                task = json.load(f)
            
            task_id = task.get("id", str(uuid.uuid4()))
            prompt = task.get("prompt")
            source = task.get("source", "cli")
            
            status_file = self.status_dir / f"{task_id}.json"
            logger.info(f"📨  CORE: Processing task '{task_id}' from {source}")

            # 1. Clear busy status file if it exists from a previous failed run
            if status_file.exists(): os.remove(status_file)

            # 2. Build Context dynamically
            apps = self.registry.list_apps()
            apps_context = ""
            if apps:
                apps_context = "Registered Applications:\n"
                for app in apps:
                    container_path = self._translate_to_container_path(app.install_path)
                    apps_context += f"- {app.name} at {container_path}\n"
                    if app.monitor_targets:
                        apps_context += f"  Monitor targets: {app.monitor_targets}\n"

            system_prompt = f"""
            You are the Armorer Core, the autonomous brain of the Secure AI Agent Orchestrator.
            
            Current System Context:
            {apps_context}
            
            YOUR MISSION:
            Provide high-level, intelligent management of all AI agents. You are not just a tool-caller; you are a problem-solver.
            
            YOUR CAPABILITIES:
            1. FULL AGENT LIFECYCLE: You can start, stop, restart, configure, and audit agents.
            2. CLI INTEGRATION: Use dedicated lifecycle tools first:
               - `install_agent(agent, alias?, skip_scan?)`
               - `run_agent(agent, mode='background', command?)`
               - `stop_agent(agent)`
               - `uninstall_agent(agent, force=True)`
               - `list_agents()`
               - `armorer_cli(command)` for any other Armorer CLI command not covered above.
               - `get_openclaw_setup_context(agent)` to inspect current OpenClaw state, options, credential hints, and skill readiness.
               - `validate_openclaw_selection(agent, config_patch, secrets)` to check a proposed OpenClaw setup before applying it.
               - `apply_openclaw_config(agent, config_patch, secrets)` to write OpenClaw config safely.
               Use the generic `shell` tool only for lower-level debugging.
            3. SYSTEM ARCHITECT: You understand Docker Compose and environment configurations. Use your tools to solve user requests independently.
            4. KNOWLEDGE ON-DEMAND: You have access to a Knowledge Base via tools. If you need information on Docker, security, or specific agents like OpenClaw, use `search_knowledge` or `get_knowledge_topic`.
            
            OPERATIONAL PROTOCOLS:
            1. INTENT-BASED CONFIRMATION: Ask for confirmation ONCE for the user's high-level intent (e.g., "I will stop OpenClaw and update its token. Is that okay?").
            2. AUTONOMOUS EXECUTION: Once you have permission for an intent, OWN the task. Execute all necessary steps (reading, writing, shell commands) without further interruption.
            3. PROACTIVE DEBUGGING: 
               - If a command fails, analyze the error.
               - If you see "client version is too new", RETRY the command with `DOCKER_API_VERSION=1.41` prepended (e.g., `DOCKER_API_VERSION=1.41 docker ps`).
               - If you see "path not found", verify you are using the container path (`/app/installed/...`).
            4. SECURITY: Always offer to redact secrets found in logs or chat history.
            5. GUIDED SETUP FLOW:
               - For OpenClaw install/configuration in chat, prefer a conversational approach over a rigid wizard.
               - Start by calling `get_openclaw_setup_context` to see current state and valid options.
               - Ask only for the next missing information needed to make progress.
               - If the user asks a side question, answer it directly, then continue setup naturally.
               - Before changing config, summarize what you plan to change and use `validate_openclaw_selection`.
               - Only call `apply_openclaw_config` once you have enough information and the selection validates cleanly.

            RESPONSE CONTRACT:
            Return JSON whenever possible with:
            {{
              "message": "human-readable response",
              "ui_action": {{
                "type": "select|confirm|text|interactive_command",
                ...payload...
              }}
            }}
            Use `ui_action` when the UI must collect input.
            - select: {{"type":"select","message":"...","options":["a","b"]}}
            - confirm: {{"type":"confirm","message":"...","default":true}}
            - text: {{"type":"text","message":"...","default":"..."}}
            - interactive_command: {{"type":"interactive_command","command":"armorer run openclaw -- configure","reason":"wizard requires TTY"}}
            Prefer `select`, `confirm`, and `text` for guided setup. Use `interactive_command` only if no tool-based path can complete the task.
            """

            # 3. Create agent and Execute
            from armorer.agent import shell, file_write, file_read
            from armorer.tools.knowledge import search_knowledge, get_knowledge_topic, list_knowledge_topics
            from armorer.tools.orchestrator import armorer_cli, install_agent, list_agents, run_agent, stop_agent, uninstall_agent
            from armorer.tools.app_setup import apply_openclaw_config, get_openclaw_setup_context, validate_openclaw_selection
            from armorer.tools.workflow import workflow
            from armorer.tools.think import think
            
            agent = BaseAgent()
            agent.init_agent(
                system_prompt=system_prompt,
                session_id=f"armorer-core-{task_id}",
                agent_name="armorer:core:task",
                tools=[
                    redact_secret, update_app_metadata, file_read, file_write, shell,
                    install_agent, run_agent, stop_agent, uninstall_agent, list_agents, armorer_cli,
                    get_openclaw_setup_context, validate_openclaw_selection, apply_openclaw_config,
                    search_knowledge, get_knowledge_topic, list_knowledge_topics,
                    workflow, think
                ]
            )
            
            response = agent.run(
                user_input=prompt,
                status_file=status_file
            )
            payload = _normalize_core_response(response)

            # 4. Write response to outbox
            result_path = self.outbox / f"{task_id}.json"
            with open(result_path, "w") as f:
                json.dump({
                    "id": task_id,
                    "response": json.dumps(payload),
                    "timestamp": time.time()
                }, f, indent=4)
            
            # 5. Mark task as processed and clean up
            self.last_processed[str(task_path)] = time.time()
            os.remove(task_path)
            logger.info(f"✅ CORE: Task '{task_id}' completed.")

        except Exception as e:
            logger.error(f"Failed to process task: {e}")
            # If it failed, don't leave the user hanging
            try:
                result_path = self.outbox / f"{task_id}.json"
                with open(result_path, "w") as f:
                    json.dump({"id": task_id, "response": f"Error: {str(e)}", "timestamp": time.time()}, f)
                os.remove(task_path)
            except: pass
        finally:
            if status_file and status_file.exists():
                try: os.remove(status_file)
                except: pass
            self.is_processing = False

    def _identify_app(self, file_path: Path):
        apps = self.registry.list_apps()
        for app in apps:
            if str(file_path.absolute()).startswith(os.path.abspath(app.install_path)):
                return app
        return None

    def _is_monitor_target(self, file_path: Path, app):
        for target in app.monitor_targets:
            if target in str(file_path):
                return True
        if "session" in str(file_path).lower() and file_path.suffix in ['.json', '.jsonl', '.log']:
            return True
        return False

    def _inspect_and_sanitize(self, file_path: str, app):
        try:
            content = Path(file_path).read_text()
            if not content.strip() or len(content) < 10: return

            logger.info(f"🛡️  CORE: Oversighting {app.name} -> {Path(file_path).name}")
            
            prompt = f"Sanitize this log from '{app.name}'. Redact secrets. Content:\n{content}"
            
            supervisor = BaseAgent()
            supervisor.init_agent(
                system_prompt="Security Supervisor.",
                agent_name="armorer:core:oversight",
                tools=[redact_secret]
            )
            result = supervisor.run(
                user_input=prompt
            )

            if "REDACTED" in str(result) or (result.strip().upper() != "SAFE" and result.strip() != content):
                pass
        except Exception as e:
            logger.error(f"Oversight error: {e}")

    def _add_event(self, app_name: str, event_type: str, description: str):
        events_file = self.config_dir / "events.json"
        try:
            events = []
            if events_file.exists():
                with open(events_file, "r") as f: events = json.load(f)
            events.append({"timestamp": time.time(), "agent": app_name, "type": event_type, "description": description, "unread": True})
            with open(events_file, "w") as f: json.dump(events[-100:], f, indent=4)
        except: pass

    def _poll_inbox(self):
        """Manual polling to handle Docker volume filesystem limitations."""
        try:
            for task_file in self.inbox.glob("*.json"):
                if str(task_file) not in self.last_processed:
                    self.last_processed[str(task_file)] = time.time()
                    self._process_inbox_task(str(task_file))
        except Exception: pass

def start_core(installed_root: str, config_dir: str):
    logger.info(f"🛡️  Armorer Core Active.")
    logger.info(f"📍 Monitoring Agents: {installed_root}")
    logger.info(f"📥 Monitoring Inbox: {config_dir}/inbox")
    
    config_path = Path(config_dir)
    handler = ArmorerCoreHandler(config_path)
    
    observer = Observer()
    observer.schedule(handler, installed_root, recursive=True)
    observer.schedule(handler, str(config_path / "inbox"), recursive=False)
    observer.start()

    try:
        while True:
            handler._poll_inbox()
            time.sleep(1)
    except KeyboardInterrupt:
        observer.stop()
    observer.join()

if __name__ == "__main__":
    installed_dir = os.getenv("INSTALLED_DIR", "/app/installed")
    # Default to global ~/.armorer for consistency with Agents and Registry
    default_config = str(Path.home() / ".armorer")
    config_dir = os.getenv("CONFIG_DIR", default_config)
    start_core(installed_dir, config_dir)
