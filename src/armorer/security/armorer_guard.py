from __future__ import annotations

import json
import os
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class RustGuardResult:
    sanitized_text: str
    suspicious: bool
    reasons: list[str]
    confidence: float


class RustGuardUnavailable(RuntimeError):
    pass


_SUBPROCESS_RUN = subprocess.run


def _binary_name() -> str:
    return "armorer-guard.exe" if os.name == "nt" else "armorer-guard"


def _candidate_binaries() -> list[Path]:
    env_bin = str(os.getenv("ARMORER_GUARD_BIN", "") or "").strip()
    candidates: list[Path] = []
    if env_bin:
        candidates.append(Path(env_bin).expanduser())
    candidates.extend(
        [
            Path.home() / ".armorer" / "bin" / _binary_name(),
            Path("/usr/local/bin") / _binary_name(),
        ]
    )
    path_bin = shutil.which(_binary_name())
    if path_bin:
        candidates.append(Path(path_bin))
    return candidates


def _find_binary() -> Path | None:
    for candidate in _candidate_binaries():
        if candidate.exists() and os.access(candidate, os.X_OK):
            return candidate
    return None


def _inspect_with_python_backend(text: str, context: dict | None = None) -> RustGuardResult:
    from armorer.security.guard_backend import inspect_input_text

    result = inspect_input_text(str(text or ""), context=context)
    return RustGuardResult(
        sanitized_text=result.sanitized_text,
        suspicious=result.suspicious,
        reasons=sorted({str(reason) for reason in result.reasons if str(reason)}),
        confidence=round(float(result.confidence or 0.0), 2),
    )


def _python_backend_available() -> bool:
    try:
        from armorer.security.guard_backend import backend_status

        return bool(backend_status().get("available"))
    except Exception:
        return False


def armorer_guard_available() -> bool:
    return _python_backend_available() or _find_binary() is not None


def armorer_guard_backend() -> str:
    try:
        from armorer.security.guard_backend import backend_status

        status = backend_status()
        if status.get("available"):
            return str(status.get("source") or "unavailable")
    except Exception:
        pass
    if _find_binary() is not None:
        return "external_binary"
    return "unavailable"


def inspect_text(text: str, context: dict | None = None) -> RustGuardResult:
    if not str(os.getenv("ARMORER_GUARD_BIN", "") or "").strip() and _python_backend_available():
        return _inspect_with_python_backend(text, context=context)

    binary = _find_binary()
    if binary is None:
        return _inspect_with_python_backend(text, context=context)

    try:
        mode = "inspect-json" if context is not None else "inspect"
        payload = (
            json.dumps({"text": str(text or ""), "context": context}, separators=(",", ":"))
            if context is not None
            else str(text or "")
        )
        completed = _SUBPROCESS_RUN(
            [str(binary), mode],
            input=payload,
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        )
    except Exception as exc:
        raise RustGuardUnavailable(f"Armorer Guard Rust binary failed: {exc}") from exc
    if completed.returncode != 0:
        detail = (completed.stderr or completed.stdout or "").strip()
        raise RustGuardUnavailable(f"Armorer Guard Rust binary failed: {detail}")

    try:
        parsed = json.loads(completed.stdout or "{}")
    except Exception as exc:
        raise RustGuardUnavailable("Armorer Guard Rust binary returned invalid JSON") from exc
    reasons = parsed.get("reasons", [])
    if not isinstance(reasons, list):
        reasons = []
    try:
        confidence = float(parsed.get("confidence", 0.0) or 0.0)
    except Exception:
        confidence = 0.0
    return RustGuardResult(
        sanitized_text=str(parsed.get("sanitized_text", "") or ""),
        suspicious=bool(parsed.get("suspicious", False)),
        reasons=sorted({str(reason) for reason in reasons if str(reason)}),
        confidence=round(confidence, 2),
    )
