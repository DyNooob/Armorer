from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Any, Dict, List


def _extract_json(text: str) -> Dict[str, Any]:
    raw = (text or "").strip()
    if not raw:
        return {}
    try:
        data = json.loads(raw)
        return data if isinstance(data, dict) else {}
    except Exception:
        pass
    start = raw.find("{")
    end = raw.rfind("}")
    if start != -1 and end != -1 and end > start:
        try:
            data = json.loads(raw[start : end + 1])
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}
    return {}


def _run_openclaw_cli(install_dir: Path, args: List[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [
            "docker",
            "compose",
            "-f",
            str(install_dir / "docker-compose.yml"),
            "--env-file",
            str(install_dir / ".env"),
            "run",
            "--rm",
            "openclaw-cli",
            *args,
        ],
        cwd=install_dir,
        capture_output=True,
        text=True,
        check=False,
    )


def bind_openclaw_channels(install_dir: Path, enabled_channels: List[str], secrets_map: Dict[str, str]) -> Dict[str, Any]:
    bound: List[str] = []
    warnings: List[str] = []

    for channel in enabled_channels:
        if channel == "telegram":
            token = (secrets_map.get("TELEGRAM_BOT_TOKEN") or "").strip()
            if not token:
                warnings.append("Telegram enabled but TELEGRAM_BOT_TOKEN is missing, so Armorer could not bind it.")
                continue
            result = _run_openclaw_cli(install_dir, ["channels", "add", "--channel", "telegram", "--token", token])
        elif channel == "discord":
            token = (secrets_map.get("DISCORD_BOT_TOKEN") or "").strip()
            if not token:
                warnings.append("Discord enabled but DISCORD_BOT_TOKEN is missing, so Armorer could not bind it.")
                continue
            result = _run_openclaw_cli(install_dir, ["channels", "add", "--channel", "discord", "--token", token])
        elif channel == "slack":
            bot_token = (secrets_map.get("SLACK_BOT_TOKEN") or "").strip()
            app_token = (secrets_map.get("SLACK_APP_TOKEN") or "").strip()
            if not bot_token or not app_token:
                warnings.append("Slack enabled but SLACK_BOT_TOKEN or SLACK_APP_TOKEN is missing, so Armorer could not bind it.")
                continue
            result = _run_openclaw_cli(
                install_dir,
                ["channels", "add", "--channel", "slack", "--bot-token", bot_token, "--app-token", app_token],
            )
        else:
            warnings.append(f"Armorer does not know how to bind channel '{channel}'.")
            continue

        if result.returncode == 0:
            bound.append(channel)
        else:
            err = (result.stderr or result.stdout or "").strip()
            warnings.append(f"Failed to bind {channel}: {err.splitlines()[-1] if err else 'unknown error'}")

    return {"bound_channels": bound, "warnings": warnings}


def verify_openclaw_channels(install_dir: Path, enabled_channels: List[str]) -> Dict[str, Any]:
    result = _run_openclaw_cli(install_dir, ["channels", "status", "--probe", "--json"])
    payload = _extract_json(result.stdout)
    statuses: Dict[str, Dict[str, Any]] = {}
    warnings: List[str] = []

    accounts = payload.get("channelAccounts", {}) if isinstance(payload.get("channelAccounts"), dict) else {}
    for channel in enabled_channels:
        raw_accounts = accounts.get(channel)
        if not isinstance(raw_accounts, list) or not raw_accounts:
            statuses[channel] = {
                "configured": False,
                "verified": False,
                "detail": "No configured channel account was reported by OpenClaw.",
            }
            warnings.append(f"{channel}: OpenClaw did not report a configured account after binding.")
            continue

        sample = raw_accounts[0] if isinstance(raw_accounts[0], dict) else {}
        probe = sample.get("probe", {}) if isinstance(sample.get("probe"), dict) else {}
        configured = bool(sample.get("configured", False))
        verified = bool(probe.get("ok", False))
        detail_bits: List[str] = []
        if isinstance(sample.get("connected"), bool):
            detail_bits.append("connected" if sample.get("connected") else "disconnected")
        if isinstance(sample.get("linked"), bool):
            detail_bits.append("linked" if sample.get("linked") else "not linked")
        if isinstance(sample.get("running"), bool):
            detail_bits.append("running" if sample.get("running") else "stopped")
        if isinstance(sample.get("lastError"), str) and sample.get("lastError"):
            detail_bits.append(f"error: {sample['lastError']}")
        if isinstance(probe.get("error"), str) and probe.get("error"):
            detail_bits.append(f"probe: {probe['error']}")

        statuses[channel] = {
            "configured": configured,
            "verified": verified,
            "detail": ", ".join(detail_bits) or ("probe ok" if verified else "probe unavailable"),
        }
        if not verified:
            warnings.append(f"{channel}: configured={configured}, verified={verified}. {statuses[channel]['detail']}")

    return {
        "ok": result.returncode == 0,
        "statuses": statuses,
        "warnings": warnings,
        "raw": payload,
    }
