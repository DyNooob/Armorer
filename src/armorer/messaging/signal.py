from __future__ import annotations

from typing import Any, Mapping, Optional

from armorer.messaging.gateway import MessagingGateway
from armorer.messaging.models import MessagingEvent, UserMapping


class SignalGateway(MessagingGateway):
    """
    Scaffold for Signal provider integration.

    This class establishes the same interface contract as Telegram so Signal
    can be wired into the same bridge flow when transport details are added.
    """

    provider = "signal"

    def __init__(self, endpoint: Optional[str] = None, account: Optional[str] = None):
        self.endpoint = endpoint
        self.account = account

    def send_message(self, channel_id: str, text: str, reply_to: Optional[str] = None) -> dict[str, Any]:
        raise NotImplementedError("Signal send_message is not implemented yet.")

    def normalize_event(self, payload: Mapping[str, Any]) -> Optional[MessagingEvent]:
        if not isinstance(payload, Mapping):
            return None
        source = payload.get("source")
        text = payload.get("message")
        event_id = payload.get("event_id")
        if source is None or text is None or event_id is None:
            return None
        return MessagingEvent(
            provider=self.provider,
            event_id=str(event_id),
            channel_id=str(source),
            user_id=str(source),
            text=str(text),
            raw=dict(payload),
        )

    def map_user(self, event: MessagingEvent) -> UserMapping:
        return UserMapping(
            provider=self.provider,
            external_user_id=event.user_id,
            external_channel_id=event.channel_id,
        )

