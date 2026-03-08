from pathlib import Path

from armorer.security.conversation_guard import ConversationGuard
from armorer.tools.orchestrator import (
    disable_guard_alert_type,
    enable_guard_alert_type,
    get_guard_alert_settings,
    reset_guard_alert_preferences,
    set_guard_alert_verbosity,
)


def test_guard_alert_tools_use_user_scoped_file(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)

    settings = get_guard_alert_settings()
    assert settings["ok"] is True
    assert str(tmp_path / ".armorer" / "guard_settings.json") == settings["settings_file"]


def test_guard_alert_tools_modify_and_reset_settings(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)

    less = set_guard_alert_verbosity("prompt_injection", step=0.2)
    assert "confidence >=" in less["message"]
    disabled = disable_guard_alert_type("data_exfiltration")
    assert "data exfiltration" in disabled["message"].lower()

    settings = ConversationGuard(config_dir=tmp_path / ".armorer").get_guard_settings()
    assert float(settings["alert_flag_thresholds"]["prompt_injection"]) >= 0.2
    assert "data_exfiltration" in settings["disabled_alert_flags"]

    enabled = enable_guard_alert_type("data_exfiltration")
    assert "Enabled proactive-security alerts" in enabled["message"]
    settings = ConversationGuard(config_dir=tmp_path / ".armorer").get_guard_settings()
    assert "data_exfiltration" not in settings["disabled_alert_flags"]

    reset = reset_guard_alert_preferences()
    assert reset["message"] == "Reset proactive-security alert preferences to defaults."
    settings = ConversationGuard(config_dir=tmp_path / ".armorer").get_guard_settings()
    assert settings["alert_flag_thresholds"] == {}
    assert settings["disabled_alert_flags"] == []
