from dataclasses import dataclass, asdict, field
from typing import Dict, List, Optional
import json
from pathlib import Path

@dataclass
class AppMetadata:
    name: str
    install_path: str
    agent_id: str = ""
    installed_at: Optional[float] = None
    install_type: str = "docker-compose"
    version: str = "latest"
    description: str = ""
    run_preference: Optional[str] = None
    run_options_cache: Optional[List[dict]] = None
    
    # Enhanced Metadata
    config_files: Dict[str, str] = field(default_factory=dict) # e.g. {"env": ".env", "main": "config/app.json"}
    injected_keys: List[str] = field(default_factory=list) # Keys from Vault used here
    injected_skills: List[str] = field(default_factory=list) # Skills from Armory used here
    capabilities: List[str] = field(default_factory=list) # e.g. ["mcp", "docker"]
    monitor_targets: List[str] = field(default_factory=list) # Files/patterns to monitor (e.g. ["sessions/*.json"])
    run_commands: List[Dict[str, str]] = field(default_factory=list) # e.g. [{"label": "Setup", "service": "cli", "command": "onboard"}]
    app_config_state: Dict[str, object] = field(default_factory=dict)
    managed_files: List[str] = field(default_factory=list)
    channels_enabled: List[str] = field(default_factory=list)
    skills_enabled: List[str] = field(default_factory=list)

class AppRegistry:
    """Manages the registry of installed applications."""
    
    REGISTRY_FILE = Path.home() / ".armorer" / "registry.json"

    def __init__(self):
        self.REGISTRY_FILE.parent.mkdir(parents=True, exist_ok=True)
        self._ensure_registry()

    def _ensure_registry(self):
        if not self.REGISTRY_FILE.exists():
            self._save_registry({})

    def _load_registry(self) -> Dict[str, dict]:
        try:
            with open(self.REGISTRY_FILE, "r") as f:
                return json.load(f)
        except json.JSONDecodeError:
            return {}

    def _save_registry(self, data: Dict[str, dict]):
        with open(self.REGISTRY_FILE, "w") as f:
            json.dump(data, f, indent=4)

    def add_app(self, app: AppMetadata):
        """Register a new application."""
        registry = self._load_registry()
        registry[app.name] = asdict(app)
        self._save_registry(registry)

    def get_app(self, name: str) -> Optional[AppMetadata]:
        """Retrieve application metadata by name."""
        registry = self._load_registry()
        data = registry.get(name)
        if data:
            # Safe instantiation: ignore extra keys that might exist in the registry file
            import inspect
            valid_keys = inspect.signature(AppMetadata).parameters.keys()
            filtered_data = {k: v for k, v in data.items() if k in valid_keys}
            return AppMetadata(**filtered_data)
        return None

    def list_apps(self) -> List[AppMetadata]:
        """List all registered applications."""
        registry = self._load_registry()
        import inspect
        valid_keys = inspect.signature(AppMetadata).parameters.keys()
        
        apps = []
        for data in registry.values():
            filtered_data = {k: v for k, v in data.items() if k in valid_keys}
            apps.append(AppMetadata(**filtered_data))
        return apps

    def remove_app(self, name: str):
        """Remove an application from the registry."""
        registry = self._load_registry()
        if name in registry:
            del registry[name]
            self._save_registry(registry)
