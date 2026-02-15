from __future__ import annotations

import shlex
import subprocess
from typing import Any, Dict, List, Optional

from armorer.agent_sdk import tool


def _run_armorer(args: List[str], timeout: Optional[int] = None) -> Dict[str, Any]:
    """Run an armorer CLI command non-interactively and capture output."""
    cmd = ["armorer"] + args
    try:
        run_kwargs = {"capture_output": True, "text": True}
        if timeout is not None and timeout > 0:
            run_kwargs["timeout"] = timeout
        res = subprocess.run(cmd, **run_kwargs)
        return {
            "ok": res.returncode == 0,
            "returncode": res.returncode,
            "stdout": (res.stdout or "").strip()[-12000:],
            "stderr": (res.stderr or "").strip()[-12000:],
            "command": " ".join(cmd),
        }
    except subprocess.TimeoutExpired as e:
        out = (e.stdout or "") if isinstance(e.stdout, str) else ""
        err = (e.stderr or "") if isinstance(e.stderr, str) else ""
        return {
            "ok": False,
            "returncode": 124,
            "stdout": out[-12000:],
            "stderr": f"Timeout after {timeout}s.\n{err[-12000:]}".strip(),
            "command": " ".join(cmd),
        }
    except Exception as e:
        return {
            "ok": False,
            "returncode": 1,
            "stdout": "",
            "stderr": str(e),
            "command": " ".join(cmd),
        }


@tool
def install_agent(agent: str, alias: Optional[str] = None, skip_scan: bool = True) -> Dict[str, Any]:
    """
    Install an agent via Armorer in non-interactive mode.

    Notes:
    - Uses --yes for deterministic non-interactive execution.
    - Uses --skip-scan by default for faster execution from chat.
    """
    args = ["install", agent, "--yes"]
    if skip_scan:
        args.append("--skip-scan")
    if alias:
        args.extend(["--alias", alias.strip()])
    return _run_armorer(args)


@tool
def run_agent(agent: str, mode: str = "background", command: Optional[str] = None) -> Dict[str, Any]:
    """
    Run an installed agent.

    Args:
    - agent: alias or agent id.
    - mode: usually 'background' for non-interactive core execution.
    - command: optional command passed after '--' (e.g. 'status').
    """
    args = ["run", agent]
    if mode:
        args.extend(["--mode", mode])
    if command:
        parts = [p for p in str(command).strip().split(" ") if p]
        if parts:
            args.append("--")
            args.extend(parts)
    return _run_armorer(args)


@tool
def stop_agent(agent: str) -> Dict[str, Any]:
    """Stop an installed agent's running services."""
    return _run_armorer(["stop", agent])


@tool
def uninstall_agent(agent: str, force: bool = True) -> Dict[str, Any]:
    """Uninstall an installed agent (force by default for non-interactive usage)."""
    args = ["uninstall", agent]
    if force:
        args.append("--force")
    return _run_armorer(args)


@tool
def list_agents() -> Dict[str, Any]:
    """Return the output of `armorer list`."""
    return _run_armorer(["list"])


@tool
def armorer_cli(command: str, timeout: Optional[int] = None) -> Dict[str, Any]:
    """
    Run any Armorer CLI command (without using a shell).

    Examples:
    - "list"
    - "run openclaw --mode background"
    - "install openclaw --yes --skip-scan"
    """
    raw = (command or "").strip()
    if not raw:
        return {
            "ok": False,
            "returncode": 2,
            "stdout": "",
            "stderr": "No command provided.",
            "command": "armorer",
        }

    # Allow both "list" and "armorer list" inputs.
    if raw.startswith("armorer "):
        raw = raw[len("armorer ") :].strip()

    try:
        args = shlex.split(raw)
    except Exception as e:
        return {
            "ok": False,
            "returncode": 2,
            "stdout": "",
            "stderr": f"Invalid command parsing: {e}",
            "command": f"armorer {raw}",
        }

    if not args:
        return {
            "ok": False,
            "returncode": 2,
            "stdout": "",
            "stderr": "No valid command tokens provided.",
            "command": "armorer",
        }

    return _run_armorer(args, timeout=timeout)
