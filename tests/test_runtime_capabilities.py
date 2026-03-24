import platform

from armorer.runtime_capabilities import device_supports_llm_guard


def test_device_supports_llm_guard_on_apple_silicon(monkeypatch):
    monkeypatch.delenv("ARMORER_DISABLE_LLM_GUARD", raising=False)
    monkeypatch.delenv("ARMORER_FORCE_LLM_GUARD", raising=False)
    monkeypatch.setattr("armorer.runtime_capabilities.sys.platform", "darwin")
    monkeypatch.setattr(platform, "machine", lambda: "arm64")

    assert device_supports_llm_guard() is True


def test_device_supports_llm_guard_can_be_disabled(monkeypatch):
    monkeypatch.setenv("ARMORER_DISABLE_LLM_GUARD", "1")
    monkeypatch.setattr("armorer.runtime_capabilities.sys.platform", "darwin")
    monkeypatch.setattr(platform, "machine", lambda: "arm64")

    assert device_supports_llm_guard() is False
