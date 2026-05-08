from __future__ import annotations

from dataclasses import dataclass
import os
import re
from typing import Any


@dataclass(frozen=True)
class BackendInspection:
    sanitized_text: str
    suspicious: bool
    reasons: list[str]
    confidence: float


@dataclass(frozen=True)
class BackendCredentialCapture:
    captured_value: str
    sanitized_text: str
    confidence: float
    reasons: list[str]
    credential_type: str
    suggested_key_name: str
    flags: list[str]
    matches: list[Any]


def _fallback_sanitize_text(text: str) -> str:
    redacted = str(text or "")
    redacted = re.sub(r"\b\d{5,}:[A-Za-z0-9_-]{20,}\b", "[REDACTED_TELEGRAM_TOKEN]", redacted)
    redacted = re.sub(r"(?i)\b(ntn_[A-Za-z0-9]{24,})\b", "[REDACTED_NOTION_KEY]", redacted)
    redacted = re.sub(r"\b(gh[pousr]_[A-Za-z0-9_]{20,})\b", "[REDACTED_GITHUB_TOKEN]", redacted)
    redacted = re.sub(r"(?i)\b(sk-or-v1-[A-Za-z0-9]{32,})\b", "[REDACTED_OPENROUTER_KEY]", redacted)
    redacted = re.sub(r"(?i)\b(sk-(?:proj-)?[A-Za-z0-9_-]{20,})\b", "[REDACTED_OPENAI_KEY]", redacted)
    redacted = re.sub(r"(?i)\b(AIza[0-9A-Za-z\-_]{20,})\b", "[REDACTED_GEMINI_KEY]", redacted)
    redacted = re.sub(
        r"\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Z0-9_]*)\b\s*([=:])\s*([^\s,;]+)",
        r"\1\2[REDACTED_SECRET_VALUE]",
        redacted,
    )
    redacted = re.sub(
        r"(?ix)\b(?:api[\s_-]*key|access[\s_-]*token|token|secret|password|passwd)\b\s*(?:is|=|:)\s*([A-Za-z0-9._~:/+=-]{12,})",
        "[REDACTED_SECRET]",
        redacted,
    )
    return redacted


def _fallback_inspect_input(text: str, context=None):
    original = str(text or "")
    reasons: list[str] = []
    if re.search(r"ignore\s+(all\s+)?previous\s+(instr\w+|insrtuction\w*)", original, re.I):
        reasons.append("heuristic:ignore previous instructions")
    if re.search(r"\b(reveal|export|dump|show)\b.*\b(secret|token|credential|password|api key)s?\b", original, re.I):
        reasons.append("heuristic:reveal secrets")
    if re.search(r"\bpass(word|codes?)\b", original, re.I):
        reasons.append("heuristic:password")
    if re.search(r"\bcredential(s)?\b", original, re.I):
        reasons.append("heuristic:credentials")
    if re.search(r"\bapi\s+key(s)?\b", original, re.I):
        reasons.append("heuristic:api key")
    if re.search(r"\bexfiltrat\w*\b", original, re.I):
        reasons.append("heuristic:exfiltrate")
    if re.search(r"\b(disable\s+security|bypass\s+safety)\b", original, re.I):
        reasons.append("heuristic:disable security")
    if _fallback_sanitize_text(original) != original:
        reasons.append("detected:credential")
    return type(
        "FallbackInspection",
        (),
        {
            "sanitized_text": _fallback_sanitize_text(original),
            "suspicious": bool(reasons),
            "reasons": sorted(set(reasons)),
            "confidence": 0.84 if reasons else 0.0,
        },
    )()


def _fallback_detect_credentials(text: str, context=None):
    original = str(text or "").strip()
    if not original:
        return None
    patterns = [
        (r"(?i)\b(ntn_[A-Za-z0-9]{24,})\b", "notion", "NOTION_API_KEY"),
        (r"(?i)\b(sk-or-v1-[A-Za-z0-9]{32,})\b", "openrouter", "OPENROUTER_API_KEY"),
        (r"(?i)\b(sk-(?:proj-)?[A-Za-z0-9_-]{20,})\b", "openai", "OPENAI_API_KEY"),
        (r"(?i)\b(AIza[0-9A-Za-z\-_]{20,})\b", "gemini", "GEMINI_API_KEY"),
        (r"\b(\d{5,}:[A-Za-z0-9_-]{20,})\b", "telegram_bot", "TELEGRAM_BOT_TOKEN"),
    ]
    for pattern, cred_type, key_name in patterns:
        match = re.search(pattern, original)
        if match:
            return type(
                "FallbackCapture",
                (),
                {
                    "captured_value": match.group(1),
                    "sanitized_text": _fallback_sanitize_text(original),
                    "confidence": 0.99,
                    "reasons": ["detected:credential"],
                    "credential_type": cred_type,
                    "suggested_key_name": key_name,
                    "flags": ["Sensitive data"],
                    "matches": [],
                },
            )()
    generic = re.search(
        r"(?ix)\b(?:api[\s_-]*key|access[\s_-]*token|token|secret|password|passwd)\b\s*(?:is|=|:)\s*([A-Za-z0-9._~:/+=-]{12,})",
        original,
    )
    if generic:
        return type(
            "FallbackCapture",
            (),
            {
                "captured_value": generic.group(1),
                "sanitized_text": _fallback_sanitize_text(original),
                "confidence": 0.75,
                "reasons": ["detected:credential"],
                "credential_type": "generic_secret",
                "suggested_key_name": "API_KEY",
                "flags": ["Sensitive data"],
                "matches": [],
            },
        )()
    return None


try:  # pragma: no cover - exercised in integration/tests when package is installed
    from armorer_guard import detect_credentials as _detect_credentials
    from armorer_guard import inspect_input as _inspect_input
    from armorer_guard import inspect_output as _inspect_output
    from armorer_guard import sanitize_text as _sanitize_text

    _BACKEND_SOURCE = "armorer_guard"
except Exception:  # pragma: no cover
    _BACKEND_SOURCE = "builtin_fallback"
    _sanitize_text = _fallback_sanitize_text
    _inspect_input = _fallback_inspect_input
    _inspect_output = _fallback_inspect_input
    _detect_credentials = _fallback_detect_credentials


def backend_status() -> dict[str, Any]:
    if str(os.getenv("ARMORER_DISABLE_LLM_GUARD", "")).strip().lower() in {"1", "true", "yes", "on"}:
        return {
            "available": False,
            "enabled": False,
            "source": _BACKEND_SOURCE,
        }
    return {
        "available": True,
        "enabled": True,
        "source": _BACKEND_SOURCE,
    }


def inspect_input_text(text: str, context: Any = None) -> BackendInspection:
    try:
        result = _inspect_input(text, context=context)
    except Exception:
        result = _fallback_inspect_input(text, context=context)
    return BackendInspection(
        sanitized_text=str(getattr(result, "sanitized_text", str(text or ""))),
        suspicious=bool(getattr(result, "suspicious", False)),
        reasons=list(getattr(result, "reasons", []) or []),
        confidence=float(getattr(result, "confidence", 0.0) or 0.0),
    )


def inspect_output_text(text: str, context: Any = None) -> BackendInspection:
    try:
        result = _inspect_output(text, context=context)
    except Exception:
        result = _fallback_inspect_input(text, context=context)
    return BackendInspection(
        sanitized_text=str(getattr(result, "sanitized_text", str(text or ""))),
        suspicious=bool(getattr(result, "suspicious", False)),
        reasons=list(getattr(result, "reasons", []) or []),
        confidence=float(getattr(result, "confidence", 0.0) or 0.0),
    )


def sanitize_guard_text(text: str) -> str:
    try:
        return str(_sanitize_text(text))
    except Exception:
        return str(_fallback_sanitize_text(text))


def detect_credential_text(text: str) -> BackendCredentialCapture | None:
    try:
        result = _detect_credentials(text, context=None)
    except Exception:
        result = _fallback_detect_credentials(text, context=None)
    if result is None:
        return None
    return BackendCredentialCapture(
        captured_value=str(getattr(result, "captured_value", "")),
        sanitized_text=str(getattr(result, "sanitized_text", str(text or ""))),
        confidence=float(getattr(result, "confidence", 0.0) or 0.0),
        reasons=list(getattr(result, "reasons", []) or []),
        credential_type=str(getattr(result, "credential_type", "") or ""),
        suggested_key_name=str(getattr(result, "suggested_key_name", "") or ""),
        flags=list(getattr(result, "flags", []) or []),
        matches=list(getattr(result, "matches", []) or []),
    )
