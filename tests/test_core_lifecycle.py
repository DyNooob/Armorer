from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from armorer.cli.core_lifecycle import SelfDockerImageStatus, ensure_armorer_core


@patch("armorer.cli.core_lifecycle.ConfigManager", create=True)
@patch("armorer.cli.core_lifecycle._proactive_settings")
@patch("armorer.cli.core_lifecycle.ensure_self_docker_image")
@patch("armorer.cli.core_lifecycle.inspect_named_container")
@patch("armorer.cli.core_lifecycle.os.path.exists", return_value=False)
@patch("armorer.cli.core_lifecycle.subprocess.run")
def test_ensure_armorer_core_runs_container_with_user_scoped_config_mount(
    mock_run,
    mock_exists,
    mock_inspect,
    mock_ensure_image,
    mock_proactive_settings,
    mock_config_cls,
    tmp_path,
):
    src_dir = tmp_path / "src" / "armorer"
    src_dir.mkdir(parents=True)
    (src_dir / "core.py").write_text("print('core')\n")
    config_dir = tmp_path / ".armorer"
    config_dir.mkdir(parents=True, exist_ok=True)

    mock_exists.side_effect = lambda path: False
    mock_inspect.return_value = {"exists": False, "running": False, "status": ""}
    mock_ensure_image.return_value = True
    mock_proactive_settings.return_value = {
        "telegram_alert_chat_id": "123",
        "telegram_admin_chat_ids": ["123"],
        "telegram_admin_user_ids": ["456"],
        "telegram_allow_unconfigured_admins": False,
    }

    cfg = MagicMock()
    values = {
        "TELEGRAM_ALERT_CHAT_ID": "123",
        "ARMORER_TELEGRAM_ADMIN_CHAT_IDS": "123",
        "ARMORER_TELEGRAM_ADMIN_USER_IDS": "456",
        "ARMORER_TELEGRAM_ALLOW_UNCONFIGURED_ADMINS": "false",
        "ARMORER_CONFIRM_TTL_S": "60",
    }
    cfg.get_key.side_effect = lambda key: values.get(key, "")
    cfg.find_vault_key.return_value = "999:token"
    mock_config_cls.return_value = cfg
    mock_run.side_effect = [
        SimpleNamespace(returncode=0, stdout="1.41\n", stderr=""),
        SimpleNamespace(returncode=0, stdout=b"", stderr=b""),
    ]

    with (
        patch("armorer.cli.core_lifecycle.resolve_armorer_project_root", return_value=tmp_path),
        patch("armorer.cli.core_lifecycle.armorer_config_dir", return_value=config_dir),
        patch("armorer.cli.core_lifecycle.list_running_host_core_pids", return_value=[]),
        patch("armorer.cli.core_lifecycle.docker_image_status", return_value=SelfDockerImageStatus(exists=True, needs_rebuild=False)),
        patch("armorer.cli.core_lifecycle._docker_socket_group_id", return_value=999),
        patch("armorer.cli.core_lifecycle.os.getuid", return_value=501),
        patch("armorer.cli.core_lifecycle.os.getgid", return_value=20),
    ):
        ensure_armorer_core()

    docker_commands = [call.args[0] for call in mock_run.call_args_list]
    run_cmd = next(cmd for cmd in docker_commands if cmd[:3] == ["docker", "run", "-d"])

    assert f"{config_dir}:/armorer-config:rw" in run_cmd
    assert "ARMORER_CONFIG_DIR=/armorer-config" in run_cmd
    assert "--user" in run_cmd
    assert "501:20" in run_cmd
    assert "--group-add" in run_cmd
    assert "999" in run_cmd
