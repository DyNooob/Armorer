import time

from armorer.core import focus as focus_mod


class _FakeHandler:
    def __init__(self):
        self._conversation_focus = {}
        self._pending_decisions = {}
        self._apps = []

    def _list_apps_with_openclaw_fallback(self):
        return self._apps

    def _set_focus(self, conversation_id: str, mode: str, target: str = "") -> None:
        self._conversation_focus[conversation_id] = {
            "mode": mode,
            "target": target,
            "updated_at": time.time(),
        }

    def _clear_focus(self, conversation_id: str) -> None:
        self._conversation_focus.pop(conversation_id, None)

    def _get_focus(self, conversation_id: str) -> dict:
        return dict(self._conversation_focus.get(conversation_id) or {})

    def _set_pending_decision(self, conversation_id: str, payload: dict) -> None:
        self._pending_decisions[conversation_id] = dict(payload)

    def _restore_pending_decision(self, conversation_id: str, payload: object) -> None:
        if isinstance(payload, dict):
            self._pending_decisions[conversation_id] = dict(payload)
        else:
            self._pending_decisions.pop(conversation_id, None)

    def _clear_pending_decision(self, conversation_id: str) -> None:
        self._pending_decisions.pop(conversation_id, None)

    def _allow_pending_openclaw_reply_through_focus_gate(self, pending, response):
        return False


def test_casual_greeting_clears_focus_instead_of_prompting_switch():
    handler = _FakeHandler()
    conversation_id = "telegram:1:1"
    handler._conversation_focus[conversation_id] = {
        "mode": "assistant_setup_config",
        "target": "openclaw",
        "updated_at": time.time(),
    }

    prompt, payload = focus_mod._focus_mode_preflight(handler, conversation_id, "hi")

    assert prompt == "hi"
    assert payload is None
    assert conversation_id not in handler._conversation_focus


def test_stale_focus_expires_before_prompting_topic_switch():
    handler = _FakeHandler()
    conversation_id = "telegram:1:1"
    handler._conversation_focus[conversation_id] = {
        "mode": "assistant_setup_config",
        "target": "openclaw",
        "updated_at": time.time() - (focus_mod._FOCUS_TTL_S + 5),
    }

    prompt, payload = focus_mod._focus_mode_preflight(handler, conversation_id, "hello")

    assert prompt == "hello"
    assert payload is None
    assert conversation_id not in handler._conversation_focus


def test_non_setup_non_casual_message_still_prompts_topic_switch_when_focus_is_active():
    handler = _FakeHandler()
    conversation_id = "telegram:1:1"
    handler._conversation_focus[conversation_id] = {
        "mode": "assistant_setup_config",
        "target": "openclaw",
        "updated_at": time.time(),
    }

    prompt, payload = focus_mod._focus_mode_preflight(handler, conversation_id, "tell me a joke")

    assert prompt == ""
    assert isinstance(payload, dict)
    assert "switch topic" in str(payload.get("message", "")).lower()


def test_casual_greeting_clears_pending_focus_switch_confirmation():
    handler = _FakeHandler()
    conversation_id = "telegram:1:1"
    handler._conversation_focus[conversation_id] = {
        "mode": "assistant_setup_config",
        "target": "openclaw",
        "updated_at": time.time(),
    }
    handler._pending_decisions[conversation_id] = {
        "type": "focus_switch_confirm",
        "created_at": time.time(),
        "original_prompt": "tell me a joke",
    }

    prompt, payload = focus_mod._focus_mode_preflight(handler, conversation_id, "hi")

    assert prompt == "hi"
    assert payload is None
    assert conversation_id not in handler._conversation_focus
    assert conversation_id not in handler._pending_decisions


def test_stale_focus_switch_confirmation_expires():
    handler = _FakeHandler()
    conversation_id = "telegram:1:1"
    handler._conversation_focus[conversation_id] = {
        "mode": "assistant_setup_config",
        "target": "openclaw",
        "updated_at": time.time(),
    }
    handler._pending_decisions[conversation_id] = {
        "type": "focus_switch_confirm",
        "created_at": time.time() - (focus_mod._FOCUS_TTL_S + 5),
        "original_prompt": "tell me a joke",
    }

    prompt, payload = focus_mod._focus_mode_preflight(handler, conversation_id, "hello")

    assert prompt == "hello"
    assert payload is None
    assert conversation_id not in handler._conversation_focus
    assert conversation_id not in handler._pending_decisions
