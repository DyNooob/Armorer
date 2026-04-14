from __future__ import annotations

from typing import Any, Callable

from armorer.config import ConfigManager
from armorer.messaging.telegram import TelegramGateway


def send_guard_notification(
    config_manager: ConfigManager,
    chat_id: str,
    text: str,
    reply_markup: dict[str, Any] | None = None,
) -> None:
    token = str(config_manager.get_armorer_telegram_bot_token() or "").strip()
    if not token or not str(chat_id or "").strip():
        return
    gateway = TelegramGateway(bot_token=token)
    gateway.send_message(str(chat_id), text, reply_markup=reply_markup, parse_mode="MarkdownV2")


def build_guard_notifier(config_manager: ConfigManager) -> Callable[[str, str, dict[str, Any] | None], None]:
    def _notifier(chat_id: str, text: str, reply_markup: dict[str, Any] | None = None) -> None:
        send_guard_notification(config_manager, chat_id, text, reply_markup=reply_markup)

    return _notifier
