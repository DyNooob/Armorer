"""Runtime capability helpers.

Armorer Guard is built into this package, so it does not need model hardware,
optional scanner packages, or runtime installation.
"""

from __future__ import annotations


def armorer_guard_available() -> bool:
    from armorer.security.armorer_guard import armorer_guard_available as _available

    return _available()
