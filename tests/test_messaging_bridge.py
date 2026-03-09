import json
from pathlib import Path
from unittest.mock import MagicMock

from armorer.messaging.bridge import InboxOutboxRelay, SignalCoreBridge, TelegramCoreBridge, _extract_core_message
from armorer.security.conversation_guard import ConversationGuard


def test_extract_core_message_json_payload():
    raw = '{"message": "operation complete", "ui_action": {"type": "confirm"}}'
    assert _extract_core_message(raw) == "operation complete"


def test_relay_submit_and_wait_for_response(tmp_path: Path):
    relay = InboxOutboxRelay(config_dir=tmp_path)
    task_id = relay.submit_task("install agent", source="telegram", metadata={"channel_id": "7"})

    task_file = tmp_path / "inbox" / f"{task_id}.json"
    assert task_file.exists()
    task_data = json.loads(task_file.read_text())
    assert task_data["prompt"] == "install agent"
    assert task_data["source"] == "telegram"
    assert task_data["metadata"]["channel_id"] == "7"

    outbox_file = tmp_path / "outbox" / f"{task_id}.json"
    outbox_file.write_text(json.dumps({"id": task_id, "response": '{"message":"done"}'}))

    result = relay.wait_for_response(task_id, timeout=2, poll_interval=0.01)
    assert result["message"] == "done"
    assert not outbox_file.exists()


def test_relay_submit_task_adds_signature_when_configured(tmp_path: Path):
    relay = InboxOutboxRelay(config_dir=tmp_path, signing_key="test-signing-key")
    task_id = relay.submit_task("restart openclaw", source="telegram", metadata={"channel_id": "7"})
    task_data = json.loads((tmp_path / "inbox" / f"{task_id}.json").read_text())
    assert "signature" in task_data
    assert len(task_data["signature"]) == 64


def test_telegram_core_bridge_process_update(tmp_path: Path):
    gateway = MagicMock()
    relay = MagicMock()
    relay.config_dir = tmp_path
    bridge = TelegramCoreBridge(gateway=gateway, relay=relay, response_timeout=30)
    bridge._allow_unconfigured_admins = True
    bridge._admin_user_ids = set()
    bridge._admin_chat_ids = set()

    event = MagicMock()
    event.text = "check status"
    event.event_id = "1001"
    event.channel_id = "777"
    event.user_id = "9911"
    event.message_id = "42"
    gateway.normalize_event.return_value = event
    gateway.send_chat_action.return_value = {"ok": True}

    relay.submit_task.return_value = "task-1"
    relay.wait_for_response.return_value = {"id": "task-1", "message": "all green", "raw": {}}
    gateway.send_message.return_value = {"ok": True}

    out = bridge.process_update({"update_id": 1001})
    assert out == {"ok": True}
    relay.submit_task.assert_called_once()
    assert gateway.send_chat_action.called
    gateway.send_message.assert_called_once_with("777", "all green", reply_to="42")


def test_telegram_core_bridge_run_once_advances_offset(tmp_path: Path):
    gateway = MagicMock()
    relay = MagicMock()
    bridge = TelegramCoreBridge(
        gateway=gateway,
        relay=relay,
        response_timeout=30,
        state_file=tmp_path / "telegram_gateway_state.json",
    )
    bridge._allow_unconfigured_admins = True
    bridge._admin_user_ids = set()
    bridge._admin_chat_ids = set()

    gateway.get_updates.return_value = [{"update_id": 1001}, {"update_id": 1002}]
    bridge.process_update = MagicMock(return_value={"ok": True})  # type: ignore[method-assign]

    processed = bridge.run_once(poll_timeout=5)
    assert processed == 2
    assert bridge.next_offset == 1003
    gateway.get_updates.assert_called_once()


def test_telegram_core_bridge_persists_offset_and_dedup(tmp_path: Path):
    gateway = MagicMock()
    relay = MagicMock()
    relay.config_dir = tmp_path
    bridge = TelegramCoreBridge(gateway=gateway, relay=relay, response_timeout=30)
    bridge._allow_unconfigured_admins = True
    bridge._admin_user_ids = set()
    bridge._admin_chat_ids = set()
    bridge.process_update = MagicMock(return_value={"ok": True})  # type: ignore[method-assign]

    gateway.get_updates.return_value = [{"update_id": 2001}, {"update_id": 2001}]
    processed = bridge.run_once(poll_timeout=5)
    assert processed == 1
    assert bridge.next_offset == 2002

    state_file = tmp_path / "telegram_gateway_state.json"
    assert state_file.exists()

    gateway2 = MagicMock()
    relay2 = MagicMock()
    relay2.config_dir = tmp_path
    bridge2 = TelegramCoreBridge(gateway=gateway2, relay=relay2, response_timeout=30)
    assert bridge2.next_offset == 2002


def test_telegram_core_bridge_prevents_second_owner_for_same_token(tmp_path: Path):
    gateway1 = MagicMock()
    gateway1.bot_token = "token-1"
    relay1 = MagicMock()
    relay1.config_dir = tmp_path
    bridge1 = TelegramCoreBridge(gateway=gateway1, relay=relay1, response_timeout=30, owner_name="core")

    gateway2 = MagicMock()
    gateway2.bot_token = "token-1"
    relay2 = MagicMock()
    relay2.config_dir = tmp_path
    bridge2 = TelegramCoreBridge(gateway=gateway2, relay=relay2, response_timeout=30, owner_name="standalone")

    bridge1._ensure_poller_ownership()

    try:
        bridge2._ensure_poller_ownership()
        assert False, "expected ownership conflict"
    except RuntimeError as exc:
        assert "already owned" in str(exc)


def test_telegram_core_bridge_disables_polling_after_409_conflict(tmp_path: Path):
    gateway = MagicMock()
    gateway.bot_token = "token-1"
    gateway.get_updates.side_effect = RuntimeError(
        'Telegram API HTTP 409: {"ok":false,"error_code":409,"description":"Conflict: terminated by other getUpdates request; make sure that only one bot instance is running"}'
    )
    relay = MagicMock()
    relay.config_dir = tmp_path
    bridge = TelegramCoreBridge(gateway=gateway, relay=relay, response_timeout=30)

    processed = bridge.run_once(poll_timeout=5)
    processed_again = bridge.run_once(poll_timeout=5)

    assert processed == 0
    assert processed_again == 0
    assert "Another bot poller is already active" in bridge._polling_disabled_reason
    gateway.get_updates.assert_called_once()


def test_telegram_core_bridge_callback_action_routes_to_core(tmp_path: Path):
    gateway = MagicMock()
    relay = MagicMock()
    relay.config_dir = tmp_path
    bridge = TelegramCoreBridge(gateway=gateway, relay=relay, response_timeout=30)
    bridge._allow_unconfigured_admins = True
    bridge._admin_user_ids = set()
    bridge._admin_chat_ids = set()
    relay.submit_task.return_value = "task-cb"
    relay.wait_for_response.return_value = {"id": "task-cb", "message": "Applied action.", "raw": {}}
    gateway.send_message.return_value = {"ok": True}

    update = {
        "update_id": 99,
        "callback_query": {
            "id": "cb-1",
            "data": "guard|agent-scan|openclaw",
            "from": {"id": 111},
            "message": {"chat": {"id": 222}, "message_id": 7},
        },
    }
    out = bridge.process_update(update)
    assert out == {"ok": True}
    gateway.answer_callback_query.assert_called_once()
    relay.submit_task.assert_called_once()


def test_telegram_core_bridge_ignore_callback_routes_to_core(tmp_path: Path):
    gateway = MagicMock()
    relay = MagicMock()
    relay.config_dir = tmp_path
    bridge = TelegramCoreBridge(gateway=gateway, relay=relay, response_timeout=30)
    bridge._allow_unconfigured_admins = True
    bridge._admin_user_ids = set()
    bridge._admin_chat_ids = set()
    relay.submit_task.return_value = "task-cb"
    relay.wait_for_response.return_value = {"id": "task-cb", "message": "Applied action.", "raw": {}}
    gateway.send_message.return_value = {"ok": True}

    update = {
        "update_id": 102,
        "callback_query": {
            "id": "cb-4",
            "data": "guard|agent-ignore|openclaw",
            "from": {"id": 111},
            "message": {"chat": {"id": 222}, "message_id": 7},
        },
    }
    out = bridge.process_update(update)
    assert out == {"ok": True}
    gateway.answer_callback_query.assert_called_once()
    relay.submit_task.assert_not_called()
    gateway.send_message.assert_called_once()
    sent_message = gateway.send_message.call_args.args[1]
    assert "Ignored this alert" in sent_message


def test_telegram_core_bridge_alert_less_callback_updates_guard_settings(tmp_path: Path):
    gateway = MagicMock()
    relay = MagicMock()
    relay.config_dir = tmp_path
    bridge = TelegramCoreBridge(gateway=gateway, relay=relay, response_timeout=30)
    bridge._allow_unconfigured_admins = True
    bridge._admin_user_ids = set()
    bridge._admin_chat_ids = set()
    gateway.send_message.return_value = {"ok": True}

    update = {
        "update_id": 100,
        "callback_query": {
            "id": "cb-2",
            "data": "guard|alert-less|prompt_injection",
            "from": {"id": 111},
            "message": {"chat": {"id": 222}, "message_id": 7},
        },
    }
    out = bridge.process_update(update)
    assert out == {"ok": True}
    settings = ConversationGuard(config_dir=tmp_path).get_guard_settings()
    assert float(settings["alert_flag_thresholds"]["prompt_injection"]) > 0.0


def test_telegram_core_bridge_alert_disable_callback_updates_guard_settings(tmp_path: Path):
    gateway = MagicMock()
    relay = MagicMock()
    relay.config_dir = tmp_path
    bridge = TelegramCoreBridge(gateway=gateway, relay=relay, response_timeout=30)
    bridge._allow_unconfigured_admins = True
    bridge._admin_user_ids = set()
    bridge._admin_chat_ids = set()
    gateway.send_message.return_value = {"ok": True}

    update = {
        "update_id": 101,
        "callback_query": {
            "id": "cb-3",
            "data": "guard|alert-disable|data_exfiltration",
            "from": {"id": 111},
            "message": {"chat": {"id": 222}, "message_id": 7},
        },
    }
    out = bridge.process_update(update)
    assert out == {"ok": True}
    settings = ConversationGuard(config_dir=tmp_path).get_guard_settings()
    assert "data_exfiltration" in settings["disabled_alert_flags"]


def test_telegram_core_bridge_blocks_non_admin(tmp_path: Path):
    gateway = MagicMock()
    relay = MagicMock()
    relay.config_dir = tmp_path
    bridge = TelegramCoreBridge(gateway=gateway, relay=relay, response_timeout=30)
    bridge._admin_user_ids = {"123"}
    bridge._admin_chat_ids = {"123"}

    event = MagicMock()
    event.text = "status"
    event.event_id = "1001"
    event.channel_id = "777"
    event.user_id = "9911"
    event.message_id = "42"
    gateway.normalize_event.return_value = event
    gateway.send_message.return_value = {"ok": True}

    out = bridge.process_update({"update_id": 1001})
    assert out == {"ok": True}
    relay.submit_task.assert_not_called()


def test_telegram_core_bridge_caches_recent_targets_even_when_denied(tmp_path: Path):
    gateway = MagicMock()
    relay = MagicMock()
    relay.config_dir = tmp_path
    bridge = TelegramCoreBridge(gateway=gateway, relay=relay, response_timeout=30)
    bridge._admin_user_ids = {"123"}
    bridge._admin_chat_ids = {"123"}

    event = MagicMock()
    event.text = "hello"
    event.event_id = "1001"
    event.channel_id = "777"
    event.user_id = "9911"
    event.message_id = "42"
    gateway.normalize_event.return_value = event
    gateway.send_message.return_value = {"ok": True}

    update = {
        "update_id": 1001,
        "message": {
            "message_id": 42,
            "chat": {"id": 777, "type": "private"},
            "from": {"id": 9911, "username": "tester"},
            "text": "hello",
        },
    }
    out = bridge.process_update(update)
    assert out == {"ok": True}
    cache = json.loads((tmp_path / "telegram_recent_targets.json").read_text())
    assert cache[0]["chat_id"] == "777"
    assert cache[0]["user_id"] == "9911"


def test_telegram_core_bridge_requires_confirmation_for_dangerous_prompt(tmp_path: Path):
    gateway = MagicMock()
    relay = MagicMock()
    relay.config_dir = tmp_path
    bridge = TelegramCoreBridge(gateway=gateway, relay=relay, response_timeout=30)
    bridge._admin_user_ids = set()
    bridge._admin_chat_ids = set()

    event = MagicMock()
    event.text = "please shutdown openclaw"
    event.event_id = "1001"
    event.channel_id = "777"
    event.user_id = "9911"
    event.message_id = "42"
    gateway.normalize_event.return_value = event
    gateway.send_message.return_value = {"ok": True}

    out = bridge.process_update({"update_id": 1001})
    assert out == {"ok": True}
    relay.submit_task.assert_not_called()


def test_signal_core_bridge_process_and_dedup(tmp_path: Path):
    gateway = MagicMock()
    relay = MagicMock()
    relay.config_dir = tmp_path
    bridge = SignalCoreBridge(gateway=gateway, relay=relay, response_timeout=30)
    bridge._allow_unconfigured_admins = True

    event = MagicMock()
    event.text = "hello"
    event.event_id = "evt-1"
    event.channel_id = "+15550001111"
    event.user_id = "+15550001111"
    event.message_id = "171000"
    gateway.normalize_event.return_value = event
    relay.submit_task.return_value = "task-1"
    relay.wait_for_response.return_value = {"id": "task-1", "message": "ok", "raw": {}}
    gateway.send_message.return_value = {"ok": True}

    out1 = bridge.process_event({"envelope": {}})
    out2 = bridge.process_event({"envelope": {}})
    assert out1 == {"ok": True}
    assert out2 is None


def test_signal_core_bridge_blocks_non_admin(tmp_path: Path):
    gateway = MagicMock()
    relay = MagicMock()
    relay.config_dir = tmp_path
    bridge = SignalCoreBridge(gateway=gateway, relay=relay, response_timeout=30)
    bridge._allow_unconfigured_admins = False
    bridge._admin_user_ids = {"+15550009999"}
    bridge._admin_chat_ids = set()

    event = MagicMock()
    event.text = "status"
    event.event_id = "evt-1"
    event.channel_id = "+15550001111"
    event.user_id = "+15550001111"
    event.message_id = "171000"
    gateway.normalize_event.return_value = event
    gateway.send_message.return_value = {"ok": True}

    out = bridge.process_event({"envelope": {}})
    assert out == {"ok": True}
    relay.submit_task.assert_not_called()


def test_signal_core_bridge_requires_confirmation_for_dangerous_prompt(tmp_path: Path):
    gateway = MagicMock()
    relay = MagicMock()
    relay.config_dir = tmp_path
    bridge = SignalCoreBridge(gateway=gateway, relay=relay, response_timeout=30)
    bridge._allow_unconfigured_admins = True
    bridge._admin_user_ids = set()
    bridge._admin_chat_ids = set()

    event = MagicMock()
    event.text = "please shutdown openclaw"
    event.event_id = "evt-1"
    event.channel_id = "+15550001111"
    event.user_id = "+15550001111"
    event.message_id = "171000"
    gateway.normalize_event.return_value = event
    gateway.send_message.return_value = {"ok": True}

    out = bridge.process_event({"envelope": {}})
    assert out == {"ok": True}
    relay.submit_task.assert_not_called()

    assert bridge._pending_confirmations


def test_telegram_core_bridge_secure_default_blocks_without_allowlist():
    gateway = MagicMock()
    relay = MagicMock()
    bridge = TelegramCoreBridge(gateway=gateway, relay=relay, response_timeout=30)
    bridge._allow_unconfigured_admins = False
    bridge._admin_user_ids = set()
    bridge._admin_chat_ids = set()

    event = MagicMock()
    event.text = "status"
    event.event_id = "1001"
    event.channel_id = "777"
    event.user_id = "9911"
    event.message_id = "42"
    gateway.normalize_event.return_value = event
    gateway.send_message.return_value = {"ok": True}

    out = bridge.process_update({"update_id": 1001})
    assert out == {"ok": True}
    relay.submit_task.assert_not_called()
