from pathlib import Path
from unittest.mock import patch

from armorer.apps.openclaw.provider_auth import (
    ProviderAuthSession,
    _auth_redirect_details,
    _meaningful_recent_output,
    _provider_runtime_preflight,
    _refresh_session_state,
    provider_auth_statuses,
    start_provider_auth_session,
)
from armorer.apps.openclaw.runtime_cli import openclaw_requires_passthrough_run


def test_meaningful_recent_output_compacts_interactive_noise():
    noisy = (
        "[openai-codex] Failed to bind http://127.0.0.1:1455 ( EADDRINUSE ) Falling back to manual paste.\n"
        "\x1b[32m◇\x1b[39m  OAuth URL ready\n"
        "h\n"
        "t\n"
        "t\n"
        "p\n"
        "s\n"
        ":\n"
        "Paste the authorization code (or full redirect URL):\n"
    )

    output = _meaningful_recent_output(
        noisy,
        auth_url="https://auth.openai.com/oauth/authorize?foo=bar",
        needs_input=True,
    )

    assert any("OAuth URL ready" in item for item in output)
    assert any("Paste the authorization code" in item for item in output)
    assert not any(item == "h" for item in output)


def test_auth_redirect_details_flags_localhost_callback_as_manual_capture():
    redirect_uri, redirect_host, manual_capture_required = _auth_redirect_details(
        "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback"
    )

    assert redirect_uri == "http://localhost:1455/auth/callback"
    assert redirect_host == "localhost"
    assert manual_capture_required is True


@patch("armorer.apps.openclaw.provider_auth._run_openclaw_cli_json")
def test_provider_auth_statuses_use_armorer_run_alias_commands(mock_run, tmp_path):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    mock_run.return_value.returncode = 0
    mock_run.return_value.stdout = '{"auth":{"missingProvidersInUse":["openai-codex"],"oauth":{"providers":[]}}}'
    mock_run.return_value.stderr = ""

    status = provider_auth_statuses(install_dir, "myclaw")["openai-codex"]

    assert status["login_command"] == "armorer run myclaw -- models auth login --provider openai-codex"
    assert status["check_command"] == "armorer run myclaw -- models status --json"
    assert status["status"] == "missing"
    assert status["action_label"] == "Verify Codex login"
    assert status["setup_kind"] == "cli_oauth"
    assert "armorer run myclaw -- models auth login --provider openai-codex" in status["message"]
    mock_run.assert_called_once_with(install_dir, ["models", "status", "--json"])


@patch("armorer.apps.openclaw.provider_auth._run_openclaw_cli_json")
def test_provider_auth_statuses_explains_runtime_timeout(mock_run, tmp_path):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    mock_run.return_value.returncode = 124
    mock_run.return_value.stdout = ""
    mock_run.return_value.stderr = "Timed out after 4s while running: models status --json"

    status = provider_auth_statuses(install_dir, "openclaw")["openai-codex"]

    assert status["ready"] is False
    assert status["status"] == "runtime_timeout"
    assert "still starting" in status["message"]
    assert status["checked"] is False


@patch("armorer.apps.openclaw.provider_auth.load_compose_services")
@patch("armorer.apps.openclaw.provider_auth._run_openclaw_cli_json")
def test_provider_runtime_preflight_reports_missing_docker(mock_run, mock_load_services, tmp_path):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    mock_load_services.return_value = {"openclaw-cli": {}}
    mock_run.return_value.returncode = 1
    mock_run.return_value.stdout = ""
    mock_run.return_value.stderr = "Cannot connect to the Docker daemon at unix:///var/run/docker.sock"

    ok, message = _provider_runtime_preflight(install_dir, "openai-codex")

    assert ok is False
    assert "Docker is not available" in message


@patch("armorer.apps.openclaw.provider_auth._provider_runtime_preflight")
def test_start_provider_auth_session_checks_runtime_before_start(mock_preflight, tmp_path):
    install_dir = tmp_path / "openclaw"
    install_dir.mkdir()
    mock_preflight.return_value = (False, "OpenClaw is installed but not running yet.")

    result = start_provider_auth_session("openclaw", install_dir, "openai-codex")

    assert result["ok"] is False
    assert result["message"] == "OpenClaw is installed but not running yet."


def test_provider_auth_session_snapshot_uses_clean_recent_output():
    session = ProviderAuthSession(
        session_id="sess-1",
        agent="openclaw",
        provider="openai-codex",
        install_dir=Path("/tmp/openclaw"),
        process=None,  # type: ignore[arg-type]
        master_fd=0,
        login_command=["models", "auth", "login", "--provider", "openai-codex"],
        started_at=1.0,
        auth_url="https://auth.openai.com/oauth/authorize?foo=bar",
        needs_input=True,
        output="OAuth URL ready\nPaste the authorization code (or full redirect URL):\n",
    )

    snapshot = session.snapshot()

    assert "OAuth URL ready" in snapshot["recent_output"]
    assert "Paste the authorization code (or full redirect URL):" in snapshot["recent_output"]
    assert not any(len(item) == 1 for item in snapshot["recent_output"])


@patch("armorer.apps.openclaw.provider_auth._read_session_output")
def test_refresh_session_state_does_not_reuse_old_prompt_after_submit(mock_read_output):
    class _Proc:
        def poll(self):
            return None

    session = ProviderAuthSession(
        session_id="sess-2",
        agent="openclaw",
        provider="openai-codex",
        install_dir=Path("/tmp/openclaw"),
        process=_Proc(),  # type: ignore[arg-type]
        master_fd=0,
        login_command=["models", "auth", "login", "--provider", "openai-codex"],
        started_at=1.0,
        state="running",
        output="OAuth URL ready\nPaste the authorization code (or full redirect URL):\n",
        prompt_scan_offset=len("OAuth URL ready\nPaste the authorization code (or full redirect URL):\n"),
    )

    _refresh_session_state(session)

    assert session.state == "running"
    assert session.needs_input is False
    mock_read_output.assert_called_once_with(session)


def test_openclaw_requires_passthrough_run_for_models_auth_and_status():
    assert openclaw_requires_passthrough_run(["models", "auth", "login", "--provider", "openai-codex"]) is True
    assert openclaw_requires_passthrough_run(["models", "status", "--json"]) is True
    assert openclaw_requires_passthrough_run(["status"]) is False
