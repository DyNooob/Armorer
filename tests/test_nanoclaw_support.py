import json
import socket
import sys
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

from armorer.apps import host_process
from armorer.catalog import resolve_playbook
from armorer.installers.dynamic import DynamicInstaller
from armorer.profiles import FilesystemPolicy, NetworkPolicy, RiskProfile
from armorer.registry import AppMetadata, AppRegistry
from armorer.tools import orchestrator
from armorer.web import services as web_services
from armorer.web.services import _nanoclaw_provider_install_python


def _profile() -> RiskProfile:
    return RiskProfile("TEST", "Test", NetworkPolicy.OPEN, FilesystemPolicy.NONE, False)


def test_nanoclaw_catalog_aliases_resolve_to_host_process_playbook():
    for alias in ("nanoclaw", "NanoClaw", "nanocoai/nanoclaw", "qwibitai/nanoclaw"):
        playbook = resolve_playbook(alias)
        assert playbook is not None
        assert playbook.id == "nanoclaw"
        assert playbook.repo_url == "https://github.com/nanocoai/nanoclaw.git"
        assert playbook.runtime_kind == "host_process"


def test_nanoclaw_host_process_install_registers_without_compose(tmp_path, monkeypatch):
    playbook = resolve_playbook("nanoclaw")
    assert playbook is not None
    install_dir = tmp_path / "nanoclaw"
    install_dir.mkdir()

    installer = DynamicInstaller("nanoclaw", _profile(), [], options={"confirm": False, "run_after_install": False})
    installer.install_dir = install_dir
    installer.instance_name = "nanoclaw"
    installer._active_playbook = playbook
    installer._discover_config_structure = MagicMock(
        return_value={"env": ".env", "main": None, "monitor_targets": [], "monitoring_mode": "file"}
    )
    installer._execute_setup_sequence = MagicMock()
    installer._verify_run_commands = MagicMock(side_effect=lambda commands: commands)
    monkeypatch.setattr(AppRegistry, "REGISTRY_FILE", tmp_path / "registry.json")
    installer.registry = AppRegistry()

    assert installer._install_known_playbook_without_planner() is True

    registered = AppRegistry().get_app("nanoclaw")
    assert registered is not None
    assert registered.agent_id == "nanoclaw"
    assert registered.install_type == "host-process"
    assert registered.install_path == str(install_dir)
    assert {cmd["command"] for cmd in registered.run_commands} >= {
        "bash nanoclaw.sh",
        "corepack pnpm run start",
        "corepack pnpm run ncl",
        "corepack pnpm run typecheck",
    }


def test_nanoclaw_command_jobs_run_from_host_process_install_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    install_dir = tmp_path / "nanoclaw"
    install_dir.mkdir()
    monkeypatch.setattr(AppRegistry, "REGISTRY_FILE", tmp_path / "registry.json")
    registry = AppRegistry()
    registry.add_app(
        AppMetadata(
            name="nanoclaw",
            agent_id="nanoclaw",
            install_path=str(install_dir),
            install_type="host-process",
        )
    )

    marker = install_dir / "addon-marker.txt"
    command = f"{sys.executable} -c \"from pathlib import Path; Path('addon-marker.txt').write_text('ok')\""

    job = orchestrator.start_run_agent_job("nanoclaw", mode="interactive", command=command)

    deadline = time.time() + 10
    status = {}
    while time.time() < deadline:
        status = orchestrator.get_job_status(job["job_id"])
        if status.get("status") in {"completed", "failed"}:
            break
        time.sleep(0.1)

    assert status["status"] == "completed"
    assert "armorer run" not in status["command"]
    assert status["cwd"] == str(install_dir.resolve())
    assert marker.read_text() == "ok"


def test_nanoclaw_provider_addon_fetches_remote_tracking_ref():
    script = _nanoclaw_provider_install_python("codex")

    assert "+providers:refs/remotes/origin/providers" in script
    assert "origin/providers:{file_path}" in script


def test_nanoclaw_setup_prefetches_channels_before_telegram_adapter(tmp_path, monkeypatch):
    app = SimpleNamespace(name="nanoclaw", agent_id="nanoclaw")
    monkeypatch.setattr(web_services, "_resolve_nanoclaw_app", lambda agent: (True, "", app, tmp_path))
    monkeypatch.setattr(web_services, "_nanoclaw_installed_providers", lambda install_dir: ["claude", "codex", "mock"])
    monkeypatch.setattr(web_services, "_update_nanoclaw_primary_group_config", lambda *args, **kwargs: None)
    captured: dict[str, str] = {}

    def fake_start_run_agent_job(agent: str, mode: str = "background", command: str | None = None):
        captured["command"] = command or ""
        return {"ok": True, "job_id": "job-1"}

    monkeypatch.setattr(web_services, "start_run_agent_job", fake_start_run_agent_job)

    result = web_services.apply_nanoclaw_setup(
        "nanoclaw",
        {
            "displayName": "Cristian",
            "agentName": "NanoClaw",
            "provider": "codex",
            "model": "gpt-5.4",
            "enabledChannels": ["telegram"],
            "telegramBotToken": "123456:abcDEF",
        },
    )

    assert result["ok"] is True
    command = captured["command"]
    assert "git fetch origin +channels:refs/remotes/origin/channels" in command
    assert command.index("+channels:refs/remotes/origin/channels") < command.index("setup/add-telegram.sh")


def test_nanoclaw_pairing_reuses_active_job(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    install_dir = tmp_path / "nanoclaw"
    install_dir.mkdir()
    (install_dir / "setup").mkdir()
    (install_dir / "setup" / "pair-telegram.ts").write_text("", encoding="utf-8")
    (install_dir / ".env").write_text("TELEGRAM_BOT_TOKEN=123456:abc\n", encoding="utf-8")
    jobs_dir = tmp_path / ".armorer" / "jobs"
    jobs_dir.mkdir(parents=True)
    job_id = "pair-job-1"
    (jobs_dir / f"{job_id}.json").write_text(
        json.dumps(
            {
                "job_id": job_id,
                "type": "run_agent",
                "status": "running",
                "phase": "running",
                "message": "waiting",
                "command": "bash -c 'corepack pnpm exec tsx setup/index.ts --step pair-telegram'",
                "cwd": str(install_dir.resolve()),
                "started_at": time.time(),
                "heartbeat_at": time.time(),
                "recent_output": [],
            }
        ),
        encoding="utf-8",
    )
    app = SimpleNamespace(name="nanoclaw", agent_id="nanoclaw")
    monkeypatch.setattr(web_services, "_resolve_nanoclaw_app", lambda agent: (True, "", app, install_dir))
    start_job = MagicMock(return_value={"ok": True, "job_id": "new-job"})
    monkeypatch.setattr(web_services, "start_run_agent_job", start_job)

    result = web_services.start_nanoclaw_telegram_pairing("nanoclaw")

    assert result["ok"] is True
    assert result["job_id"] == job_id
    assert result["reused"] is True
    start_job.assert_not_called()


def test_nanoclaw_pairing_verifies_native_database_module_before_rebuild(tmp_path, monkeypatch):
    install_dir = tmp_path / "nanoclaw"
    install_dir.mkdir()
    (install_dir / "setup").mkdir()
    (install_dir / "setup" / "pair-telegram.ts").write_text("", encoding="utf-8")
    (install_dir / ".env").write_text("TELEGRAM_BOT_TOKEN=123456:abc\n", encoding="utf-8")
    app = SimpleNamespace(name="nanoclaw", agent_id="nanoclaw")
    monkeypatch.setattr(web_services, "_resolve_nanoclaw_app", lambda agent: (True, "", app, install_dir))
    monkeypatch.setattr(web_services, "_active_nanoclaw_telegram_pairing_job", lambda install_dir: None)
    monkeypatch.setattr(host_process, "host_process_status", lambda alias: {"state": "running"})
    captured: dict[str, str] = {}

    def fake_start_run_agent_job(agent: str, mode: str = "background", command: str | None = None):
        captured["command"] = command or ""
        return {"ok": True, "job_id": "pair-job"}

    monkeypatch.setattr(web_services, "start_run_agent_job", fake_start_run_agent_job)

    result = web_services.start_nanoclaw_telegram_pairing("nanoclaw")

    assert result["ok"] is True
    assert "node -e" in captured["command"]
    assert "better-sqlite3" in captured["command"]
    assert "corepack pnpm rebuild better-sqlite3" in captured["command"]
    assert captured["command"].index("node -e") < captured["command"].index("pnpm rebuild better-sqlite3")
    assert captured["command"].index("pnpm rebuild better-sqlite3") < captured["command"].index("--step pair-telegram")


def test_host_process_runtime_state_reports_running_and_stops(tmp_path, monkeypatch):
    monkeypatch.setenv("ARMORER_CONFIG_DIR", str(tmp_path / ".armorer"))
    state = host_process.start_host_process(
        alias="nanoclaw",
        agent_id="nanoclaw",
        install_dir=tmp_path,
        command="python3 -c 'import time; time.sleep(60)'",
    )

    assert state["pid"] > 0
    status = host_process.host_process_status("nanoclaw")
    assert status["state"] == "running"
    assert Path(status["log_path"]).exists()

    stopped = host_process.stop_host_process("nanoclaw")
    assert stopped["ok"] is True
    assert host_process.host_process_status("nanoclaw")["state"] == "not_running"


def test_nanoclaw_host_process_selects_free_webhook_port(tmp_path, monkeypatch):
    monkeypatch.setenv("ARMORER_CONFIG_DIR", str(tmp_path / ".armorer"))
    occupied = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    occupied.bind(("127.0.0.1", 0))
    occupied.listen(1)
    occupied_port = str(occupied.getsockname()[1])
    try:
        state = host_process.start_host_process(
            alias="nanoclaw",
            agent_id="nanoclaw",
            install_dir=tmp_path,
            command="python3 -c 'import time; time.sleep(60)'",
            env={"WEBHOOK_PORT": occupied_port},
        )
        selected = state["host_process"]["managed_env"]["WEBHOOK_PORT"]
        assert selected != occupied_port
        assert int(selected) > 0
    finally:
        host_process.stop_host_process("nanoclaw")
        occupied.close()


def test_nanoclaw_child_container_detection_is_conservative(monkeypatch, tmp_path):
    output = "\n".join(
        [
            "abc123\tnanoclaw-agent-1\tUp 2 minutes\tnanoclaw:latest\t\t\t" + str(tmp_path) + "\t",
            "def456\tnanoclaw-random\tUp 2 minutes\tnanoclaw:latest\t\t\t\t",
            "ghi789\tother\tUp 2 minutes\tworker:latest\t" + str(tmp_path) + "\t\t\t",
        ]
    )

    monkeypatch.setattr(
        host_process.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(returncode=0, stdout=output, stderr=""),
    )

    observed = host_process.nanoclaw_child_containers(alias="nanoclaw", agent_id="nanoclaw", install_dir=tmp_path)
    assert [item["name"] for item in observed] == ["nanoclaw-agent-1", "nanoclaw-random", "other"]
    assert [item["confident"] for item in observed] == [True, False, True]

    confident = host_process.nanoclaw_child_containers(
        alias="nanoclaw",
        agent_id="nanoclaw",
        install_dir=tmp_path,
        confident_only=True,
    )
    assert [item["id"] for item in confident] == ["abc123", "ghi789"]


def test_structured_status_reports_host_process_without_compose(monkeypatch, tmp_path):
    app = AppMetadata(
        name="nanoclaw",
        agent_id="nanoclaw",
        install_path=str(tmp_path),
        install_type="host-process",
    )
    monkeypatch.setattr(
        host_process,
        "host_process_status",
        lambda alias: {"state": "running", "pid": 123, "log_path": "/tmp/nanoclaw.log"},
    )
    monkeypatch.setattr(host_process, "nanoclaw_child_containers", lambda *args, **kwargs: [])

    status = orchestrator._collect_agent_statuses([app])["nanoclaw"]

    assert status["state"] == "running"
    assert status["summary"] == "Running (host process)"
    assert status["pid"] == 123
