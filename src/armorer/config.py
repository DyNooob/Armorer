import os
import platform
import keyring
import json
import time
from pathlib import Path
from typing import Optional, Dict, Any

class ConfigManager:
    """Manages configuration via keyring (for secrets) and .env (for non-secrets)."""
    
    SERVICE_NAME = "armorer"
    VAULT_FILE = Path.home() / ".armorer" / "vault.json"
    CONFIG_DIR = Path.home() / ".armorer"

    def __init__(self, env_path: str = ".env"):
        self.env_path = Path(env_path)
        # Create .env if it doesn't exist
        if not self.env_path.exists():
            with open(self.env_path, "w") as f:
                f.write("# Armorer Configuration\n")
        
        self.VAULT_FILE.parent.mkdir(parents=True, exist_ok=True)
        if not self.VAULT_FILE.exists():
            with open(self.VAULT_FILE, "w") as f:
                json.dump({"keys": {}}, f)

        # Detect Docker environment
        self.is_docker = os.path.exists('/.dockerenv')
        
        # Detect headless environment (Linux without DISPLAY)
        self.use_keyring = True
        if platform.system() == "Linux" and "DISPLAY" not in os.environ:
             self.use_keyring = False

        if self.is_docker:
            # Inside Docker, we use a file-based encrypted keyring backend 
            # stored in the persistent volume.
            from keyring.backends.file import EncryptedFileKeyring
            kr = EncryptedFileKeyring()
            kr.file_path = str(self.CONFIG_DIR / "vault.cfg")
            keyring.set_keyring(kr)

    def _load_vault(self) -> Dict[str, Any]:
        try:
            with open(self.VAULT_FILE, "r") as f:
                return json.load(f)
        except:
            return {"keys": {}}

    def _save_vault(self, data: Dict[str, Any]):
        with open(self.VAULT_FILE, "w") as f:
            json.dump(data, f, indent=4)

    def find_vault_key(self, search_key: str) -> Optional[str]:
        """
        Find a secret in the vault matching the search_key (fuzzy/alias match).
        Returns the actual secret value if found.
        """
        vault = self._load_vault()
        search_key_norm = search_key.upper()
        
        # 1. Check exact ID match in Vault metadata
        if search_key in vault["keys"]:
            return self.get_key(search_key)
        
        # 2. Search aliases in Vault metadata
        for key_id, meta in vault["keys"].items():
            if search_key_norm == key_id.upper():
                return self.get_key(key_id)
            if search_key_norm in [a.upper() for a in meta.get("aliases", [])]:
                return self.get_key(key_id)
        
        # 3. Fallback: Check Armorer's own environment/config for common matches
        return self.get_key(search_key)

    def save_to_vault(self, name: str, value: str, description: str = "", aliases: list = None):
        """Save a secret to the centralized vault."""
        # 1. Save secret
        self.set_key(name, value)
        
        # 2. Update Metadata
        vault = self._load_vault()
        vault["keys"][name] = {
            "description": description,
            "aliases": aliases or [],
            "last_updated": time.time()
        }
        self._save_vault(vault)

    def load_env(self) -> Dict[str, str]:
        """Loads environment variables from .env file."""
        config = {}
        if self.env_path.exists():
            with open(self.env_path, "r") as f:
                for line in f:
                    line = line.strip()
                    if line and not line.startswith("#") and "=" in line:
                        key, value = line.split("=", 1)
                        config[key.strip()] = value.strip()
        return config
    
    def is_secret(self, key: str) -> bool:
        """Heuristic to determine if a key is a secret."""
        return key.endswith("_KEY") or key.endswith("_SECRET") or "PASSWORD" in key

    def get_key(self, key: str) -> Optional[str]:
        """Get value from keyring (if secret and available) or environment."""
        if self.is_secret(key) and self.use_keyring:
            try:
                val = keyring.get_password(self.SERVICE_NAME, key)
                if val: return val
            except Exception:
                pass # Fallback to env if keyring fails
        
        config = self.load_env()
        return config.get(key) or os.getenv(key)

    def set_key(self, key: str, value: str):
        """Set value in keyring (if secret and available) or .env file."""
        if self.is_secret(key) and self.use_keyring:
            try:
                keyring.set_password(self.SERVICE_NAME, key, value)
                os.environ[key] = value # Update current session
                return
            except Exception as e:
                print(f"Warning: Keyring failed ({e}). Falling back to .env")

        config = self.load_env()
        config[key] = value
        self._write_env(config)
        os.environ[key] = value # Update current session

    def _write_env(self, config: Dict[str, str]):
        """Writes the configuration back to the .env file."""
        with open(self.env_path, "w") as f:
            for key, value in config.items():
                f.write(f"{key}={value}\n")