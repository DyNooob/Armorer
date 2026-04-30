"""Runtime capability helpers.

Armorer ships with a basic scanner fallback and can use the private Armorer Guard
binary/package when it is installed.
"""

from __future__ import annotations


def armorer_guard_available() -> bool:
    from armorer.security.armorer_guard import armorer_guard_available as _available

    return _available()
