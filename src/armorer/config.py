import os
import platform
import keyring
from pathlib import Path
from typing import Optional, Dict

class ConfigManager:
    """Manages configuration via keyring (for secrets) and .env (for non-secrets)."""
    
    SERVICE_NAME = "armorer"

    def __init__(self, env_path: str = ".env"):
        self.env_path = Path(env_path)
        # Create .env if it doesn't exist
        if not self.env_path.exists():
            with open(self.env_path, "w") as f:
                f.write("# Armorer Configuration\n")

        # Detect headless environment (Linux without DISPLAY)
        self.use_keyring = True
        if platform.system() == "Linux" and "DISPLAY" not in os.environ:
             self.use_keyring = False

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
