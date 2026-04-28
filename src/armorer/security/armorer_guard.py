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


_BUILT = False
_SUBPROCESS_RUN = subprocess.run


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[3]


def _binary_name() -> str:
    return "armorer-guard.exe" if os.name == "nt" else "armorer-guard"


def _candidate_binaries() -> list[Path]:
    env_bin = str(os.getenv("ARMORER_GUARD_BIN", "") or "").strip()
    candidates: list[Path] = []
    if env_bin:
        candidates.append(Path(env_bin).expanduser())
    root = _repo_root()
    candidates.extend(
        [
            root / "target" / "release" / _binary_name(),
            root / "target" / "debug" / _binary_name(),
            root / "rust" / "armorer-guard" / "target" / "release" / _binary_name(),
            root / "rust" / "armorer-guard" / "target" / "debug" / _binary_name(),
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


def _build_binary() -> Path | None:
    global _BUILT
    if _BUILT:
        return _find_binary()
    _BUILT = True
    if shutil.which("cargo") is None:
        return None
    root = _repo_root()
    try:
        _SUBPROCESS_RUN(
            ["cargo", "build", "--release", "-p", "armorer-guard"],
            cwd=root,
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
    except Exception:
        return None
    return _find_binary()


def armorer_guard_available() -> bool:
    return _find_binary() is not None or _build_binary() is not None


def inspect_text(text: str) -> RustGuardResult:
    binary = _find_binary() or _build_binary()
    if binary is None:
        raise RustGuardUnavailable(
            "Armorer Guard Rust binary is unavailable. Run `cargo build --release -p armorer-guard`."
        )

    try:
        completed = _SUBPROCESS_RUN(
            [str(binary)],
            input=str(text or ""),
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
