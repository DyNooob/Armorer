from pathlib import Path


def test_restart_telegram_gateway_process_forces_fresh_gateway(monkeypatch):
    from armorer.cli import core_lifecycle

    monkeypatch.setattr(core_lifecycle, "ensure_task_signing_key", lambda cm: ("signing-key", False))
    monkeypatch.setattr(core_lifecycle, "inspect_named_container", lambda name: {"running": False, "exists": False})

    class _FakeConfig:
        def get_key(self, key: str):
            values = {
                "ARMORER_GATEWAY_TELEGRAM_ENABLED": "true",
            }
            return values.get(key)

        def get_armorer_telegram_bot_token(self):
            return "token-123"

    monkeypatch.setattr(core_lifecycle, "ConfigManager", _FakeConfig)
    monkeypatch.setattr(core_lifecycle, "armorer_config_dir", lambda: Path("/tmp/armorer"))

    calls: list[str] = []
    monkeypatch.setattr(core_lifecycle, "stop_telegram_gateway_process", lambda config_dir=None: calls.append("stop") or True)
    monkeypatch.setattr(core_lifecycle, "ensure_telegram_gateway_autostart", lambda: calls.append("start"))
    monkeypatch.setattr(core_lifecycle, "list_running_telegram_gateway_pids", lambda exclude_pid=None, config_dir=None: [55555, 66666])
    monkeypatch.setattr(core_lifecycle, "_terminate_pid", lambda pid: calls.append(f"kill:{pid}"))

    ok, message = core_lifecycle.restart_telegram_gateway_process()

    assert ok is True
    assert message == "Telegram gateway restarted."
    assert calls[:2] == ["stop", "start"]
    assert "kill:66666" in calls
