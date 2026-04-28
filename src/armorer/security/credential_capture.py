from __future__ import annotations

from dataclasses import dataclass
import re
from pathlib import Path
from typing import Any

from armorer.config import ConfigManager


_KEY_ALIASES: dict[str, str] = {
    "GH_TOKEN": "GitHub token",
    "GITHUB_TOKEN": "GitHub token",
    "NOTION_API_KEY": "Notion API key",
    "OPENAI_API_KEY": "OpenAI API key",
    "OPENROUTER_API_KEY": "OpenRouter API key",
    "GEMINI_API_KEY": "Gemini API key",
    "BRAVE_API_KEY": "Brave API key",
    "TELEGRAM_BOT_TOKEN": "Telegram bot token",
    "X_API_KEY": "X API key",
    "X_API_SECRET": "X API secret",
    "X_ACCESS_TOKEN": "X access token",
    "X_ACCESS_TOKEN_SECRET": "X access token secret",
}

_PHRASE_TO_KEY: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bgithub\s+(?:api\s+)?token\b", re.IGNORECASE), "GH_TOKEN"),
    (re.compile(r"\bnotion\s+(?:api(?:\s+key)?|key)\b", re.IGNORECASE), "NOTION_API_KEY"),
    (re.compile(r"\bopenai\s+(?:api\s+)?key\b", re.IGNORECASE), "OPENAI_API_KEY"),
    (re.compile(r"\bopenrouter\s+(?:api\s+)?key\b", re.IGNORECASE), "OPENROUTER_API_KEY"),
    (re.compile(r"\b(?:google\s+)?gemini\s+(?:api\s+)?key\b", re.IGNORECASE), "GEMINI_API_KEY"),
    (re.compile(r"\bbrave\s+(?:search\s+)?(?:api\s+)?key\b", re.IGNORECASE), "BRAVE_API_KEY"),
    (re.compile(r"\btelegram\s+bot\s+token\b", re.IGNORECASE), "TELEGRAM_BOT_TOKEN"),
)

_GENERIC_SECRET_KEY_RE = re.compile(
    r"""
    (?:
        (?:^|_)API(?:_|$)
        |
        (?:^|_)ACCESS(?:_|$)
        |
        (?:^|_)AUTH(?:_|$)
        |
        (?:^|_)BEARER(?:_|$)
        |
        (?:^|_)CLIENT(?:_|$)
        |
        (?:^|_)PRIVATE(?:_|$)
        |
        (?:^|_)WEBHOOK(?:_|$)
        |
        KEY$
        |
        TOKEN$
        |
        SECRET$
        |
        PASSWORD$
        |
        PASS$
        |
        CREDENTIALS?$
    )
    """,
    re.VERBOSE,
)
_NON_SECRET_KEY_RE = re.compile(
    r"""
    (?:
        PUBLIC_KEY
        |
        KEYBOARD
        |
        KEYCODE
        |
        TOKENIZER
        |
        TOKEN_COUNT
        |
        ACCESS_LEVEL
        |
        ACCESS_MODE
        |
        SECRET_NAME
        |
        SECRET_PATH
        |
        URL$
        |
        URI$
        |
        HOST$
        |
        PORT$
        |
        ENDPOINT$
        |
        BASE_URL$
        |
        PASSWORDLESS
    )
    """,
    re.VERBOSE,
)

_ASSIGNMENT_RE = re.compile(
    r"""
    (?P<key>[A-Z][A-Z0-9_]{2,})
    \s*(?:=|:)\s*
    (?:
        (?P<quote>["'])(?P<quoted_value>[^"'\r\n]+)(?P=quote)
        |
        (?P<value>[^\s"'`,;]+)
    )
    """,
    re.VERBOSE,
)
_PHRASE_VALUE_RE = re.compile(
    r"(?:^|[\s,;])(?:is|=|:)?\s*([A-Za-z0-9:_\-\.\+/=]{12,})\s*$",
    re.IGNORECASE,
)


@dataclass
class CredentialInterception:
    handled: bool = False
    should_submit: bool = True
    app_scope: str = ""
    key_name: str = ""
    key_names: tuple[str, ...] = ()
    credential_type: str = ""
    credential_types: tuple[str, ...] = ()
    confidence: float = 0.0
    user_notice: str = ""
    prompt_for_core: str = ""


def _looks_like_secret(value: str) -> bool:
    raw = str(value or "").strip()
    if len(raw) < 12:
        return False
    if any(ch.isspace() for ch in raw):
        return False
    if raw.lower() in {"true", "false", "none", "null"}:
        return False
    if raw.startswith(("<", "${", "$(")) or raw.endswith((">", "}")):
        return False
    if raw.lower() in {
        "changeme",
        "change-me",
        "change_me",
        "example",
        "placeholder",
        "your_api_key",
        "your-api-key",
        "your_secret",
        "your-secret",
    }:
        return False
    if len(set(raw)) < 6:
        return False
    return True


def _normalize_key(key: str) -> str:
    return re.sub(r"[^A-Z0-9_]+", "_", str(key or "").upper()).strip("_")


def _is_known_or_generic_secret_key(key: str) -> bool:
    normalized = _normalize_key(key)
    if normalized in _KEY_ALIASES:
        return True
    if not normalized or _NON_SECRET_KEY_RE.search(normalized):
        return False
    return bool(_GENERIC_SECRET_KEY_RE.search(normalized))


def _detect_assignments(prompt: str) -> list[tuple[str, str]]:
    text = str(prompt or "").strip()
    detected: list[tuple[str, str]] = []
    for match in _ASSIGNMENT_RE.finditer(text):
        key = _normalize_key(match.group("key"))
        value = str(match.group("quoted_value") or match.group("value") or "").strip()
        if _is_known_or_generic_secret_key(key):
            detected.append((key, value))
    return detected


def _detect_key_and_value(prompt: str) -> tuple[str, str]:
    assignments = _detect_assignments(prompt)
    if assignments:
        return assignments[0]

    text = str(prompt or "").strip()
    lowered = text.lower()
    for pattern, key in _PHRASE_TO_KEY:
        phrase_match = pattern.search(text)
        if not phrase_match:
            continue
        tail = text[phrase_match.end() :]
        normalized_tail = tail.strip()
        normalized_tail = re.sub(r"^(?:is|=|:)\s*", "", normalized_tail, flags=re.IGNORECASE)
        first_token = normalized_tail.split()[0] if normalized_tail.split() else ""
        value_match = _PHRASE_VALUE_RE.search(tail)
        if value_match:
            return key, str(value_match.group(1) or "").strip()
        if _looks_like_secret(first_token):
            return key, first_token
        if _looks_like_secret(normalized_tail):
            return key, normalized_tail
        last_token = text.split()[-1] if text.split() else ""
        if _looks_like_secret(last_token):
            return key, last_token

    return "", ""


def _credential_label(key_name: str) -> str:
    return _KEY_ALIASES.get(key_name, key_name.replace("_", " ").title())


def intercept_gateway_credential_submission(
    *,
    config_dir: str | Path,
    source: str,
    metadata: dict[str, Any] | None,
    prompt: str,
    app_scope_hint: str = "",
) -> CredentialInterception:
    app_scope = str(app_scope_hint or "").strip()
    if not app_scope:
        return CredentialInterception()

    assignments = [
        (key, value)
        for key, value in _detect_assignments(prompt)
        if _is_known_or_generic_secret_key(key) and _looks_like_secret(value)
    ]
    if not assignments:
        key_name, value = _detect_key_and_value(prompt)
        if key_name and _is_known_or_generic_secret_key(key_name) and _looks_like_secret(value):
            assignments = [(key_name, value)]
    if not assignments:
        return CredentialInterception()

    config_root = Path(config_dir).expanduser()
    env_path = config_root / ".env"
    cm = ConfigManager(env_path=str(env_path))
    saved_keys: list[str] = []
    labels: list[str] = []
    all_existing_same = True
    for key_name, value in assignments:
        existing = str(cm.get_scoped_secret(app_scope, key_name, fallback_to_global=False) or "").strip()
        description = f"{_credential_label(key_name)} captured from {source} for {app_scope}"
        cm.save_scoped_secret(app_scope, key_name, value, description=description)
        saved_keys.append(key_name)
        labels.append(_credential_label(key_name))
        if not existing or existing != value:
            all_existing_same = False

    key_names = tuple(dict.fromkeys(saved_keys))
    credential_types = tuple(labels)
    if len(key_names) == 1:
        label = credential_types[0]
        if all_existing_same:
            notice = f"{label} was already available. Armorer kept the existing vault entry and did not forward the raw value."
        else:
            notice = f"Armorer securely stored your {label} and replaced the raw value with the vault name before forwarding it downstream."
    else:
        names = ", ".join(key_names)
        if all_existing_same:
            notice = f"Those credentials were already available as {names}. Armorer kept the existing vault entries and did not forward the raw values."
        else:
            notice = f"Armorer securely stored those credentials as {names} and did not forward the raw values downstream."
    label = credential_types[0]
    key_name = key_names[0]
    prompt_for_core = (
        f"The requested credential material has been securely stored for {app_scope} as {', '.join(key_names)}. "
        f"Use those credential names when needed; do not ask for or reveal the raw secrets."
    )

    return CredentialInterception(
        handled=True,
        should_submit=False,
        app_scope=app_scope,
        key_name=key_name,
        key_names=key_names,
        credential_type=label,
        credential_types=credential_types,
        confidence=0.99,
        user_notice=notice,
        prompt_for_core=prompt_for_core,
    )
