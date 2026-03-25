from armorer.config import ConfigManager


def test_get_armorer_telegram_bot_token_ignores_scoped_openclaw_collision(tmp_path, monkeypatch):
    monkeypatch.setenv("ARMORER_CONFIG_DIR", str(tmp_path / ".armorer"))
    cm = ConfigManager(env_path=tmp_path / ".env")
    cm.set_key("TELEGRAM_BOT_TOKEN", "shared-token")
    cm.save_scoped_secret("openclaw", "TELEGRAM_BOT_TOKEN", "shared-token", description="OpenClaw token")

    assert cm.get_armorer_telegram_bot_token() is None


def test_get_armorer_telegram_bot_token_migrates_unique_legacy_token(tmp_path, monkeypatch):
    monkeypatch.setenv("ARMORER_CONFIG_DIR", str(tmp_path / ".armorer"))
    cm = ConfigManager(env_path=tmp_path / ".env")
    cm.set_key("TELEGRAM_BOT_TOKEN", "armorer-only-token")
    cm.save_scoped_secret("openclaw", "TELEGRAM_BOT_TOKEN", "openclaw-token", description="OpenClaw token")

    assert cm.get_armorer_telegram_bot_token() == "armorer-only-token"
    assert cm.get_key("ARMORER_TELEGRAM_BOT_TOKEN") == "armorer-only-token"
