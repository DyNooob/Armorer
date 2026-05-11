from types import SimpleNamespace
from unittest.mock import patch

from armorer.cli.core_lifecycle import (
    _process_matches_armorer_config_dir,
    _UI_DOCKER_IMAGE,
    _ensure_host_ui_api_process,
    docker_image_status,
    ensure_armorer_ui_container,
    ensure_self_docker_image,
    resolve_armorer_project_root,
    resolve_managed_host_ui_api_base,
    should_skip_self_dockerize,
    stop_host_ui_api_process,
    self_docker_image_status,
)


def test_resolve_armorer_project_root_respects_env_override(monkeypatch, tmp_path):
    monkeypatch.setenv("ARMORER_PROJECT_ROOT", str(tmp_path))

    assert resolve_armorer_project_root() == tmp_path.resolve()


@patch("armorer.cli.core_lifecycle.subprocess.run")
def test_self_docker_image_status_detects_fingerprint_drift(mock_run, tmp_path):
    with patch("armorer.cli.core_lifecycle._docker_build_fingerprint", return_value="fp-new"):
        mock_run.side_effect = [
            SimpleNamespace(returncode=0, stdout="[]", stderr=""),
            SimpleNamespace(returncode=0, stdout="fp-old\n", stderr=""),
        ]
        status = self_docker_image_status(tmp_path)

    assert status.exists is True
    assert status.needs_rebuild is True
    assert "Docker-relevant files changed" in status.reason


@patch("armorer.cli.core_lifecycle.subprocess.run")
def test_ui_docker_image_status_detects_missing_fingerprint_label(mock_run, tmp_path):
    with patch("armorer.cli.core_lifecycle._docker_build_fingerprint", return_value="fp-ui"):
        mock_run.side_effect = [
            SimpleNamespace(returncode=0, stdout="[]", stderr=""),
            SimpleNamespace(returncode=0, stdout="<no value>\n", stderr=""),
        ]
        status = docker_image_status(tmp_path, _UI_DOCKER_IMAGE)

    assert status.exists is True
    assert status.needs_rebuild is True
    assert "predates rebuild tracking" in status.reason


@patch("armorer.cli.core_lifecycle.subprocess.run")
def test_ensure_self_docker_image_reuses_existing_image_when_fingerprint_matches(mock_run, tmp_path):
    with patch("armorer.cli.core_lifecycle._docker_build_fingerprint", return_value="fp-1"):
        mock_run.side_effect = [
            SimpleNamespace(returncode=0, stdout="[]", stderr=""),
            SimpleNamespace(returncode=0, stdout="fp-1\n", stderr=""),
        ]

        assert ensure_self_docker_image(tmp_path) is True

    assert mock_run.call_count == 2
    assert mock_run.call_args_list[0].args[0][:3] == ["docker", "image", "inspect"]
    assert mock_run.call_args_list[1].args[0][:3] == ["docker", "image", "inspect"]


@patch("armorer.cli.core_lifecycle.ui_confirm", return_value=True)
@patch("armorer.cli.core_lifecycle.subprocess.run")
def test_ensure_self_docker_image_rebuilds_when_fingerprint_drifts(mock_run, mock_confirm, tmp_path):
    with patch("armorer.cli.core_lifecycle._docker_build_fingerprint", return_value="fp-new"):
        with patch("armorer.cli.core_lifecycle.sys.stdin.isatty", return_value=True):
            with patch("armorer.cli.core_lifecycle.sys.stdout.isatty", return_value=True):
                mock_run.side_effect = [
                    SimpleNamespace(returncode=0, stdout="[]", stderr=""),
                    SimpleNamespace(returncode=0, stdout="fp-old\n", stderr=""),
                    SimpleNamespace(returncode=0, stdout="", stderr=""),
                ]

                assert ensure_self_docker_image(tmp_path) is True

    build_cmd = mock_run.call_args_list[-1].args[0]
    assert build_cmd[:3] == ["docker", "build", "-t"]
    assert "--build-arg" not in build_cmd
    assert "--label" in build_cmd
    assert any("armorer.build_fingerprint=fp-new" in str(part) for part in build_cmd)
    mock_confirm.assert_called_once()


@patch("armorer.cli.core_lifecycle.subprocess.run")
def test_ensure_self_docker_image_does_not_pass_external_guard_build_arg(mock_run, tmp_path):
    mock_run.side_effect = [
        SimpleNamespace(returncode=1, stdout="", stderr=""),
        SimpleNamespace(returncode=0, stdout="", stderr=""),
    ]
    assert ensure_self_docker_image(tmp_path, force_rebuild=True) is True

    build_cmd = mock_run.call_args_list[-1].args[0]
    assert "--build-arg" not in build_cmd


@patch("armorer.cli.core_lifecycle.ui_confirm", return_value=False)
@patch("armorer.cli.core_lifecycle.console.print")
@patch("armorer.cli.core_lifecycle.subprocess.run")
def test_ensure_self_docker_image_can_skip_prompted_rebuild(mock_run, mock_print, mock_confirm, tmp_path):
    with patch("armorer.cli.core_lifecycle._docker_build_fingerprint", return_value="fp-new"):
        with patch("armorer.cli.core_lifecycle.sys.stdin.isatty", return_value=True):
            with patch("armorer.cli.core_lifecycle.sys.stdout.isatty", return_value=True):
                mock_run.side_effect = [
                    SimpleNamespace(returncode=0, stdout="[]", stderr=""),
                    SimpleNamespace(returncode=0, stdout="fp-old\n", stderr=""),
                ]

                assert ensure_self_docker_image(tmp_path) is True

    assert mock_run.call_count == 2
    printed = " ".join(" ".join(map(str, call.args)) for call in mock_print.call_args_list)
    assert "may be stale" in printed
    mock_confirm.assert_called_once()


@patch("armorer.cli.core_lifecycle.inspect_named_container")
@patch("armorer.cli.core_lifecycle.docker_runner.docker_rm")
@patch("armorer.cli.core_lifecycle._ensure_host_ui_api_process", return_value=True)
@patch("armorer.cli.core_lifecycle.resolve_managed_host_ui_api_base", return_value="http://127.0.0.1:8788")
@patch("armorer.cli.core_lifecycle.subprocess.run")
def test_ensure_armorer_ui_container_rebuilds_when_image_is_stale(
    mock_run,
    mock_resolve_ui_api_base,
    mock_ensure_ui_api,
    mock_rm,
    mock_inspect,
    tmp_path,
):
    ui_dir = tmp_path / "web" / "armorer-ui-selfhost"
    ui_dir.mkdir(parents=True)
    (ui_dir / "Dockerfile").write_text("FROM node:20-alpine\n")
    mock_inspect.side_effect = [
        {"exists": True, "running": True, "status": "Up"},
    ]
    mock_rm.return_value = SimpleNamespace(ok=True, stdout="", stderr="")

    with patch("armorer.cli.core_lifecycle.resolve_armorer_project_root", return_value=tmp_path):
        with patch("armorer.cli.core_lifecycle.docker_image_status", return_value=SimpleNamespace(exists=True, needs_rebuild=True, reason="UI changed")):
            with patch("armorer.cli.core_lifecycle._docker_build_fingerprint", return_value="fp-ui"):
                mock_run.side_effect = [
                    SimpleNamespace(returncode=0, stdout="", stderr=""),
                    SimpleNamespace(returncode=0, stdout="", stderr=""),
                ]
                assert ensure_armorer_ui_container() is True

    mock_resolve_ui_api_base.assert_called_once_with("")
    mock_ensure_ui_api.assert_called_once_with(
        "http://127.0.0.1:8788",
        force_restart=False,
        project_root=tmp_path,
    )
    assert mock_rm.called
    build_cmd = mock_run.call_args_list[0].args[0]
    assert build_cmd[:3] == ["docker", "build", "-t"]
    assert _UI_DOCKER_IMAGE in build_cmd
    assert any("armorer.build_fingerprint=fp-ui" in str(part) for part in build_cmd)


@patch("armorer.cli.core_lifecycle._ensure_host_ui_api_process", return_value=False)
@patch("armorer.cli.core_lifecycle.resolve_managed_host_ui_api_base", return_value="http://127.0.0.1:8788")
@patch("armorer.cli.core_lifecycle.subprocess.run")
def test_ensure_armorer_ui_container_aborts_when_ui_api_cannot_start(
    mock_run,
    mock_resolve_ui_api_base,
    mock_ensure_ui_api,
    tmp_path,
):
    ui_dir = tmp_path / "web" / "armorer-ui-selfhost"
    ui_dir.mkdir(parents=True)
    (ui_dir / "Dockerfile").write_text("FROM node:20-alpine\n")

    with patch("armorer.cli.core_lifecycle.resolve_armorer_project_root", return_value=tmp_path):
        assert ensure_armorer_ui_container(force_rebuild=True) is False

    mock_resolve_ui_api_base.assert_called_once_with("")
    mock_ensure_ui_api.assert_called_once_with(
        "http://127.0.0.1:8788",
        force_restart=True,
        project_root=tmp_path,
    )
    mock_run.assert_not_called()


@patch("armorer.cli.core_lifecycle.subprocess.run")
def test_resolve_managed_host_ui_api_base_prefers_local_explicit_env(mock_run):
    resolved = resolve_managed_host_ui_api_base("http://0.0.0.0:9999")

    assert resolved == "http://127.0.0.1:9999"
    mock_run.assert_not_called()


@patch("armorer.cli.core_lifecycle.subprocess.run")
def test_resolve_managed_host_ui_api_base_discovers_running_process_port(mock_run):
    mock_run.side_effect = [
        SimpleNamespace(returncode=0, stdout="123 /usr/bin/python -m uvicorn armorer.web.api:app --host 0.0.0.0 --port 8899\n", stderr=""),
        SimpleNamespace(returncode=0, stdout="/usr/bin/python -m uvicorn armorer.web.api:app --host 0.0.0.0 --port 8899\n", stderr=""),
    ]

    resolved = resolve_managed_host_ui_api_base("")

    assert resolved == "http://127.0.0.1:8899"


def test_stop_host_ui_api_process_removes_tracked_pid_and_fingerprint(tmp_path):
    config_dir = tmp_path / ".armorer"
    config_dir.mkdir(exist_ok=True)
    (config_dir / "ui-api.pid").write_text("123")
    (config_dir / "ui-api.fingerprint").write_text("fp")

    with patch("armorer.cli.core_lifecycle.armorer_config_dir", return_value=config_dir):
        with patch("armorer.cli.core_lifecycle.list_running_host_ui_api_pids", return_value=[456]):
            with patch("armorer.cli.core_lifecycle._terminate_pid") as mock_terminate:
                stop_host_ui_api_process("http://0.0.0.0:8788")

    assert mock_terminate.call_args_list[0].args[0] == 123
    assert mock_terminate.call_args_list[1].args[0] == 456
    assert not (config_dir / "ui-api.pid").exists()
    assert not (config_dir / "ui-api.fingerprint").exists()


def test_ensure_host_ui_api_process_restarts_when_backend_fingerprint_changes(tmp_path):
    config_dir = tmp_path / ".armorer"
    config_dir.mkdir(exist_ok=True)
    logs_dir = config_dir / "logs"
    logs_dir.mkdir()
    (config_dir / "ui-api.pid").write_text("123")
    (config_dir / "ui-api.fingerprint").write_text("fp-old")

    class DummyResponse:
        status = 200

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

    with patch("armorer.cli.core_lifecycle.armorer_config_dir", return_value=config_dir):
        with patch("armorer.cli.core_lifecycle._ui_api_build_fingerprint", return_value="fp-new"):
            with patch("armorer.cli.core_lifecycle.is_pid_alive", return_value=True):
                with patch("armorer.cli.core_lifecycle.list_running_host_ui_api_pids", return_value=[456]):
                    with patch("armorer.cli.core_lifecycle._terminate_pid") as mock_terminate:
                        with patch("armorer.cli.core_lifecycle.urlopen", side_effect=[RuntimeError("down"), DummyResponse()]):
                            with patch("armorer.cli.core_lifecycle.subprocess.Popen", return_value=SimpleNamespace(pid=789)) as mock_popen:
                                assert _ensure_host_ui_api_process("http://127.0.0.1:8788", project_root=tmp_path) is True

    assert mock_terminate.call_args_list[0].args[0] == 123
    assert mock_terminate.call_args_list[1].args[0] == 456
    assert mock_popen.called
    assert (config_dir / "ui-api.pid").read_text() == "789"
    assert (config_dir / "ui-api.fingerprint").read_text() == "fp-new"


def test_should_skip_self_dockerize_for_host_managed_commands():
    assert should_skip_self_dockerize(["--help"]) is True
    assert should_skip_self_dockerize(["app", "--help"]) is True
    assert should_skip_self_dockerize(["list"]) is True
    assert should_skip_self_dockerize(["config"]) is True
    assert should_skip_self_dockerize(["rebuild", "all", "--clean"]) is True
    assert should_skip_self_dockerize(["ui-api"]) is True
    assert should_skip_self_dockerize(["core", "status"]) is True
    assert should_skip_self_dockerize(["core", "restart"]) is True
    assert should_skip_self_dockerize(["run", "agent"]) is False


@patch("armorer.cli.core_lifecycle.subprocess.run")
def test_process_matches_armorer_config_dir_uses_home_env(mock_run, tmp_path):
    config_dir = tmp_path / ".armorer"
    config_dir.mkdir(exist_ok=True)
    mock_run.return_value = SimpleNamespace(
        returncode=0,
        stdout=f"PID=123 HOME={tmp_path} USER=tester",
        stderr="",
    )

    assert _process_matches_armorer_config_dir(123, config_dir) is True


@patch("armorer.cli.core_lifecycle.subprocess.run")
def test_list_running_host_core_pids_detects_module_style_process(mock_run, tmp_path):
    config_dir = tmp_path / ".armorer"
    config_dir.mkdir(exist_ok=True)

    mock_run.return_value = SimpleNamespace(
        returncode=0,
        stdout="123 /usr/bin/python3 -m armorer.core\n",
        stderr="",
    )

    with patch(
        "armorer.cli.core_lifecycle._process_matches_armorer_config_dir",
        return_value=True,
    ):
        from armorer.cli.core_lifecycle import list_running_host_core_pids

        assert list_running_host_core_pids(config_dir=config_dir) == [123]
