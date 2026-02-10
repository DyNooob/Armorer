import os
import sys
import unittest
from unittest.mock import patch, MagicMock
from armorer.config import ConfigManager

class TestConfigManager(unittest.TestCase):
    def setUp(self):
        self.env_path = "test_env"
        if os.path.exists(self.env_path):
            os.remove(self.env_path)

    def tearDown(self):
        if os.path.exists(self.env_path):
            os.remove(self.env_path)

    @patch("armorer.config.platform.system")
    def test_headless_detection(self, mock_system):
        """Test that keyring is disabled on headless Linux."""
        mock_system.return_value = "Linux"
        
        # Safe way to simulate no DISPLAY without clearing PATH etc.
        with patch.dict(os.environ):
            if "DISPLAY" in os.environ:
                del os.environ["DISPLAY"]
            
            config = ConfigManager(env_path=self.env_path)
            self.assertFalse(config.use_keyring, "Keyring should be disabled on headless Linux")

    @patch("armorer.config.platform.system")
    def test_display_detection(self, mock_system):
        """Test that keyring is enabled on Linux with DISPLAY."""
        mock_system.return_value = "Linux"
        
        # Ensure DISPLAY is present
        with patch.dict(os.environ, {"DISPLAY": ":0"}):
            config = ConfigManager(env_path=self.env_path)
            self.assertTrue(config.use_keyring, "Keyring should be enabled on Linux with DISPLAY")

    @patch("armorer.config.keyring")
    @patch("armorer.config.platform.system")
    def test_set_key_headless(self, mock_system, mock_keyring):
        """Test set_key writes to .env and skips keyring in headless mode."""
        mock_system.return_value = "Linux"
        
        with patch.dict(os.environ):
            if "DISPLAY" in os.environ:
                del os.environ["DISPLAY"]
            
            config = ConfigManager(env_path=self.env_path)
            config.set_key("TEST_SECRET_KEY", "secret_value")
            
            # Verify keyring was NOT used
            mock_keyring.set_password.assert_not_called()
            
            # Verify written to .env
            with open(self.env_path, "r") as f:
                content = f.read()
            self.assertIn("TEST_SECRET_KEY=secret_value", content)

    @patch("armorer.config.keyring")
    @patch("armorer.config.platform.system")
    def test_set_key_headful(self, mock_system, mock_keyring):
        """Test set_key uses keyring in headful mode AND writes to .env."""
        mock_system.return_value = "Linux"
    
        with patch.dict(os.environ, {"DISPLAY": ":0"}):
            config = ConfigManager(env_path=self.env_path)
            config.set_key("TEST_SECRET_KEY", "secret_value")
    
            # Verify keyring WAS used
            mock_keyring.set_password.assert_called_with("armorer", "TEST_SECRET_KEY", "secret_value")
    
            # Verify ALSO written to .env (new behavior for visibility/Docker)
            with open(self.env_path, "r") as f:
                content = f.read()
            self.assertIn("TEST_SECRET_KEY=secret_value", content)
    if __name__ == "__main__":
        unittest.main()
