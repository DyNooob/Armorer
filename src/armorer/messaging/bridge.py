from __future__ import annotations

import json
import logging
import time
import uuid
from collections import deque
from pathlib import Path
from threading import Event, Thread
from typing import Any, Mapping, Optional

from armorer.messaging.telegram import TelegramGateway

logger = logging.getLogger(__name__)


def _extract_core_message(raw_response: Any) -> str:
    if isinstance(raw_response, dict):
        return str(raw_response.get("message", "")).strip() or str(raw_response)

    text = str(raw_response or "").strip()
    if not text:
        return ""

    try:
        parsed = json.loads(text)
    except Exception:
        return text

    if isinstance(parsed, dict):
        return str(parsed.get("message", "")).strip() or text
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
                allowed_updates=["message", "edited_message", "channel_post", "edited_channel_post"],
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
