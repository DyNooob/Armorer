import json
from pathlib import Path
from typing import Dict, List, Optional, Any
from dataclasses import dataclass, asdict, field

@dataclass
class Skill:
    name: str
    description: str
    config: Dict[str, Any]  # MCP server configuration (command, args, env)

class SkillManager:
    """Manages the registry of reusable MCP Skills (The Armory)."""
    
    SKILLS_FILE = Path.home() / ".armorer" / "skills.json"

    def __init__(self):
        self.SKILLS_FILE.parent.mkdir(parents=True, exist_ok=True)
        self._ensure_registry()

    def _ensure_registry(self):
        if not self.SKILLS_FILE.exists():
            # Seed with some default skills
            defaults = {
                "filesystem": {
                    "name": "filesystem",
                    "description": "Access local files via MCP",
                    "config": {
                        "command": "npx",
                        "args": ["-y", "@modelcontextprotocol/server-filesystem", "/Users/Shared"]
                    }
                },
                "brave-search": {
                    "name": "brave-search",
                    "description": "Web search using Brave",
                    "config": {
                        "command": "npx",
                        "args": ["-y", "@modelcontextprotocol/server-brave-search"],
                        "env": {"BRAVE_API_KEY": "${BRAVE_API_KEY}"}
                    }
                },
                "git": {
                    "name": "git",
                    "description": "Git repository operations",
                    "config": {
                        "command": "docker",
                        "args": ["run", "-i", "--rm", "mcp/git"] 
                    }
                }
            }
            self._save_registry(defaults)

    def _load_registry(self) -> Dict[str, dict]:
        try:
            with open(self.SKILLS_FILE, "r") as f:
                return json.load(f)
        except json.JSONDecodeError:
            return {}

    def _save_registry(self, data: Dict[str, dict]):
        with open(self.SKILLS_FILE, "w") as f:
            json.dump(data, f, indent=4)

    def add_skill(self, skill: Skill):
        """Add or update a skill."""
        registry = self._load_registry()
        registry[skill.name] = asdict(skill)
        self._save_registry(registry)

    def get_skill(self, name: str) -> Optional[Skill]:
        """Retrieve a skill by name."""
        registry = self._load_registry()
        data = registry.get(name)
        if data:
            return Skill(**data)
        return None

    def list_skills(self) -> List[Skill]:
        """List all available skills."""
        registry = self._load_registry()
        return [Skill(**data) for data in registry.values()]

    def remove_skill(self, name: str):
        """Remove a skill from the registry."""
        registry = self._load_registry()
        if name in registry:
            del registry[name]
            self._save_registry(registry)
