from unittest.mock import patch
from armorer.installers.openclaw import OpenClawInstaller
from armorer.profiles import RiskProfile, NetworkPolicy, FilesystemPolicy

def test_openclaw_config_generation():
    profile = RiskProfile(
        name="SANDBOXED", description="test", 
        network_policy=NetworkPolicy.WHITELIST, filesystem_policy=FilesystemPolicy.NONE
    )
    installer = OpenClawInstaller(profile, [])
    config = installer._generate_compose()
    
    # Verify Network Policy Effect
    # With NetworkPolicy.WHITELIST (which isn't NONE), network_mode shouldn't be 'none'
    net_mode = config['services']['openclaw'].get('network_mode', 'default')
    assert net_mode != 'none' 
    
    # Verify Filesystem Policy Effect (NONE = no volumes)
    assert len(config['services']['openclaw']['volumes']) == 0

def test_openclaw_install_flow():
    profile = RiskProfile(
        name="SANDBOXED", description="test", 
        network_policy=NetworkPolicy.WHITELIST, filesystem_policy=FilesystemPolicy.NONE
    )
    installer = OpenClawInstaller(profile, [])
    
    with patch("os.makedirs"), patch("builtins.open"), patch("yaml.dump"):
        installer.install()
        # Should succeed without error

def test_openclaw_run_secure(mock_config_manager):
    """Test standalone run with secure credential injection."""
    
    # Mock ConfigManager to return a test key
    mock_conn = mock_config_manager.return_value
    mock_conn.get_key.return_value = "sk-test-key"
    
    with patch("subprocess.run") as mock_run, \
         patch("os.path.exists", return_value=True), \
         patch("os.open"), \
         patch("os.fdopen"), \
         patch("os.makedirs"):
         
         OpenClawInstaller.run_app()
         
         # 1. Verify Docker Compose Up called in correct dir
         mock_run.assert_any_call(["docker", "compose", "up", "-d"], cwd=OpenClawInstaller.OUTPUT_DIR, check=True)
         
         # 2. Verify Key was retrieved from ConfigManager
         mock_conn.get_key.assert_called_with("OPENAI_API_KEY")
