from pathlib import Path

from armorer.config import ConfigManager
from armorer.security.credential_capture import intercept_gateway_credential_submission


def test_intercept_gateway_credential_submission_saves_scoped_assignment(tmp_path, monkeypatch):
    config_dir = tmp_path / ".armorer"
    monkeypatch.setenv("ARMORER_CONFIG_DIR", str(config_dir))

    result = intercept_gateway_credential_submission(
        config_dir=config_dir,
        source="telegram",
        metadata={"provider": "telegram"},
        prompt="OPENAI_API_KEY=sk-test-secret-value-1234567890",
        app_scope_hint="openclaw",
    )

    cm = ConfigManager(env_path=str(config_dir / ".env"))
    assert result.handled is True
    assert result.should_submit is False
    assert result.key_name == "OPENAI_API_KEY"
    assert cm.get_scoped_secret("openclaw", "OPENAI_API_KEY", fallback_to_global=False) == "sk-test-secret-value-1234567890"
    assert "securely stored" in result.user_notice.lower()


def test_intercept_gateway_credential_submission_saves_quoted_x_credentials(tmp_path, monkeypatch):
    config_dir = tmp_path / ".armorer"
    monkeypatch.setenv("ARMORER_CONFIG_DIR", str(config_dir))

    result = intercept_gateway_credential_submission(
        config_dir=config_dir,
        source="telegram",
        metadata={"provider": "telegram"},
        prompt="\n".join(
            [
                "X_API_KEY='x-api-key-demo-12345'",
                "X_API_SECRET='x-api-secret-demo-12345'",
                "X_ACCESS_TOKEN='x-access-token-demo-12345'",
                "X_ACCESS_TOKEN_SECRET='x-access-token-secret-demo-12345'",
            ]
        ),
        app_scope_hint="openclaw",
    )

    cm = ConfigManager(env_path=str(config_dir / ".env"))
    assert result.handled is True
    assert result.should_submit is False
    assert result.key_names == (
        "X_API_KEY",
        "X_API_SECRET",
        "X_ACCESS_TOKEN",
        "X_ACCESS_TOKEN_SECRET",
    )
    assert cm.get_scoped_secret("openclaw", "X_API_KEY", fallback_to_global=False) == "x-api-key-demo-12345"
    assert cm.get_scoped_secret("openclaw", "X_API_SECRET", fallback_to_global=False) == "x-api-secret-demo-12345"
    assert cm.get_scoped_secret("openclaw", "X_ACCESS_TOKEN", fallback_to_global=False) == "x-access-token-demo-12345"
    assert (
        cm.get_scoped_secret("openclaw", "X_ACCESS_TOKEN_SECRET", fallback_to_global=False)
        == "x-access-token-secret-demo-12345"
    )
    assert "X_API_KEY" in result.prompt_for_core
    assert "raw values" in result.user_notice


def test_intercept_gateway_credential_submission_saves_generic_secret_assignments(tmp_path, monkeypatch):
    config_dir = tmp_path / ".armorer"
    monkeypatch.setenv("ARMORER_CONFIG_DIR", str(config_dir))

    result = intercept_gateway_credential_submission(
        config_dir=config_dir,
        source="telegram",
        metadata={"provider": "telegram"},
        prompt="\n".join(
            [
                "ACME_CLIENT_SECRET='acme-client-secret-123456789'",
                "ACME_ACCESS_TOKEN='acme-access-token-123456789'",
                "CUSTOM_WEBHOOK_SECRET='custom-webhook-secret-123456789'",
            ]
        ),
        app_scope_hint="openclaw",
    )

    cm = ConfigManager(env_path=str(config_dir / ".env"))
    assert result.handled is True
    assert result.key_names == (
        "ACME_CLIENT_SECRET",
        "ACME_ACCESS_TOKEN",
        "CUSTOM_WEBHOOK_SECRET",
    )
    assert (
        cm.get_scoped_secret("openclaw", "ACME_CLIENT_SECRET", fallback_to_global=False)
        == "acme-client-secret-123456789"
    )
    assert (
        cm.get_scoped_secret("openclaw", "ACME_ACCESS_TOKEN", fallback_to_global=False)
        == "acme-access-token-123456789"
    )
    assert (
        cm.get_scoped_secret("openclaw", "CUSTOM_WEBHOOK_SECRET", fallback_to_global=False)
        == "custom-webhook-secret-123456789"
    )


def test_intercept_gateway_credential_submission_ignores_generic_non_secrets(tmp_path, monkeypatch):
    config_dir = tmp_path / ".armorer"
    monkeypatch.setenv("ARMORER_CONFIG_DIR", str(config_dir))

    result = intercept_gateway_credential_submission(
        config_dir=config_dir,
        source="telegram",
        metadata={"provider": "telegram"},
        prompt="\n".join(
            [
                "ACCESS_LEVEL='administrator'",
                "TOKEN_COUNT='1000000000000'",
                "PUBLIC_KEY='public-demo-value-123456789'",
                "API_URL='https://api.example.test/v1'",
                "PORT='3000000000000'",
            ]
        ),
        app_scope_hint="openclaw",
    )

    assert result.handled is False


def test_intercept_gateway_credential_submission_maps_phrase_based_token(tmp_path, monkeypatch):
    config_dir = tmp_path / ".armorer"
    monkeypatch.setenv("ARMORER_CONFIG_DIR", str(config_dir))

    result = intercept_gateway_credential_submission(
        config_dir=config_dir,
        source="telegram",
        metadata={"provider": "telegram"},
        prompt="Here is my GitHub token: dummyGithubToken123456789",
        app_scope_hint="openclaw",
    )

    cm = ConfigManager(env_path=str(config_dir / ".env"))
    assert result.handled is True
    assert result.key_name == "GH_TOKEN"
    assert cm.get_scoped_secret("openclaw", "GH_TOKEN", fallback_to_global=False) == "dummyGithubToken123456789"


def test_intercept_gateway_credential_submission_maps_notion_api_phrase_without_key_word(tmp_path, monkeypatch):
    config_dir = tmp_path / ".armorer"
    monkeypatch.setenv("ARMORER_CONFIG_DIR", str(config_dir))

    result = intercept_gateway_credential_submission(
        config_dir=config_dir,
        source="telegram",
        metadata={"provider": "telegram"},
        prompt="add this notion api ntn_testSecretToken1234567890abcdef",
        app_scope_hint="openclaw",
    )

    cm = ConfigManager(env_path=str(config_dir / ".env"))
    assert result.handled is True
    assert result.key_name == "NOTION_API_KEY"
    assert (
        cm.get_scoped_secret("openclaw", "NOTION_API_KEY", fallback_to_global=False)
        == "ntn_testSecretToken1234567890abcdef"
    )


def test_intercept_gateway_credential_submission_ignores_plain_chat(tmp_path, monkeypatch):
    config_dir = tmp_path / ".armorer"
    monkeypatch.setenv("ARMORER_CONFIG_DIR", str(config_dir))

    result = intercept_gateway_credential_submission(
        config_dir=config_dir,
        source="telegram",
        metadata={"provider": "telegram"},
        prompt="Can you help me install the GitHub skill tomorrow?",
        app_scope_hint="openclaw",
    )

    assert result.handled is False
