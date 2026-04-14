from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Optional

from armorer.config import ConfigManager
from armorer.security.guard_backend import detect_credential_text

_KNOWN_APP_TARGETS = {"openclaw", "influencerpy"}
_AMBIGUOUS_KEY_NAMES = {"API_KEY", "TOKEN", "SECRET", "PASSWORD", "PASSWD"}


@dataclass(frozen=True)
class CredentialInterceptionResult:
    handled: bool
    should_submit: bool
    prompt_for_core: str
    user_notice: str = ""
    app_scope: str = ""
    key_name: str = ""
    credential_type: str = ""
    confidence: float = 0.0


def conversation_id_for_source(source: str, metadata: Optional[Mapping[str, Any]]) -> str:
    meta = dict(metadata or {})
    source_name = str(source or "cli")
    channel_id = str(meta.get("channel_id") or "").strip()
    user_id = str(meta.get("user_id") or "").strip()
    if source_name in {"telegram", "signal"} and channel_id and user_id:
        return f"{source_name}:{channel_id}:{user_id}"
    channel = channel_id or user_id or "default"
    return f"{source_name}:{channel}"


def _load_json_dict(path: Path) -> dict[str, Any]:
    try:
        raw = json.loads(path.read_text())
    except Exception:
        return {}
    return raw if isinstance(raw, dict) else {}


def _infer_app_scope(config_dir: Path, source: str, metadata: Mapping[str, Any], prompt: str, app_scope_hint: str = "") -> str:
    hinted = str(app_scope_hint or "").strip().lower()
    if hinted in _KNOWN_APP_TARGETS:
        return hinted
    conversation_id = conversation_id_for_source(source, metadata)
    pending = _load_json_dict(config_dir / "pending_decisions.json").get(conversation_id)
    if isinstance(pending, dict) and str(pending.get("type") or "").strip() == "openclaw_setup":
        return "openclaw"
    focus = _load_json_dict(config_dir / "conversation_focus.json").get(conversation_id)
    if isinstance(focus, dict):
        target = str(focus.get("target") or "").strip().lower()
        if target in _KNOWN_APP_TARGETS:
            return target
    lowered = str(prompt or "").lower()
    for candidate in sorted(_KNOWN_APP_TARGETS):
        if candidate in lowered:
            return candidate
    return ""


def _infer_key_name(config_dir: Path, source: str, metadata: Mapping[str, Any], detected_key_name: str) -> str:
    conversation_id = conversation_id_for_source(source, metadata)
    pending = _load_json_dict(config_dir / "pending_decisions.json").get(conversation_id)
    if isinstance(pending, dict) and str(pending.get("type") or "").strip() == "openclaw_setup":
        step = str(pending.get("step") or "").strip()
        state = pending.get("state") if isinstance(pending.get("state"), dict) else {}
        if step == "provider_key":
            key_name = str((state or {}).get("provider_key_name") or "").strip()
            if key_name:
                return key_name
        if step == "telegram_token":
            return "TELEGRAM_BOT_TOKEN"
    return str(detected_key_name or "").strip()


def _is_ambiguous_key_name(value: str) -> bool:
    return str(value or "").strip().upper() in _AMBIGUOUS_KEY_NAMES


def intercept_gateway_credential_submission(
    *,
    config_dir: Path,
    source: str,
    metadata: Mapping[str, Any],
    prompt: str,
    app_scope_hint: str = "",
) -> CredentialInterceptionResult:
    capture = detect_credential_text(prompt)
    if capture is None:
        return CredentialInterceptionResult(handled=False, should_submit=True, prompt_for_core=prompt)

    app_scope = _infer_app_scope(config_dir, source, metadata, prompt, app_scope_hint=app_scope_hint)
    key_name = _infer_key_name(config_dir, source, metadata, capture.suggested_key_name)
    if not app_scope or not key_name or _is_ambiguous_key_name(key_name):
        return CredentialInterceptionResult(
            handled=True,
            should_submit=False,
            prompt_for_core="",
            user_notice=(
                "I detected a credential-like value, but I couldn't safely tell which app and field it belongs to. "
                "Tell me which app and credential field to store it under without resending the secret yet."
            ),
            confidence=capture.confidence,
            credential_type=capture.credential_type,
        )

    cfg = ConfigManager(env_path=str(config_dir / ".env"))
    existing_value = cfg.get_scoped_secret(app_scope, key_name, fallback_to_global=False)
    if existing_value:
        synthetic_prompt = (
            f"The requested credential is already available for {app_scope} as {key_name}. "
            f"Use {key_name} for setup/runtime access."
        )
    else:
        cfg.save_scoped_secret(
            app_scope,
            key_name,
            capture.captured_value,
            description=f"{app_scope} credential captured from {source} gateway",
        )
        synthetic_prompt = (
            f"The requested credential has been securely stored for {app_scope} as {key_name} "
            f"and is ready to use. Use {key_name} for setup/runtime access."
        )
    return CredentialInterceptionResult(
        handled=True,
        should_submit=True,
        prompt_for_core=synthetic_prompt,
        app_scope=app_scope,
        key_name=key_name,
        credential_type=capture.credential_type,
        confidence=capture.confidence,
    )
