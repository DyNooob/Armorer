from __future__ import annotations

import json
import logging
import hmac
import hashlib
import os
import re
import time
import uuid
from collections import deque
from pathlib import Path
from threading import Event, Thread
from typing import Any, Mapping, Optional

from armorer.config import ConfigManager
from armorer.messaging.signal import SignalGateway
from armorer.messaging.telegram import TelegramGateway
from armorer.security.conversation_guard import ConversationGuard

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

    def __init__(self, config_dir: Path, signing_key: Optional[str] = None):
        self.config_dir = config_dir
        self.inbox = config_dir / "inbox"
        self.outbox = config_dir / "outbox"
        self.status_dir = config_dir / "status"
        self.signing_key = str(signing_key or "").strip()
        self.inbox.mkdir(parents=True, exist_ok=True)
        self.outbox.mkdir(parents=True, exist_ok=True)
        self.status_dir.mkdir(parents=True, exist_ok=True)

    def _task_signature(self, task: Mapping[str, Any]) -> Optional[str]:
        if not self.signing_key:
            return None
        payload = {
            "id": task.get("id"),
            "prompt": task.get("prompt"),
            "source": task.get("source"),
            "timestamp": task.get("timestamp"),
            "metadata": task.get("metadata", {}),
        }
        body = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
        return hmac.new(self.signing_key.encode("utf-8"), body, hashlib.sha256).hexdigest()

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
        sig = self._task_signature(task)
        if sig:
            task["signature"] = sig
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
        owner_name: str = "core",
    ):
        self.gateway = gateway
        self.relay = relay
        self.response_timeout = response_timeout
        self.config = ConfigManager()
        base_dir = relay.config_dir if isinstance(getattr(relay, "config_dir", None), Path) else (Path.home() / ".armorer")
        self.state_file = state_file or (base_dir / "telegram_gateway_state.json")
        self.typing_interval = max(1.0, float(typing_interval))
        self.next_offset = 0
        self._recent_update_ids: deque[int] = deque(maxlen=512)
        self._recent_targets_file = base_dir / "telegram_recent_targets.json"
        self._owner_file = base_dir / "telegram_polling_owner.json"
        self._pending_confirmations_file = base_dir / "telegram_pending_confirmations.json"
        self._audit_file = base_dir / "security_audit.jsonl"
        self._owner_name = str(owner_name or "core").strip() or "core"
        self._owner_id = f"{self._owner_name}:{os.getpid()}"
        self._polling_disabled_reason = ""
        self._rate_limit_events: dict[str, deque[float]] = {}
        self._pending_confirmations: dict[str, dict[str, Any]] = {}
        self._admin_user_ids: set[str] = set()
        self._admin_chat_ids: set[str] = set()
        self._allow_unconfigured_admins = False
        self._rate_limit_count = 15
        self._rate_limit_window_s = 60
        self._confirm_ttl_s = 60
        self._load_state()
        self._load_security_policy()
        self._load_confirmations()

    def _token_fingerprint(self) -> str:
        token = str(getattr(self.gateway, "bot_token", "") or "").strip()
        if not token:
            return ""
        return hashlib.sha256(token.encode("utf-8")).hexdigest()[:16]

    def _read_owner_state(self) -> dict[str, Any]:
        try:
            if not self._owner_file.exists():
                return {}
            raw = json.loads(self._owner_file.read_text())
            return raw if isinstance(raw, dict) else {}
        except Exception:
            return {}

    def _write_owner_state(self) -> None:
        payload = {
            "provider": "telegram",
            "owner_name": self._owner_name,
            "owner_id": self._owner_id,
            "pid": os.getpid(),
            "token_fingerprint": self._token_fingerprint(),
            "heartbeat_at": time.time(),
        }
        self._owner_file.parent.mkdir(parents=True, exist_ok=True)
        self._owner_file.write_text(json.dumps(payload, sort_keys=True))

    def _owner_conflict(self, current: Mapping[str, Any]) -> bool:
        if not current:
            return False
        same_owner = str(current.get("owner_id") or "").strip() == self._owner_id
        if same_owner:
            return False
        same_token = str(current.get("token_fingerprint") or "").strip() == self._token_fingerprint()
        if not same_token:
            return False
        heartbeat_at = float(current.get("heartbeat_at") or 0.0)
        return heartbeat_at >= (time.time() - 90.0)

    def _ensure_poller_ownership(self) -> None:
        current = self._read_owner_state()
        if self._owner_conflict(current):
            owner_name = str(current.get("owner_name") or "another process").strip()
            raise RuntimeError(
                f"Telegram polling is already owned by {owner_name}. "
                "Only one Armorer Telegram poller may run for a bot token at a time."
            )
        self._write_owner_state()

    def _disable_polling(self, reason: str) -> None:
        if self._polling_disabled_reason:
            return
        self._polling_disabled_reason = str(reason or "disabled").strip() or "disabled"
        logger.error("Telegram bridge disabled: %s", self._polling_disabled_reason)

    @staticmethod
    def _csv_set(raw: Optional[str]) -> set[str]:
        if not raw:
            return set()
        return {x.strip() for x in str(raw).split(",") if x.strip()}

    def _audit(self, event: str, **details: Any) -> None:
        row = {"ts": time.time(), "provider": "telegram", "event": event, "details": details}
        try:
            self._audit_file.parent.mkdir(parents=True, exist_ok=True)
            with open(self._audit_file, "a") as f:
                f.write(json.dumps(row, sort_keys=True) + "\n")
        except Exception as exc:
            logger.warning("Failed writing security audit event: %s", exc)

    def _load_security_policy(self) -> None:
        guard = ConversationGuard(config_dir=self.relay.config_dir)
        proactive = guard.get_proactive_security_settings()
        admin_users = proactive.get("telegram_admin_user_ids", []) or []
        admin_chats = proactive.get("telegram_admin_chat_ids", []) or []
        alert_chat = proactive.get("telegram_alert_chat_id", "") or ""
        self._admin_user_ids = {str(item).strip() for item in admin_users if str(item).strip()}
        self._admin_chat_ids = {str(item).strip() for item in admin_chats if str(item).strip()}
        if alert_chat:
            self._admin_chat_ids.add(str(alert_chat).strip())
        self._allow_unconfigured_admins = bool(proactive.get("telegram_allow_unconfigured_admins", False))

        try:
            self._rate_limit_count = max(1, int(self.config.get_key("ARMORER_TELEGRAM_RATE_LIMIT_COUNT") or "15"))
        except Exception:
            self._rate_limit_count = 15
        try:
            self._rate_limit_window_s = max(10, int(self.config.get_key("ARMORER_TELEGRAM_RATE_LIMIT_WINDOW_S") or "60"))
        except Exception:
            self._rate_limit_window_s = 60
        try:
            self._confirm_ttl_s = max(15, int(self.config.get_key("ARMORER_CONFIRM_TTL_S") or "60"))
        except Exception:
            self._confirm_ttl_s = 60

    def _load_confirmations(self) -> None:
        try:
            if self._pending_confirmations_file.exists():
                raw = json.loads(self._pending_confirmations_file.read_text())
                if isinstance(raw, dict):
                    self._pending_confirmations = raw
        except Exception as exc:
            logger.warning("Failed loading pending confirmations: %s", exc)
            self._pending_confirmations = {}
        self._expire_confirmations()

    def _save_confirmations(self) -> None:
        try:
            self._pending_confirmations_file.parent.mkdir(parents=True, exist_ok=True)
            self._pending_confirmations_file.write_text(json.dumps(self._pending_confirmations, sort_keys=True))
        except Exception as exc:
            logger.warning("Failed saving pending confirmations: %s", exc)

    def _expire_confirmations(self) -> None:
        now = time.time()
        expired = [tok for tok, row in self._pending_confirmations.items() if float(row.get("expires_at", 0)) < now]
        for tok in expired:
            self._pending_confirmations.pop(tok, None)
        if expired:
            self._save_confirmations()

    def _is_admin(self, user_id: str, channel_id: str) -> bool:
        # Secure-by-default: require explicit allowlist unless explicitly opened.
        if not self._admin_user_ids and not self._admin_chat_ids:
            return self._allow_unconfigured_admins
        return (user_id in self._admin_user_ids) or (channel_id in self._admin_chat_ids)

    def _check_rate_limit(self, user_id: str) -> bool:
        now = time.time()
        bucket = self._rate_limit_events.setdefault(user_id, deque())
        while bucket and (now - bucket[0]) > self._rate_limit_window_s:
            bucket.popleft()
        if len(bucket) >= self._rate_limit_count:
            return False
        bucket.append(now)
        return True

    @staticmethod
    def _requires_confirmation(prompt: str) -> bool:
        t = str(prompt or "").strip().lower()
        if not t:
            return False
        if t.startswith("/guard agent-shutdown") or t.startswith("/guard agent-restart"):
            return True
        patterns = [
            r"\bshutdown\b",
            r"\brestart\b",
            r"\binstall\b",
            r"\buninstall\b",
            r"\brm\s+-rf\b",
            r"\bdocker\s+compose\s+down\b",
            r"\bshell\b",
            r"\brun\s+command\b",
            r"\bexecute\s+command\b",
        ]
        return any(re.search(p, t) for p in patterns)

    def _issue_confirmation(self, channel_id: str, user_id: str, prompt: str, reply_to: Optional[str]) -> dict[str, Any]:
        self._expire_confirmations()
        token = uuid.uuid4().hex[:8]
        self._pending_confirmations[token] = {
            "channel_id": channel_id,
            "user_id": user_id,
            "prompt": prompt,
            "created_at": time.time(),
            "expires_at": time.time() + self._confirm_ttl_s,
        }
        self._save_confirmations()
        self._audit("confirmation_issued", channel_id=channel_id, user_id=user_id, token=token)
        msg = (
            "High-risk action detected.\n"
            f"Reply with `/confirm {token}` within {self._confirm_ttl_s}s to proceed."
        )
        markup = {
            "inline_keyboard": [
                [
                    {"text": "Confirm", "callback_data": f"confirm|{token}|ok"},
                    {"text": "Cancel", "callback_data": f"confirm|{token}|cancel"},
                ]
            ]
        }
        return self.gateway.send_message(channel_id, msg, reply_to=reply_to, reply_markup=markup)

    def _handle_confirm_command(self, channel_id: str, user_id: str, text: str, reply_to: Optional[str]) -> Optional[dict[str, Any]]:
        t = str(text or "").strip()
        if not t.lower().startswith("/confirm "):
            return None
        parts = t.split(None, 1)
        token = parts[1].strip() if len(parts) > 1 else ""
        row = self._pending_confirmations.get(token)
        if not row:
            return self.gateway.send_message(channel_id, "Invalid or expired confirmation token.", reply_to=reply_to)
        if str(row.get("channel_id")) != str(channel_id) or str(row.get("user_id")) != str(user_id):
            self._audit("confirmation_denied_mismatch", channel_id=channel_id, user_id=user_id, token=token)
            return self.gateway.send_message(channel_id, "Token does not match this user/chat.", reply_to=reply_to)
        if float(row.get("expires_at", 0)) < time.time():
            self._pending_confirmations.pop(token, None)
            self._save_confirmations()
            return self.gateway.send_message(channel_id, "Confirmation token expired.", reply_to=reply_to)
        prompt = str(row.get("prompt", "")).strip()
        self._pending_confirmations.pop(token, None)
        self._save_confirmations()
        self._audit("confirmation_approved", channel_id=channel_id, user_id=user_id, token=token)
        return self._submit_to_core(channel_id=channel_id, user_id=user_id, prompt=prompt, reply_to=reply_to)

    def _submit_to_core(self, channel_id: str, user_id: str, prompt: str, reply_to: Optional[str]) -> dict[str, Any]:
        metadata = {
            "provider": "telegram",
            "channel_id": channel_id,
            "user_id": user_id,
            "message_id": reply_to,
        }
        task_id = self.relay.submit_task(prompt=prompt, source="telegram", metadata=metadata)
        self._audit("task_submitted", channel_id=channel_id, user_id=user_id, task_id=task_id)
        stop_typing = Event()
        typing_thread = Thread(target=self._typing_loop, args=(channel_id, stop_typing), daemon=True)
        typing_thread.start()
        try:
            result = self.relay.wait_for_response(task_id, timeout=self.response_timeout)
        finally:
            stop_typing.set()
            typing_thread.join(timeout=1.0)
        reply_text = result.get("message") or "No response generated."
        return self.gateway.send_message(channel_id, reply_text, reply_to=reply_to)

    def _apply_guard_alert_feedback(self, action: str, flag_slug: str, channel_id: str) -> Optional[dict[str, Any]]:
        guard = ConversationGuard(config_dir=self.relay.config_dir)
        slug = guard.alert_flag_slug(flag_slug)
        label = guard.alert_flag_label(slug)
        if action == "alert-less":
            threshold = guard.increase_alert_threshold(slug)
            return self.gateway.send_message(
                channel_id,
                f"Alert sensitivity lowered for {label}. Future alerts of this type now require confidence >= {threshold:.2f}.",
            )
        if action == "alert-disable":
            guard.disable_alert_flag(slug)
            return self.gateway.send_message(
                channel_id,
                f"Disabled guard alerts for {label}.",
            )
        return None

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
            self.state_file.parent.mkdir(parents=True, exist_ok=True)
            payload = {
                "next_offset": self.next_offset,
                "recent_update_ids": list(self._recent_update_ids),
                "updated_at": time.time(),
            }
            self.state_file.write_text(json.dumps(payload))
        except Exception as exc:
            logger.warning("Failed saving Telegram gateway state: %s", exc)

    def _remember_recent_target(self, update: Mapping[str, Any], event) -> None:
        try:
            payload = (
                update.get("message")
                or update.get("edited_message")
                or update.get("channel_post")
                or update.get("edited_channel_post")
            )
            if not isinstance(payload, Mapping):
                callback = update.get("callback_query") if isinstance(update, Mapping) else None
                if isinstance(callback, Mapping):
                    payload = callback.get("message")
            if not isinstance(payload, Mapping):
                payload = {}

            chat = payload.get("chat") if isinstance(payload.get("chat"), Mapping) else {}
            sender = payload.get("from") if isinstance(payload.get("from"), Mapping) else {}
            chat_id = str(chat.get("id") or event.channel_id or "").strip()
            if not chat_id:
                return
            row = {
                "chat_id": chat_id,
                "chat_type": str(chat.get("type") or "unknown").strip(),
                "title": (
                    str(chat.get("title") or "").strip()
                    or (f"@{chat.get('username')}" if chat.get("username") else "")
                    or (f"@{sender.get('username')}" if sender.get("username") else "")
                    or "private chat"
                ),
                "user_id": str(sender.get("id") or event.user_id or "").strip(),
                "updated_at": time.time(),
            }
            current: dict[str, dict[str, Any]] = {}
            if self._recent_targets_file.exists():
                try:
                    raw = json.loads(self._recent_targets_file.read_text())
                    if isinstance(raw, list):
                        for item in raw:
                            if isinstance(item, Mapping):
                                key = str(item.get("chat_id") or "").strip()
                                if key:
                                    current[key] = dict(item)
                except Exception:
                    current = {}
            current[chat_id] = row
            ordered = sorted(current.values(), key=lambda item: float(item.get("updated_at", 0.0) or 0.0), reverse=True)[:50]
            self._recent_targets_file.parent.mkdir(parents=True, exist_ok=True)
            self._recent_targets_file.write_text(json.dumps(ordered, indent=2))
        except Exception as exc:
            logger.warning("Failed saving recent Telegram target cache: %s", exc)

    def process_update(self, update: Mapping[str, Any]) -> Optional[dict[str, Any]]:
        callback = update.get("callback_query") if isinstance(update, Mapping) else None
        if isinstance(callback, Mapping):
            message = callback.get("message") if isinstance(callback.get("message"), Mapping) else {}
            event = self.gateway.normalize_event(update)
            if event is not None:
                self._remember_recent_target(update, event)
            return self._process_callback_query(update, callback)

        event = self.gateway.normalize_event(update)
        if event is None:
            return None
        self._remember_recent_target(update, event)
        if not event.text.strip():
            return None
        if not self._is_admin(event.user_id, event.channel_id):
            self._audit("authz_denied", channel_id=event.channel_id, user_id=event.user_id)
            return self.gateway.send_message(
                event.channel_id,
                (
                    "Access denied. Configure ARMORER_TELEGRAM_ADMIN_USER_IDS/CHAT_IDS "
                    "or explicitly enable ARMORER_TELEGRAM_ALLOW_UNCONFIGURED_ADMINS=true."
                ),
                reply_to=event.message_id,
            )
        if not self._check_rate_limit(event.user_id):
            self._audit("rate_limited", channel_id=event.channel_id, user_id=event.user_id)
            return self.gateway.send_message(
                event.channel_id,
                f"Rate limit exceeded. Max {self._rate_limit_count} requests/{self._rate_limit_window_s}s.",
                reply_to=event.message_id,
            )

        confirmed = self._handle_confirm_command(
            channel_id=event.channel_id,
            user_id=event.user_id,
            text=event.text,
            reply_to=event.message_id,
        )
        if confirmed is not None:
            return confirmed
        if self._requires_confirmation(event.text):
            return self._issue_confirmation(
                channel_id=event.channel_id,
                user_id=event.user_id,
                prompt=event.text,
                reply_to=event.message_id,
            )
        return self._submit_to_core(
            channel_id=event.channel_id,
            user_id=event.user_id,
            prompt=event.text,
            reply_to=event.message_id,
        )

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
            # Confirmation callbacks.
            if data.startswith("confirm|"):
                parts = data.split("|")
                if len(parts) < 3:
                    return None
                _, token, action = parts[:3]
                message = callback.get("message") if isinstance(callback.get("message"), Mapping) else {}
                chat = message.get("chat") if isinstance(message, Mapping) else {}
                sender = callback.get("from") if isinstance(callback.get("from"), Mapping) else {}
                channel_id = str(chat.get("id") or "")
                user_id = str(sender.get("id") or "")
                if action == "cancel":
                    self._pending_confirmations.pop(token, None)
                    self._save_confirmations()
                    self._audit("confirmation_cancelled", channel_id=channel_id, user_id=user_id, token=token)
                    if channel_id:
                        return self.gateway.send_message(channel_id, "Action cancelled.")
                    return {"ok": True, "provider": "telegram", "raw": {"cancelled": True}}
                return self._handle_confirm_command(channel_id=channel_id, user_id=user_id, text=f"/confirm {token}", reply_to=None)
            return None

        parts = data.split("|")
        if len(parts) < 3:
            return None
        _, action, app_name = parts[:3]
        if action in {"alert-less", "alert-disable"}:
            message = callback.get("message") if isinstance(callback.get("message"), Mapping) else {}
            chat = message.get("chat") if isinstance(message, Mapping) else {}
            sender = callback.get("from") if isinstance(callback.get("from"), Mapping) else {}
            channel_id = str(chat.get("id") or "")
            user_id = str(sender.get("id") or "")
            if not self._is_admin(user_id, channel_id):
                self._audit("authz_denied_callback", channel_id=channel_id, user_id=user_id, action=action)
                if channel_id:
                    return self.gateway.send_message(channel_id, "Access denied.")
                return None
            return self._apply_guard_alert_feedback(action, app_name, channel_id)
        if action == "agent-ignore":
            message = callback.get("message") if isinstance(callback.get("message"), Mapping) else {}
            chat = message.get("chat") if isinstance(message, Mapping) else {}
            sender = callback.get("from") if isinstance(callback.get("from"), Mapping) else {}
            channel_id = str(chat.get("id") or "")
            user_id = str(sender.get("id") or "")
            if not self._is_admin(user_id, channel_id):
                self._audit("authz_denied_callback", channel_id=channel_id, user_id=user_id, action=action)
                if channel_id:
                    return self.gateway.send_message(channel_id, "Access denied.")
                return None
            return self.gateway.send_message(channel_id, "Ignored this alert. No action was taken.")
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
        if not self._is_admin(user_id, channel_id):
            self._audit("authz_denied_callback", channel_id=channel_id, user_id=user_id, action=action)
            if channel_id:
                return self.gateway.send_message(channel_id, "Access denied.")
            return None
        if self._requires_confirmation(prompt):
            if channel_id:
                return self._issue_confirmation(channel_id=channel_id, user_id=user_id, prompt=prompt, reply_to=None)
            return None
        out = self._submit_to_core(channel_id=channel_id, user_id=user_id, prompt=prompt, reply_to=None)
        if channel_id:
            return out
        return {"ok": True, "provider": "telegram", "raw": {"message": "callback processed"}}

    def _typing_loop(self, channel_id: str, stop_event: Event) -> None:
        while not stop_event.is_set():
            try:
                self.gateway.send_chat_action(channel_id, action="typing")
            except Exception as exc:
                logger.debug("Failed to send typing action: %s", exc)
            stop_event.wait(self.typing_interval)

    def run_once(self, poll_timeout: int = 30) -> int:
        if self._polling_disabled_reason:
            return 0
        try:
            self._ensure_poller_ownership()
        except Exception as exc:
            self._disable_polling(str(exc))
            return 0
        try:
            updates = self.gateway.get_updates(
                offset=self.next_offset if self.next_offset > 0 else None,
                timeout=poll_timeout,
                allowed_updates=["message", "edited_message", "channel_post", "edited_channel_post", "callback_query"],
            )
        except Exception as exc:
            if "error_code\":409" in str(exc) or "terminated by other getUpdates request" in str(exc):
                self._disable_polling(
                    "Telegram getUpdates conflict detected. Another bot poller is already active for this token."
                )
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
        self.config = ConfigManager()
        self.state_file = state_file or (relay.config_dir / "signal_gateway_state.json")
        self._recent_event_ids: deque[str] = deque(maxlen=1024)
        self._audit_file = relay.config_dir / "security_audit.jsonl"
        self._pending_confirmations_file = relay.config_dir / "signal_pending_confirmations.json"
        self._rate_limit_events: dict[str, deque[float]] = {}
        self._pending_confirmations: dict[str, dict[str, Any]] = {}
        self._admin_user_ids: set[str] = set()
        self._admin_chat_ids: set[str] = set()
        self._allow_unconfigured_admins = False
        self._rate_limit_count = 15
        self._rate_limit_window_s = 60
        self._confirm_ttl_s = 60
        self._load_state()
        self._load_security_policy()
        self._load_confirmations()

    @staticmethod
    def _csv_set(raw: Optional[str]) -> set[str]:
        if not raw:
            return set()
        return {x.strip() for x in str(raw).split(",") if x.strip()}

    def _audit(self, event: str, **details: Any) -> None:
        row = {"ts": time.time(), "provider": "signal", "event": event, "details": details}
        try:
            self._audit_file.parent.mkdir(parents=True, exist_ok=True)
            with open(self._audit_file, "a") as f:
                f.write(json.dumps(row, sort_keys=True) + "\n")
        except Exception as exc:
            logger.warning("Failed writing security audit event: %s", exc)

    def _load_security_policy(self) -> None:
        admin_users = (
            self.config.get_key("ARMORER_SIGNAL_ADMIN_USER_IDS")
            or self.config.get_key("ARMORER_ADMIN_USER_IDS")
            or ""
        )
        admin_chats = (
            self.config.get_key("ARMORER_SIGNAL_ADMIN_CHAT_IDS")
            or self.config.get_key("ARMORER_ADMIN_CHAT_IDS")
            or ""
        )
        self._admin_user_ids = self._csv_set(admin_users)
        self._admin_chat_ids = self._csv_set(admin_chats)
        open_mode = (
            self.config.get_key("ARMORER_SIGNAL_ALLOW_UNCONFIGURED_ADMINS")
            or self.config.get_key("ARMORER_GATEWAY_ALLOW_UNCONFIGURED_ADMINS")
            or "false"
        )
        self._allow_unconfigured_admins = str(open_mode).strip().lower() in {"1", "true", "on", "yes"}

        try:
            self._rate_limit_count = max(1, int(self.config.get_key("ARMORER_SIGNAL_RATE_LIMIT_COUNT") or "15"))
        except Exception:
            self._rate_limit_count = 15
        try:
            self._rate_limit_window_s = max(10, int(self.config.get_key("ARMORER_SIGNAL_RATE_LIMIT_WINDOW_S") or "60"))
        except Exception:
            self._rate_limit_window_s = 60
        try:
            self._confirm_ttl_s = max(15, int(self.config.get_key("ARMORER_CONFIRM_TTL_S") or "60"))
        except Exception:
            self._confirm_ttl_s = 60

    def _load_confirmations(self) -> None:
        try:
            if self._pending_confirmations_file.exists():
                raw = json.loads(self._pending_confirmations_file.read_text())
                if isinstance(raw, dict):
                    self._pending_confirmations = raw
        except Exception as exc:
            logger.warning("Failed loading pending Signal confirmations: %s", exc)
            self._pending_confirmations = {}
        self._expire_confirmations()

    def _save_confirmations(self) -> None:
        try:
            self._pending_confirmations_file.parent.mkdir(parents=True, exist_ok=True)
            self._pending_confirmations_file.write_text(json.dumps(self._pending_confirmations, sort_keys=True))
        except Exception as exc:
            logger.warning("Failed saving pending Signal confirmations: %s", exc)

    def _expire_confirmations(self) -> None:
        now = time.time()
        expired = [tok for tok, row in self._pending_confirmations.items() if float(row.get("expires_at", 0)) < now]
        for tok in expired:
            self._pending_confirmations.pop(tok, None)
        if expired:
            self._save_confirmations()

    def _is_admin(self, user_id: str, channel_id: str) -> bool:
        if not self._admin_user_ids and not self._admin_chat_ids:
            return self._allow_unconfigured_admins
        return (user_id in self._admin_user_ids) or (channel_id in self._admin_chat_ids)

    def _check_rate_limit(self, user_id: str) -> bool:
        now = time.time()
        bucket = self._rate_limit_events.setdefault(user_id, deque())
        while bucket and (now - bucket[0]) > self._rate_limit_window_s:
            bucket.popleft()
        if len(bucket) >= self._rate_limit_count:
            return False
        bucket.append(now)
        return True

    @staticmethod
    def _requires_confirmation(prompt: str) -> bool:
        return TelegramCoreBridge._requires_confirmation(prompt)

    def _issue_confirmation(self, channel_id: str, user_id: str, prompt: str) -> dict[str, Any]:
        self._expire_confirmations()
        token = uuid.uuid4().hex[:8]
        self._pending_confirmations[token] = {
            "channel_id": channel_id,
            "user_id": user_id,
            "prompt": prompt,
            "created_at": time.time(),
            "expires_at": time.time() + self._confirm_ttl_s,
        }
        self._save_confirmations()
        self._audit("confirmation_issued", channel_id=channel_id, user_id=user_id, token=token)
        return self.gateway.send_message(
            channel_id,
            (
                "High-risk action detected.\n"
                f"Reply with `/confirm {token}` within {self._confirm_ttl_s}s to proceed."
            ),
        )

    def _handle_confirm_command(self, channel_id: str, user_id: str, text: str) -> Optional[dict[str, Any]]:
        t = str(text or "").strip()
        if not t.lower().startswith("/confirm "):
            return None
        parts = t.split(None, 1)
        token = parts[1].strip() if len(parts) > 1 else ""
        row = self._pending_confirmations.get(token)
        if not row:
            return self.gateway.send_message(channel_id, "Invalid or expired confirmation token.")
        if str(row.get("channel_id")) != str(channel_id) or str(row.get("user_id")) != str(user_id):
            self._audit("confirmation_denied_mismatch", channel_id=channel_id, user_id=user_id, token=token)
            return self.gateway.send_message(channel_id, "Token does not match this user/chat.")
        if float(row.get("expires_at", 0)) < time.time():
            self._pending_confirmations.pop(token, None)
            self._save_confirmations()
            return self.gateway.send_message(channel_id, "Confirmation token expired.")
        prompt = str(row.get("prompt", "")).strip()
        self._pending_confirmations.pop(token, None)
        self._save_confirmations()
        self._audit("confirmation_approved", channel_id=channel_id, user_id=user_id, token=token)
        metadata = {
            "provider": "signal",
            "event_id": "",
            "channel_id": channel_id,
            "user_id": user_id,
            "message_id": None,
        }
        task_id = self.relay.submit_task(prompt=prompt, source="signal", metadata=metadata)
        result = self.relay.wait_for_response(task_id, timeout=self.response_timeout)
        reply_text = result.get("message") or "No response generated."
        return self.gateway.send_message(channel_id, reply_text)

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
        if not self._is_admin(event.user_id, event.channel_id):
            self._audit("authz_denied", channel_id=event.channel_id, user_id=event.user_id)
            return self.gateway.send_message(
                event.channel_id,
                (
                    "Access denied. Configure ARMORER_SIGNAL_ADMIN_USER_IDS/CHAT_IDS "
                    "or explicitly enable ARMORER_SIGNAL_ALLOW_UNCONFIGURED_ADMINS=true."
                ),
            )
        if not self._check_rate_limit(event.user_id):
            self._audit("rate_limited", channel_id=event.channel_id, user_id=event.user_id)
            return self.gateway.send_message(
                event.channel_id,
                f"Rate limit exceeded. Max {self._rate_limit_count} requests/{self._rate_limit_window_s}s.",
            )

        confirmed = self._handle_confirm_command(
            channel_id=event.channel_id,
            user_id=event.user_id,
            text=event.text,
        )
        if confirmed is not None:
            return confirmed
        if self._requires_confirmation(event.text):
            return self._issue_confirmation(
                channel_id=event.channel_id,
                user_id=event.user_id,
                prompt=event.text,
            )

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
