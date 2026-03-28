from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


@dataclass(slots=True)
class ArmorerRunContext:
    session_id: str
    task_id: str
    source: str
    conversation_id: str
    prompt: str
    runtime_snapshot: dict[str, Any] = field(default_factory=dict)
    memory_facts: list[dict[str, Any]] = field(default_factory=list)
    verification_ledger: list[dict[str, Any]] = field(default_factory=list)
    policy_flags: dict[str, Any] = field(default_factory=dict)
    installed_agents_cache: list[dict[str, Any]] = field(default_factory=list)

