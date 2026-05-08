"""Armorer Core package.

Re-exports public symbols so that ``from armorer.core import ArmorerCoreHandler``
and similar test-facing imports continue to work after the modularization.
"""

import subprocess  # noqa: F401 – tests patch armorer.core.subprocess
import time  # noqa: F401 – tests patch armorer.core.time
from pathlib import Path
from threading import Thread  # noqa: F401 – tests patch armorer.core.Thread

from armorer.core.singleton import (
    _is_pid_alive,
    _process_matches_config_dir,
    _list_running_host_core_pids,
    _advisory_lock,
    _release_owned_pid_file,
    _claim_host_core_singleton,
)
from armorer.core.response import _normalize_core_response
from armorer.core.handler import (
    ArmorerCoreHandler,
    SupersededTaskError,
    OpenClawSetupExecutionError,
)
from armorer.core.entry import start_core

# Re-export symbols that the old monolithic core.py exposed at module level.
# Tests and production code may reference these via ``armorer.core.<symbol>``.
from armorer.agent import BaseAgent  # noqa: F401
from armorer.registry import AppRegistry, AppMetadata  # noqa: F401
from armorer.config import ConfigManager  # noqa: F401
from armorer.messaging import InboxOutboxRelay, SignalCoreBridge, TelegramCoreBridge  # noqa: F401
from armorer.messaging.telegram import TelegramGateway, escape_markdown_v2  # noqa: F401
from armorer.messaging.signal import SignalGateway  # noqa: F401
from armorer.skills import SkillManager  # noqa: F401
from armorer.catalog import resolve_playbook  # noqa: F401


def _start_optional_messaging_bridges(config_dir: Path) -> list[Thread]:
    """Start configured messaging bridges for compatibility with the old core module."""
    config_path = Path(config_dir)
    config_manager = ConfigManager()
    relay = InboxOutboxRelay(config_dir=config_path)
    threads: list[Thread] = []

    telegram_token = (
        config_manager.get_armorer_telegram_bot_token()
        or config_manager.get_key("ARMORER_TELEGRAM_BOT_TOKEN")
        or config_manager.get_key("TELEGRAM_BOT_TOKEN")
    )
    if telegram_token:
        gateway = TelegramGateway(bot_token=telegram_token)
        bridge = TelegramCoreBridge(gateway=gateway, relay=relay)
        thread = Thread(target=bridge.run_forever, daemon=True)
        thread.start()
        threads.append(thread)

    signal_account = config_manager.get_key("SIGNAL_ACCOUNT")
    if signal_account:
        endpoint = config_manager.get_key("SIGNAL_ENDPOINT") or "http://127.0.0.1:8085"
        gateway = SignalGateway(endpoint=endpoint, account=signal_account)
        bridge = SignalCoreBridge(gateway=gateway, relay=relay)
        thread = Thread(target=bridge.run_forever, daemon=True)
        thread.start()
        threads.append(thread)

    return threads

__all__ = [
    "ArmorerCoreHandler",
    "SupersededTaskError",
    "OpenClawSetupExecutionError",
    "_is_pid_alive",
    "_list_running_host_core_pids",
    "_advisory_lock",
    "_release_owned_pid_file",
    "_claim_host_core_singleton",
    "_normalize_core_response",
    "_start_optional_messaging_bridges",
    "start_core",
    "BaseAgent",
    "AppRegistry",
    "AppMetadata",
    "ConfigManager",
    "InboxOutboxRelay",
    "TelegramGateway",
    "TelegramCoreBridge",
    "SignalGateway",
    "SignalCoreBridge",
    "escape_markdown_v2",
    "SkillManager",
    "resolve_playbook",
]
