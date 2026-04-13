from __future__ import annotations

import secrets
from pathlib import Path
from typing import Any, Dict


TELEGRAM_CHANNEL_MODE_DIRECT = "direct"
TELEGRAM_CHANNEL_MODE_PROXY_WEBHOOK = "proxy-webhook"

DEFAULT_OPENCLAW_TELEGRAM_INTERNAL_HOST = "127.0.0.1"
DEFAULT_OPENCLAW_TELEGRAM_INTERNAL_PORT = 8787
DEFAULT_OPENCLAW_TELEGRAM_INTERNAL_PATH = "/telegram-webhook"


def normalize_openclaw_telegram_channel_mode(value: Any) -> str:
    mode = str(value or "").strip().lower()
    if mode in {"proxy-webhook", "managed-proxy-webhook", "webhook-proxy"}:
        return TELEGRAM_CHANNEL_MODE_PROXY_WEBHOOK
    return TELEGRAM_CHANNEL_MODE_DIRECT


def build_openclaw_telegram_proxy_path(agent: str) -> str:
    normalized = str(agent or "").strip().strip("/")
    return f"/api/openclaw/telegram/{normalized}/webhook"


def build_openclaw_public_webhook_url(public_base_url: str, agent: str) -> str:
    base = str(public_base_url or "").strip().rstrip("/")
    if not base:
        return ""
    return f"{base}{build_openclaw_telegram_proxy_path(agent)}"


def default_openclaw_internal_webhook_url() -> str:
    return (
        f"http://{DEFAULT_OPENCLAW_TELEGRAM_INTERNAL_HOST}:"
        f"{DEFAULT_OPENCLAW_TELEGRAM_INTERNAL_PORT}{DEFAULT_OPENCLAW_TELEGRAM_INTERNAL_PATH}"
    )


def ensure_openclaw_telegram_webhook_secret(value: str = "") -> str:
    token = str(value or "").strip()
    return token if token else secrets.token_urlsafe(24)


def build_openclaw_telegram_proxy_contract(
    *,
    mode: str,
    public_webhook_url: str,
    internal_webhook_url: str,
    webhook_secret: str,
) -> Dict[str, Any]:
    normalized_mode = normalize_openclaw_telegram_channel_mode(mode)
    return {
        "mode": normalized_mode,
        "publicWebhookUrl": str(public_webhook_url or "").strip(),
        "internalWebhookUrl": str(internal_webhook_url or "").strip() or default_openclaw_internal_webhook_url(),
        "webhookSecret": ensure_openclaw_telegram_webhook_secret(webhook_secret),
        "protected": normalized_mode == TELEGRAM_CHANNEL_MODE_PROXY_WEBHOOK,
    }


def read_openclaw_telegram_proxy_contract(data: Dict[str, Any] | None) -> Dict[str, Any]:
    source = data if isinstance(data, dict) else {}
    armorer_cfg = source.get("armorer", {}) if isinstance(source.get("armorer"), dict) else {}
    proxy_cfg = armorer_cfg.get("telegramProxy", {}) if isinstance(armorer_cfg.get("telegramProxy"), dict) else {}
    return build_openclaw_telegram_proxy_contract(
        mode=proxy_cfg.get("mode"),
        public_webhook_url=proxy_cfg.get("publicWebhookUrl") or "",
        internal_webhook_url=proxy_cfg.get("internalWebhookUrl") or "",
        webhook_secret=proxy_cfg.get("webhookSecret") or "",
    )


def load_openclaw_telegram_proxy_contract(config_path: Path) -> Dict[str, Any]:
    try:
        import json

        payload = json.loads(config_path.read_text(encoding="utf-8"))
    except Exception:
        payload = {}
    if not isinstance(payload, dict):
        payload = {}
    return read_openclaw_telegram_proxy_contract(payload)
