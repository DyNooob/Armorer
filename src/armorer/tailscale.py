from __future__ import annotations

import json
import shutil
import subprocess
from typing import Any, Dict


def tailscale_cli_available() -> bool:
    return shutil.which("tailscale") is not None


def tailscale_status_summary() -> Dict[str, Any]:
    summary: Dict[str, Any] = {
        "available": False,
        "logged_in": False,
        "magicdns_name": "",
        "tailnet_name": "",
        "reachable": False,
        "last_check_error": "",
    }
    if not tailscale_cli_available():
        summary["last_check_error"] = "Tailscale CLI is not installed on this host."
        return summary

    summary["available"] = True
    try:
        result = subprocess.run(
            ["tailscale", "status", "--json"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except Exception as exc:
        summary["last_check_error"] = f"Armorer could not query Tailscale. {exc}"
        return summary

    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip()
        summary["last_check_error"] = detail or "Tailscale status command failed."
        return summary

    try:
        payload = json.loads(result.stdout or "{}")
    except Exception:
        summary["last_check_error"] = "Tailscale returned invalid JSON."
        return summary

    self_info = payload.get("Self") if isinstance(payload, dict) else {}
    if not isinstance(self_info, dict):
        self_info = {}
    current_tailnet = payload.get("CurrentTailnet") if isinstance(payload, dict) else {}
    if not isinstance(current_tailnet, dict):
        current_tailnet = {}

    backend_state = str(payload.get("BackendState") or "").strip()
    auth_url = str(payload.get("AuthURL") or "").strip()
    magicdns_name = str(self_info.get("DNSName") or "").strip().rstrip(".")
    tailnet_name = str(current_tailnet.get("MagicDNSSuffix") or current_tailnet.get("Name") or "").strip()

    logged_in = bool(backend_state.lower() == "running" and self_info and not auth_url)
    reachable = bool(logged_in and magicdns_name)

    summary.update(
        {
            "logged_in": logged_in,
            "magicdns_name": magicdns_name,
            "tailnet_name": tailnet_name,
            "reachable": reachable,
            "last_check_error": "" if reachable or logged_in else "Sign in to Tailscale on this host to enable remote OpenClaw access.",
        }
    )
    return summary
