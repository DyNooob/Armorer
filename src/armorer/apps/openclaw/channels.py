from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Any, Dict, List

from armorer.compose_runtime import build_compose_service_command, load_compose_services

_CHANNEL_BIND_TIMEOUT_SECONDS = 90
_CHANNEL_VERIFY_TIMEOUT_SECONDS = 60
_CHANNEL_PAIR_TIMEOUT_SECONDS = 60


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


def _normalize_pairing_requests(payload: Dict[str, Any]) -> List[Dict[str, Any]]:
    requests = payload.get("requests", []) if isinstance(payload, dict) else []
    results: List[Dict[str, Any]] = []
    for item in requests:
        if not isinstance(item, dict):
            continue
        code = str(item.get("code") or "").strip()
        request_id = str(item.get("id") or "").strip()
        if not code or not request_id:
            continue
        meta = item.get("meta", {}) if isinstance(item.get("meta"), dict) else {}
        results.append(
            {
                "id": request_id,
                "code": code,
                "created_at": str(item.get("createdAt") or "").strip(),
                "last_seen_at": str(item.get("lastSeenAt") or "").strip(),
                "username": str(meta.get("username") or "").strip(),
                "first_name": str(meta.get("firstName") or "").strip(),
                "account_id": str(meta.get("accountId") or "").strip(),
            }
        )
    return results


def discover_openclaw_pairing_requests(install_dir: Path, channel: str) -> List[Dict[str, Any]]:
    normalized_channel = str(channel or "").strip().lower()
    if normalized_channel != "telegram":
        return []
    compose_file = install_dir / "docker-compose.yml"
    if compose_file.exists():
        result = _run_openclaw_cli(
            install_dir,
            ["pairing", "list", normalized_channel, "--json"],
            timeout=_CHANNEL_PAIR_TIMEOUT_SECONDS,
            allow_exec_delegate=True,
        )
        if result.returncode == 0:
            payload = _extract_json(result.stdout)
            return _normalize_pairing_requests(payload)
    pairing_file = install_dir / ".openclaw" / "credentials" / "telegram-pairing.json"
    if not pairing_file.exists():
        return []
    try:
        payload = json.loads(pairing_file.read_text())
    except Exception:
        return []
    return _normalize_pairing_requests(payload)


def _run_openclaw_cli(
    install_dir: Path,
    args: List[str],
    *,
    timeout: int | None = None,
    allow_exec_delegate: bool = False,
) -> subprocess.CompletedProcess[str]:
    services = load_compose_services(install_dir)
    built = build_compose_service_command(
        install_dir,
        services,
        "openclaw-cli",
        args,
        use_service_ports=False,
        prefer_exec_delegate=allow_exec_delegate,
        allow_any_exec_delegate=allow_exec_delegate,
    )
    try:
        return subprocess.run(
            built["cmd"],
            cwd=install_dir,
            capture_output=True,
            text=True,
            check=False,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as exc:
        return subprocess.CompletedProcess(
            built["cmd"],
            124,
            stdout=str(exc.stdout or ""),
            stderr=f"Timed out after {timeout or 0}s while running: {' '.join(args)}",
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
            result = _run_openclaw_cli(
                install_dir,
                ["channels", "add", "--channel", "telegram", "--token", token],
                timeout=_CHANNEL_BIND_TIMEOUT_SECONDS,
            )
        elif channel == "discord":
            token = (secrets_map.get("DISCORD_BOT_TOKEN") or "").strip()
            if not token:
                warnings.append("Discord enabled but DISCORD_BOT_TOKEN is missing, so Armorer could not bind it.")
                continue
            result = _run_openclaw_cli(
                install_dir,
                ["channels", "add", "--channel", "discord", "--token", token],
                timeout=_CHANNEL_BIND_TIMEOUT_SECONDS,
            )
        elif channel == "slack":
            bot_token = (secrets_map.get("SLACK_BOT_TOKEN") or "").strip()
            app_token = (secrets_map.get("SLACK_APP_TOKEN") or "").strip()
            if not bot_token or not app_token:
                warnings.append("Slack enabled but SLACK_BOT_TOKEN or SLACK_APP_TOKEN is missing, so Armorer could not bind it.")
                continue
            result = _run_openclaw_cli(
                install_dir,
                ["channels", "add", "--channel", "slack", "--bot-token", bot_token, "--app-token", app_token],
                timeout=_CHANNEL_BIND_TIMEOUT_SECONDS,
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
    result = _run_openclaw_cli(
        install_dir,
        ["channels", "status", "--probe", "--json"],
        timeout=_CHANNEL_VERIFY_TIMEOUT_SECONDS,
    )
    payload = _extract_json(result.stdout)
    statuses: Dict[str, Dict[str, Any]] = {}
    warnings: List[str] = []

    if result.returncode == 124:
        for channel in enabled_channels:
            statuses[channel] = {
                "configured": False,
                "verified": False,
                "detail": f"verification timed out after {_CHANNEL_VERIFY_TIMEOUT_SECONDS}s",
            }
        warnings.append(
            f"Channel verification timed out after {_CHANNEL_VERIFY_TIMEOUT_SECONDS}s. Runtime remains configured, but Armorer could not confirm channel health yet."
        )
        return {
            "ok": False,
            "statuses": statuses,
            "warnings": warnings,
            "raw": payload,
        }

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


def approve_openclaw_pairings(install_dir: Path, pairing_codes: Dict[str, str]) -> Dict[str, Any]:
    statuses: Dict[str, Dict[str, Any]] = {}
    warnings: List[str] = []

    for channel, raw_code in (pairing_codes or {}).items():
        code = str(raw_code or "").strip()
        if not code:
            continue
        result = _run_openclaw_cli(
            install_dir,
            ["pairing", "approve", channel, code],
            timeout=_CHANNEL_PAIR_TIMEOUT_SECONDS,
            allow_exec_delegate=True,
        )
        if result.returncode == 0:
            detail = (result.stdout or "").strip().splitlines()
            statuses[channel] = {
                "approved": True,
                "detail": detail[-1] if detail else "approved",
            }
            continue

        err = (result.stderr or result.stdout or "").strip()
        statuses[channel] = {
            "approved": False,
            "detail": err.splitlines()[-1] if err else "unknown error",
        }
        warnings.append(f"Failed to approve {channel} pairing: {statuses[channel]['detail']}")

    return {
        "ok": not warnings,
        "statuses": statuses,
        "warnings": warnings,
    }
