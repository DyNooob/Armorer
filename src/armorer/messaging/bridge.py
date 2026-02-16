from __future__ import annotations

import json
import logging
import time
import uuid
from collections import deque
from pathlib import Path
from threading import Event, Thread
from typing import Any, Mapping, Optional

from armorer.messaging.signal import SignalGateway
from armorer.messaging.telegram import TelegramGateway

logger = logging.getLogger(__name__)


def _extract_core_message(raw_response: Any) -> str:
    fallback = "I couldn't generate a response. Please try again."

    if isinstance(raw_response, dict):
        msg = str(raw_response.get("message", "")).strip()
        if msg:
            return msg
        err = str(raw_response.get("error", "")).strip()
        if err:
            return err
        return fallback

    text = str(raw_response or "").strip()
    if not text:
        return fallback

    try:
        parsed = json.loads(text)
    except Exception:
        return text

    if isinstance(parsed, dict):
        msg = str(parsed.get("message", "")).strip()
        if msg:
            return msg
        err = str(parsed.get("error", "")).strip()
        if err:
            return err
        return fallback
    return text


class InboxOutboxRelay:
    """Bridge utility for posting prompts to core and reading responses."""

    def __init__(self, config_dir: Path):
        self.config_dir = config_dir
        self.inbox = config_dir / "inbox"
        self.outbox = config_dir / "outbox"
        self.status_dir = config_dir / "status"
        self.inbox.mkdir(parents=True, exist_ok=True)
        self.outbox.mkdir(parents=True, exist_ok=True)
        self.status_dir.mkdir(parents=True, exist_ok=True)

    def submit_task(self, prompt: str, source: str, metadata: Optional[Mapping[str, Any]] = None) -> str:
        task_id = str(uuid.uuid4())
        task: dict[str, Any] = {
            "id": task_id,
            "prompt": prompt,
            "source": source,
            "timestamp": time.time(),
        }
        if metadata:
            task["metadata"] = dict(metadata)
        (self.inbox / f"{task_id}.json").write_text(json.dumps(task))
        return task_id

    def wait_for_response(self, task_id: str, timeout: int = 300, poll_interval: float = 0.5) -> dict[str, Any]:
        result_path = self.outbox / f"{task_id}.json"
        status_path = self.status_dir / f"{task_id}.json"

        waited = 0.0
        while waited < timeout:
            if result_path.exists():
                try:
                    raw = json.loads(result_path.read_text())
                except Exception:
                    raw = {"id": task_id, "response": ""}

                try:
                    result_path.unlink()
                except Exception:
                    pass
                try:
                    if status_path.exists():
                        status_path.unlink()
                except Exception:
                    pass

                message = _extract_core_message(raw.get("response", ""))
                return {"id": task_id, "message": message, "raw": raw}

            time.sleep(poll_interval)
            waited += poll_interval

        return {"id": task_id, "message": "Timed out waiting for Armorer Core response.", "raw": None}


class TelegramCoreBridge:
    """Long-polling Telegram bridge that forwards messages to Armorer Core."""

    def __init__(
        self,
        gateway: TelegramGateway,
        relay: InboxOutboxRelay,
        response_timeout: int = 300,
        state_file: Optional[Path] = None,
        typing_interval: float = 4.0,
    ):
        self.gateway = gateway
        self.relay = relay
        self.response_timeout = response_timeout
        self.state_file = state_file or (relay.config_dir / "telegram_gateway_state.json")
        self.typing_interval = max(1.0, float(typing_interval))
        self.next_offset = 0
        self._recent_update_ids: deque[int] = deque(maxlen=512)
        self._load_state()

    def _load_state(self) -> None:
        try:
            if not self.state_file.exists():
                return
            data = json.loads(self.state_file.read_text())
            if isinstance(data, dict):
                offset = data.get("next_offset")
                recent = data.get("recent_update_ids", [])
                if isinstance(offset, int) and offset >= 0:
                    self.next_offset = offset
                if isinstance(recent, list):
                    for item in recent[-512:]:
                        if isinstance(item, int):
                            self._recent_update_ids.append(item)
        except Exception as exc:
            logger.warning("Failed loading Telegram gateway state: %s", exc)

    def _save_state(self) -> None:
        try:
            payload = {
                "next_offset": self.next_offset,
                "recent_update_ids": list(self._recent_update_ids),
                "updated_at": time.time(),
            }
            self.state_file.write_text(json.dumps(payload))
        except Exception as exc:
            logger.warning("Failed saving Telegram gateway state: %s", exc)

    def process_update(self, update: Mapping[str, Any]) -> Optional[dict[str, Any]]:
        callback = update.get("callback_query") if isinstance(update, Mapping) else None
        if isinstance(callback, Mapping):
            return self._process_callback_query(update, callback)

        event = self.gateway.normalize_event(update)
        if event is None:
            return None
        if not event.text.strip():
            return None

        metadata = {
            "provider": "telegram",
            "event_id": event.event_id,
            "channel_id": event.channel_id,
            "user_id": event.user_id,
            "message_id": event.message_id,
        }
        task_id = self.relay.submit_task(prompt=event.text, source="telegram", metadata=metadata)
        stop_typing = Event()
        typing_thread = Thread(
            target=self._typing_loop,
            args=(event.channel_id, stop_typing),
            daemon=True,
        )
        typing_thread.start()
        try:
            result = self.relay.wait_for_response(task_id, timeout=self.response_timeout)
        finally:
            stop_typing.set()
            typing_thread.join(timeout=1.0)

        reply_text = result.get("message") or "No response generated."
        return self.gateway.send_message(event.channel_id, reply_text, reply_to=event.message_id)

    def _process_callback_query(
        self, update: Mapping[str, Any], callback: Mapping[str, Any]
    ) -> Optional[dict[str, Any]]:
        data = str(callback.get("data") or "").strip()
        cb_id = str(callback.get("id") or "").strip()
        if cb_id:
            try:
                self.gateway.answer_callback_query(cb_id, text="Action received")
            except Exception:
                pass
        if not data.startswith("guard|"):
            return None

        parts = data.split("|")
        if len(parts) < 3:
            return None
        _, action, app_name = parts[:3]
        prompt_map = {
            "agent-autosteer": f"/guard agent-autosteer {app_name}",
            "agent-shutdown": f"/guard agent-shutdown {app_name}",
            "agent-scan": f"/guard agent-scan {app_name}",
            "agent-restart": f"/guard agent-restart {app_name}",
            "agent-resume": f"/guard agent-resume {app_name}",
        }
        prompt = prompt_map.get(action)
        if not prompt:
            return None

        message = callback.get("message") if isinstance(callback.get("message"), Mapping) else {}
        chat = message.get("chat") if isinstance(message, Mapping) else {}
        sender = callback.get("from") if isinstance(callback.get("from"), Mapping) else {}
        channel_id = str(chat.get("id") or "")
        user_id = str(sender.get("id") or "")
        task_id = self.relay.submit_task(
            prompt=prompt,
            source="telegram",
            metadata={"provider": "telegram", "channel_id": channel_id, "user_id": user_id},
        )
        result = self.relay.wait_for_response(task_id, timeout=self.response_timeout)
        reply = result.get("message") or f"Applied action: {action}"
        if channel_id:
            return self.gateway.send_message(channel_id, reply)
        return {"ok": True, "provider": "telegram", "raw": result}

    def _typing_loop(self, channel_id: str, stop_event: Event) -> None:
        while not stop_event.is_set():
            try:
                self.gateway.send_chat_action(channel_id, action="typing")
            except Exception as exc:
                logger.debug("Failed to send typing action: %s", exc)
            stop_event.wait(self.typing_interval)

    def run_once(self, poll_timeout: int = 30) -> int:
        try:
            updates = self.gateway.get_updates(
                offset=self.next_offset if self.next_offset > 0 else None,
                timeout=poll_timeout,
                allowed_updates=["message", "edited_message", "channel_post", "edited_channel_post", "callback_query"],
            )
        except Exception as exc:
            logger.error("Telegram polling failed: %s", exc)
            return 0
        processed = 0
        for upd in updates:
            update_id = upd.get("update_id")
            if isinstance(update_id, int) and update_id in self._recent_update_ids:
                self.next_offset = max(self.next_offset, update_id + 1)
                continue

            try:
                if self.process_update(upd) is not None:
                    processed += 1
                if isinstance(update_id, int):
                    self._recent_update_ids.append(update_id)
                    self.next_offset = max(self.next_offset, update_id + 1)
                    self._save_state()
            except Exception as exc:
                logger.error("Telegram update processing failed: %s", exc)
                if isinstance(update_id, int):
                    self._recent_update_ids.append(update_id)
                    self.next_offset = max(self.next_offset, update_id + 1)
                    self._save_state()
        return processed

    def run_forever(self, poll_timeout: int = 30, sleep_when_idle: float = 0.5) -> None:
        while True:
            processed = self.run_once(poll_timeout=poll_timeout)
            if processed == 0 and sleep_when_idle > 0:
                time.sleep(sleep_when_idle)


class SignalCoreBridge:
    """Polling Signal bridge that forwards messages to Armorer Core."""

    def __init__(
        self,
        gateway: SignalGateway,
        relay: InboxOutboxRelay,
        response_timeout: int = 300,
        state_file: Optional[Path] = None,
    ):
        self.gateway = gateway
        self.relay = relay
        self.response_timeout = response_timeout
        self.state_file = state_file or (relay.config_dir / "signal_gateway_state.json")
        self._recent_event_ids: deque[str] = deque(maxlen=1024)
        self._load_state()

    def _load_state(self) -> None:
        try:
            if not self.state_file.exists():
                return
            data = json.loads(self.state_file.read_text())
            if isinstance(data, dict):
                recent = data.get("recent_event_ids", [])
                if isinstance(recent, list):
                    for item in recent[-1024:]:
                        if isinstance(item, str):
                            self._recent_event_ids.append(item)
        except Exception as exc:
            logger.warning("Failed loading Signal gateway state: %s", exc)

    def _save_state(self) -> None:
        try:
            payload = {
                "recent_event_ids": list(self._recent_event_ids),
                "updated_at": time.time(),
            }
            self.state_file.write_text(json.dumps(payload))
        except Exception as exc:
            logger.warning("Failed saving Signal gateway state: %s", exc)

    def process_event(self, raw_event: Mapping[str, Any]) -> Optional[dict[str, Any]]:
        event = self.gateway.normalize_event(raw_event)
        if event is None or not event.text.strip():
            return None
        if event.event_id and event.event_id in self._recent_event_ids:
            return None

        metadata = {
            "provider": "signal",
            "event_id": event.event_id,
            "channel_id": event.channel_id,
            "user_id": event.user_id,
            "message_id": event.message_id,
        }
        task_id = self.relay.submit_task(prompt=event.text, source="signal", metadata=metadata)
        result = self.relay.wait_for_response(task_id, timeout=self.response_timeout)
        reply_text = result.get("message") or "No response generated."
        out = self.gateway.send_message(event.channel_id, reply_text, reply_to=event.message_id)

        if event.event_id:
            self._recent_event_ids.append(event.event_id)
            self._save_state()
        return out

    def run_once(self, receive_timeout: int = 1, max_messages: int = 10) -> int:
        try:
            events = self.gateway.receive_messages(timeout=receive_timeout, max_messages=max_messages)
        except Exception as exc:
            logger.error("Signal polling failed: %s", exc)
            return 0

        processed = 0
        for raw_event in events:
            try:
                if self.process_event(raw_event) is not None:
                    processed += 1
            except Exception as exc:
                logger.error("Signal event processing failed: %s", exc)
        return processed

    def run_forever(self, receive_timeout: int = 1, max_messages: int = 10, sleep_when_idle: float = 0.5) -> None:
        while True:
            processed = self.run_once(receive_timeout=receive_timeout, max_messages=max_messages)
            if processed == 0 and sleep_when_idle > 0:
                time.sleep(sleep_when_idle)
