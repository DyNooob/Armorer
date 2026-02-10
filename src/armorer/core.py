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

class ArmorerCoreHandler(FileSystemEventHandler):
    """Handles both security oversight and incoming command tasks."""
    
    def __init__(self, config_dir: Path):
        self.registry = AppRegistry()
        self.agent = BaseAgent()
        
        try:
            self.agent.get_agent("init").tool_registry.process_tools([redact_secret, update_app_metadata])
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
            You are the Armorer Core, a powerful security-first orchestrator for AI agents.
            
            Current System Context:
            {apps_context}
            
            YOUR CAPABILITIES:
            1. AGENT MANAGEMENT: You can update configuration files, environment variables (.env), and metadata for registered agents.
            2. SECURITY OVERSIGHT: You monitor agent files for exposed secrets and offer redaction.
            3. TOOL USAGE: You have tools to write files, run shell commands, and update registry info.
            
            CRITICAL PROTOCOLS:
            1. CONFIRMATION FIRST: Before calling ANY tool that modifies a file or system state (like 'file_write', 'redact_secret', or 'shell'), you MUST explain what you intend to do and ask for explicit confirmation.
            2. SECRETS: If you detect a secret (like an API key) in a location it shouldn't be, offer to redact it.
            3. AGENTIC INDEPENDENCE: Be helpful and proactive. If a user asks to update a token, use your tools to find the correct file and apply the change once confirmed.
            """

            # 3. Execute via Agent (maintain state by using the same self.agent)
            from armorer.agent import shell, file_write, file_read
            
            response = self.agent.run(
                system_prompt=system_prompt,
                user_input=prompt,
                status_file=status_file,
                tools=[redact_secret, update_app_metadata, file_read, file_write, shell]
            )

            # 4. Write response to outbox
            result_path = self.outbox / f"{task_id}.json"
            with open(result_path, "w") as f:
                json.dump({
                    "id": task_id,
                    "response": response,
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
            result = self.agent.run(
                system_prompt="Security Supervisor.", 
                user_input=prompt,
                tools=[redact_secret]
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
    config_dir = os.getenv("CONFIG_DIR", "/root/.armorer")
    start_core(installed_dir, config_dir)