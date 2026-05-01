"""Auth helpers for Armorer web API."""

from __future__ import annotations

import os
import secrets

from typing import List

from fastapi import Header, HTTPException, status

from armorer.config import resolve_armorer_config_dir


TOKEN_ENV_NAME = "ARMORER_UI_API_TOKEN"
TOKEN_HEADER_NAME = "X-ARMORER-UI-TOKEN"


def _resolve_persisted_ui_token() -> str:
    token_path = resolve_armorer_config_dir() / "ui-api-token"
    try:
        return token_path.read_text(encoding="utf-8").strip()
    except Exception:
        return ""


def _resolve_expected_ui_tokens() -> List[str]:
    tokens: List[str] = []
    for candidate in (os.getenv(TOKEN_ENV_NAME), _resolve_persisted_ui_token()):
        token = str(candidate or "").strip()
        if token and token not in tokens:
            tokens.append(token)
    return tokens


def require_ui_token(x_armorer_ui_token: str | None = Header(default=None)) -> None:
    expected_tokens = _resolve_expected_ui_tokens()
    if not expected_tokens:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"{TOKEN_ENV_NAME} is not configured on the server.",
        )
    provided = str(x_armorer_ui_token or "").strip()
    if not any(secrets.compare_digest(provided, expected) for expected in expected_tokens):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid API token.",
        )


def ui_token_is_valid(provided: str | None) -> bool:
    expected_tokens = _resolve_expected_ui_tokens()
    if not expected_tokens:
        return False
    candidate = str(provided or "").strip()
    return any(secrets.compare_digest(candidate, expected) for expected in expected_tokens)
