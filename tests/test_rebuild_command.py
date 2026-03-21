from unittest.mock import patch

from typer.testing import CliRunner

from armorer.main import app


runner = CliRunner()


@patch("armorer.main._ensure_armorer_ui_container", return_value=True)
@patch("armorer.main._ensure_host_ui_api_process", return_value=True)
@patch("armorer.main._stop_host_ui_api_process")
@patch("armorer.main._list_running_host_ui_api_pids", return_value=[])
@patch("armorer.main._resolve_managed_host_ui_api_base", return_value="http://127.0.0.1:8788")
@patch("armorer.main._resolve_ui_api_token", return_value="ui-token")
@patch("armorer.main._ensure_armorer_core")
@patch("armorer.main._inspect_named_container", side_effect=[{"exists": True, "running": True, "status": "Up"}, {"exists": True, "running": True, "status": "Up"}])
@patch("armorer.main._ensure_self_docker_image", return_value=True)
@patch("armorer.main.subprocess.run")
def test_rebuild_all_rebuilds_core_ui_and_host_ui_api(
    mock_run,
    mock_ensure_self,
    mock_inspect,
    mock_ensure_core,
    mock_resolve_token,
    mock_list_ui_api_pids,
    mock_resolve_ui_api_base,
    mock_stop_ui_api,
    mock_ensure_ui_api,
    mock_ensure_ui,
):
    result = runner.invoke(app, ["rebuild"])

    assert result.exit_code == 0
    mock_ensure_self.assert_called_once_with(force_rebuild=True)
    mock_ensure_core.assert_called_once()
    mock_list_ui_api_pids.assert_called_once_with("")
    mock_stop_ui_api.assert_not_called()
    mock_ensure_ui_api.assert_called_once_with("http://127.0.0.1:8788", force_restart=True)
    mock_ensure_ui.assert_called_once()


@patch("armorer.main._ensure_armorer_ui_container", return_value=True)
@patch("armorer.main._ensure_host_ui_api_process", return_value=True)
@patch("armorer.main._stop_host_ui_api_process")
@patch("armorer.main._list_running_host_ui_api_pids", return_value=[])
@patch("armorer.main._resolve_managed_host_ui_api_base", return_value="http://127.0.0.1:8788")
@patch("armorer.main._resolve_ui_api_token", return_value="ui-token")
@patch("armorer.main._ensure_armorer_core")
@patch("armorer.main._inspect_named_container", side_effect=[{"exists": True, "running": True, "status": "Up"}, {"exists": True, "running": True, "status": "Up"}])
@patch("armorer.main._ensure_self_docker_image", return_value=True)
@patch("armorer.main.subprocess.run")
def test_rebuild_all_rebuilds_core_and_ui(
    mock_run,
    mock_ensure_self,
    mock_inspect,
    mock_ensure_core,
    mock_resolve_token,
    mock_list_ui_api_pids,
    mock_resolve_ui_api_base,
    mock_stop_ui_api,
    mock_ensure_ui_api,
    mock_ensure_ui,
):
    result = runner.invoke(app, ["rebuild"])

    assert result.exit_code == 0
    mock_ensure_self.assert_called_once_with(force_rebuild=True)
    assert mock_inspect.call_args_list[0].args[0] == "armorer-core"
    assert mock_inspect.call_args_list[1].args[0] == "armorer-ui"
    assert mock_run.call_args_list[0].args[0] == ["docker", "rm", "-f", "armorer-core"]
    assert mock_run.call_args_list[1].args[0] == ["docker", "rm", "-f", "armorer-ui"]
    mock_ensure_core.assert_called_once()
    mock_list_ui_api_pids.assert_called_once_with("")
    mock_ensure_ui_api.assert_called_once()
    mock_ensure_ui.assert_called_once()
    kwargs = mock_ensure_ui.call_args.kwargs
    assert kwargs["default_ui_token"] == "ui-token"
    assert kwargs["force_rebuild"] is True
    assert "api_base" not in kwargs


@patch("armorer.main._ensure_armorer_core")
@patch("armorer.main._inspect_named_container", return_value={"exists": False, "running": False, "status": ""})
@patch("armorer.main._ensure_self_docker_image", return_value=True)
@patch("armorer.main.subprocess.run")
def test_rebuild_core_only_skips_ui(mock_run, mock_ensure_self, mock_inspect, mock_ensure_core):
    with patch("armorer.main._ensure_armorer_ui_container") as mock_ensure_ui:
        with patch("armorer.main._ensure_host_ui_api_process") as mock_ensure_ui_api:
            result = runner.invoke(app, ["rebuild", "core"])

    assert result.exit_code == 0
    mock_ensure_self.assert_called_once_with(force_rebuild=True)
    mock_ensure_core.assert_called_once()
    mock_ensure_ui.assert_not_called()
    mock_ensure_ui_api.assert_not_called()
    mock_run.assert_not_called()


@patch("armorer.main._ensure_armorer_ui_container", return_value=True)
@patch("armorer.main._ensure_host_ui_api_process", return_value=True)
@patch("armorer.main._list_running_host_ui_api_pids", return_value=[])
@patch("armorer.main._resolve_managed_host_ui_api_base", return_value="http://127.0.0.1:8788")
@patch("armorer.main._resolve_ui_api_token", return_value="ui-token")
def test_rebuild_ui_only_skips_core(mock_resolve_token, mock_resolve_ui_api_base, mock_list_ui_api_pids, mock_ensure_ui_api, mock_ensure_ui):
    with patch("armorer.main._ensure_self_docker_image") as mock_ensure_self:
        with patch("armorer.main._ensure_armorer_core") as mock_ensure_core:
            result = runner.invoke(app, ["rebuild", "ui"])

    assert result.exit_code == 0
    mock_ensure_self.assert_not_called()
    mock_ensure_core.assert_not_called()
    mock_resolve_ui_api_base.assert_called_once_with("")
    mock_ensure_ui_api.assert_called_once_with("http://127.0.0.1:8788", force_restart=True)
    mock_ensure_ui.assert_called_once()
    assert "api_base" not in mock_ensure_ui.call_args.kwargs


def test_rebuild_rejects_invalid_target():
    result = runner.invoke(app, ["rebuild", "unknown"])

    assert result.exit_code == 2
    assert "Invalid rebuild target" in result.stdout


@patch("armorer.main._ensure_armorer_ui_container", return_value=True)
@patch("armorer.main._ensure_host_ui_api_process", return_value=True)
@patch("armorer.main._stop_host_ui_api_process")
@patch("armorer.main._list_running_host_ui_api_pids", return_value=[])
@patch("armorer.main._resolve_managed_host_ui_api_base", return_value="http://127.0.0.1:8788")
@patch("armorer.main._resolve_ui_api_token", return_value="ui-token")
@patch("armorer.main._ensure_armorer_core")
@patch("armorer.main._inspect_named_container", side_effect=[{"exists": True, "running": True, "status": "Up"}, {"exists": True, "running": True, "status": "Up"}])
@patch("armorer.main._ensure_self_docker_image", return_value=True)
@patch("armorer.main.subprocess.run")
def test_rebuild_clean_removes_images_before_rebuild(
    mock_run,
    mock_ensure_self,
    mock_inspect,
    mock_ensure_core,
    mock_resolve_token,
    mock_list_ui_api_pids,
    mock_resolve_ui_api_base,
    mock_stop_ui_api,
    mock_ensure_ui_api,
    mock_ensure_ui,
):
    result = runner.invoke(app, ["rebuild", "--clean"])

    assert result.exit_code == 0
    commands = [call.args[0] for call in mock_run.call_args_list]
    assert ["docker", "rm", "-f", "armorer-core"] in commands
    assert ["docker", "rmi", "-f", "armorer-cli"] in commands
    assert ["docker", "rm", "-f", "armorer-ui"] in commands
    assert ["docker", "rmi", "-f", "armorer-ui"] in commands
    mock_ensure_self.assert_called_once_with(force_rebuild=True)
    mock_ensure_core.assert_called_once()
    mock_list_ui_api_pids.assert_called_once_with("")
    mock_stop_ui_api.assert_called_once_with("http://127.0.0.1:8788")
    mock_ensure_ui_api.assert_called_once_with("http://127.0.0.1:8788", force_restart=True)
    mock_ensure_ui.assert_called_once()


@patch("armorer.main._ensure_armorer_ui_container", return_value=True)
@patch("armorer.main._ensure_host_ui_api_process", return_value=True)
@patch("armorer.main._list_running_host_ui_api_pids", return_value=[])
@patch("armorer.main._resolve_managed_host_ui_api_base", return_value="http://127.0.0.1:8788")
@patch("armorer.main._resolve_ui_api_token", return_value="ui-token")
def test_rebuild_ui_honors_explicit_api_base_env(mock_resolve_token, mock_resolve_ui_api_base, mock_list_ui_api_pids, mock_ensure_ui_api, mock_ensure_ui, monkeypatch):
    monkeypatch.setenv("ARMORER_API_BASE", "http://127.0.0.1:8788")

    result = runner.invoke(app, ["rebuild", "ui"])

    assert result.exit_code == 0
    mock_resolve_ui_api_base.assert_called_once_with("http://127.0.0.1:8788")
    mock_ensure_ui_api.assert_called_once_with("http://127.0.0.1:8788", force_restart=True)
    assert mock_ensure_ui.call_args.kwargs["api_base"] == "http://127.0.0.1:8788"


@patch("armorer.main._ensure_armorer_ui_container", return_value=True)
@patch("armorer.main._ensure_host_ui_api_process", return_value=True)
@patch("armorer.main._list_running_host_ui_api_pids", return_value=[])
@patch("armorer.main._resolve_managed_host_ui_api_base", return_value="http://127.0.0.1:8788")
@patch("armorer.main._resolve_ui_api_token", return_value="ui-token")
@patch("armorer.main._ensure_armorer_core")
@patch("armorer.main._inspect_named_container", side_effect=[{"exists": False, "running": False, "status": ""}, {"exists": False, "running": False, "status": ""}])
@patch("armorer.main._ensure_self_docker_image", return_value=True)
@patch("armorer.main.subprocess.run")
def test_rebuild_prune_cleans_builder_cache_before_and_after(
    mock_run,
    mock_ensure_self,
    mock_inspect,
    mock_ensure_core,
    mock_resolve_token,
    mock_list_ui_api_pids,
    mock_resolve_ui_api_base,
    mock_ensure_ui_api,
    mock_ensure_ui,
):
    result = runner.invoke(app, ["rebuild", "--prune"])

    assert result.exit_code == 0
    commands = [call.args[0] for call in mock_run.call_args_list]
    assert commands.count(["docker", "builder", "prune", "-f"]) == 2
    assert commands.count(["docker", "image", "prune", "-f"]) == 2
