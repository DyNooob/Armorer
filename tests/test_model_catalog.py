from types import SimpleNamespace

from armorer.cli import model_catalog


def test_openrouter_verification_uses_authenticated_credits_endpoint(monkeypatch):
    calls = []

    def fake_get(url, headers=None, timeout=None):
        calls.append((url, headers or {}))
        return SimpleNamespace(status_code=200, json=lambda: {}, text="{}", raise_for_status=lambda: None)

    monkeypatch.setattr(model_catalog.httpx, "get", fake_get)

    result = model_catalog.verify_provider_connection(
        "openrouter",
        "openai/gpt-5.4",
        SimpleNamespace(find_vault_key=lambda _key: "", get_key=lambda _key: ""),
        api_key="test-key",
    )

    assert result["ok"] == "true"
    assert calls == [
        (
            "https://openrouter.ai/api/v1/credits",
            {"Authorization": "Bearer test-key"},
        )
    ]


def test_openrouter_model_fetch_uses_public_models_endpoint(monkeypatch):
    def fake_get(url, headers=None, timeout=None):
        assert url == "https://openrouter.ai/api/v1/models"
        return SimpleNamespace(
            status_code=200,
            json=lambda: {"data": [{"id": "openai/gpt-5.4"}]},
            text="{}",
            raise_for_status=lambda: None,
        )

    monkeypatch.setattr(model_catalog.httpx, "get", fake_get)

    models = model_catalog.get_latest_models(
        "openrouter",
        SimpleNamespace(find_vault_key=lambda _key: "", get_key=lambda _key: ""),
    )

    assert models[0] == "openai/gpt-5.4"
    assert "anthropic/claude-sonnet-4-6" in models


def test_custom_openai_verification_uses_configured_base_url(monkeypatch):
    calls = []

    def fake_get(url, headers=None, timeout=None):
        calls.append((url, headers or {}))
        return SimpleNamespace(status_code=200, json=lambda: {"data": []}, text="{}", raise_for_status=lambda: None)

    monkeypatch.setattr(model_catalog.httpx, "get", fake_get)

    cm = SimpleNamespace(
        find_vault_key=lambda _key: "",
        get_key=lambda key: {
            "CUSTOM_LLM_BASE_URL": "https://example.test/v1",
            "CUSTOM_LLM_API_FORMAT": "openai",
        }.get(key, ""),
    )

    result = model_catalog.verify_provider_connection(
        "custom",
        "example-model",
        cm,
        api_key="custom-key",
    )

    assert result["ok"] == "true"
    assert calls == [
        (
            "https://example.test/v1/models",
            {"Authorization": "Bearer custom-key"},
        )
    ]


def test_custom_anthropic_verification_uses_anthropic_headers(monkeypatch):
    calls = []

    def fake_get(url, headers=None, timeout=None):
        calls.append((url, headers or {}))
        return SimpleNamespace(status_code=200, json=lambda: {"data": []}, text="{}", raise_for_status=lambda: None)

    monkeypatch.setattr(model_catalog.httpx, "get", fake_get)
    cm = SimpleNamespace(find_vault_key=lambda _key: "", get_key=lambda _key: "")

    result = model_catalog.verify_provider_connection(
        "custom",
        "example-model",
        cm,
        api_key="custom-key",
        base_url="https://example.test/anthropic",
        api_format="anthropic",
    )

    assert result["ok"] == "true"
    assert calls == [
        (
            "https://example.test/anthropic/models",
            {"x-api-key": "custom-key", "anthropic-version": "2023-06-01"},
        )
    ]
