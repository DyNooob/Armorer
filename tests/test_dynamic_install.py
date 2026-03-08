from types import SimpleNamespace
from unittest.mock import MagicMock, patch
import pytest
from armorer.agent_sdk import Status
from armorer.config import ConfigManager
from armorer.installers.dynamic import DynamicInstaller
from armorer.installers.schemas import ExecutionResult
from armorer.profiles import RiskProfile, NetworkPolicy, FilesystemPolicy
from armorer.registry import AppRegistry, AppMetadata


@pytest.fixture(autouse=True)
def isolate_armorer_state(tmp_path, monkeypatch):
    armorer_home = tmp_path / ".armorer"
    monkeypatch.setattr(ConfigManager, "CONFIG_DIR", armorer_home)
    monkeypatch.setattr(ConfigManager, "VAULT_FILE", armorer_home / "vault.json")
    monkeypatch.setattr(AppRegistry, "REGISTRY_FILE", armorer_home / "registry.json")


@patch("armorer.knowledge.KnowledgeBase")
@patch("armorer.installers.dynamic.InstallerGraphBuilder")
@patch("subprocess.run")
def test_dynamic_install_flow(mock_subprocess, mock_builder_class, mock_kb_class, tmp_path):
    mock_kb = MagicMock()
    mock_kb.get.return_value = ""
    mock_kb_class.return_value = mock_kb

    # Mock subprocess.run to return successful for docker commands
    def sub_run_side_effect(cmd, **kwargs):
        m = MagicMock()
        m.returncode = 0
        m.stdout = ""
        m.stderr = ""
        # Simulate successful config and pull
        return m
    mock_subprocess.side_effect = sub_run_side_effect

    # Setup Installer
    profile = RiskProfile("TEST", "Test Profile", NetworkPolicy.OPEN, FilesystemPolicy.NONE, False)
    
    # Use a temporary registry location
    with patch("armorer.registry.AppRegistry.REGISTRY_FILE", tmp_path / "registry.json"):
        captured = {}

        def builder_side_effect(*args, **kwargs):
            installer = kwargs["installer_instance"]
            captured["installer"] = installer
            builder = MagicMock()

            def fake_swarm(task):
                del task
                installer._prepare_files(
                    {
                        "docker-compose": "version: '3'\nservices:\n  redis:\n    image: redis:alpine\n",
                        "run_commands": [],
                        "intent_checklist": [],
                        "use_existing": False,
                    }
                )
                installer._register(is_git=False, run_commands=[])
                return SimpleNamespace(
                    status=Status.COMPLETED,
                    results={
                        "stabilizer": SimpleNamespace(
                            result=SimpleNamespace(
                                structured_output=ExecutionResult(
                                    success=True,
                                    message="Provisioning complete",
                                    access_urls=[],
                                )
                            )
                        )
                    },
                )

            builder.build.return_value = fake_swarm
            return builder

        mock_builder_class.side_effect = builder_side_effect

        installer = DynamicInstaller("test-redis", profile, [], options={"confirm": False})
        
        # Override install_dir to tmp_path
        installer.install_dir = tmp_path / "test-redis"
        installer._lock_dir = tmp_path / ".armorer" / "locks"
        installer._install_lock_path = installer._lock_dir / "test-redis.lock"
        
        # Execute
        installer.install()

        # Verify the graph entrypoint was used
        assert mock_builder_class.called
        
        # Verify File Creation
        assert (tmp_path / "test-redis" / "docker-compose.yml").exists()
        
        # Verify Subprocess Execution (docker compose up)
        mock_subprocess.assert_called()
        
        # Verify Registry
        registry = AppRegistry()
        # Since we mocked the whole registry class behavior indirectly via file path, 
        # let's verify if the file was written to or if the method was called.
        # However, `AppRegistry` in `dynamic.py` is instantiated.
        # Let's inspect the `registry.json` content in tmp_path
        import json
        with open(tmp_path / "registry.json", "r") as f:
            data = json.load(f)
            assert "test-redis" in data
