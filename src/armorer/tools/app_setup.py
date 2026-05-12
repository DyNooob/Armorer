from __future__ import annotations

from dataclasses import asdict
import json
import os
import time
from pathlib import Path
from typing import Any, Dict, List, Optional


from armorer.agent_sdk import tool
from armorer.apps.openclaw import (
    OpenClawInstanceConfig,
    assess_openclaw_skill_feasibility,
    apply_openclaw_instance_config,
    approve_openclaw_pairings,
    bind_openclaw_channels,
    check_openclaw_skill,
    describe_openclaw_runtime,
    discover_openclaw_skills,
    ensure_openclaw_skill_runtime_dependencies,
    load_openclaw_instance_config,
    runtime_openclaw_bin_map,
    runtime_openclaw_bin_exists,
    verify_openclaw_channels,
)
from armorer.apps.openclaw.provider_auth import PROVIDER_AUTH_FLOWS, provider_auth_statuses
from armorer.apps.openclaw.config_adapter import OPENCLAW_PROVIDER_ENV_KEYS
from armorer.apps.openclaw.discovery import openclaw_discovered_catalog, openclaw_discovered_providers, normalize_openclaw_provider_id
from armorer.compose_runtime import (
    load_compose_services,
    recreate_compose_service,
    wait_for_compose_service_ready,
)
from armorer.apps.openclaw.credential_help import CREDENTIAL_HELP
from armorer.config import ConfigManager
from armorer.cli.model_catalog import CURATED_MODELS, DEFAULT_MODELS
from armorer.openclaw_config import (
    ensure_openclaw_runtime_bootstrap,
    resolve_openclaw_registered_install_path,
)
from armorer.registry import AppRegistry
from armorer.tailscale import (
    ensure_tailscale_serve,
    tailscale_host_is_local_machine,
    tailscale_serve_status_summary,
    tailscale_status_summary,
)
from dotenv import dotenv_values


_PROVIDER_CHOICES = [
    "openai",
    "openai-codex",
    "anthropic",
    "gemini",
    "google",
    "github-copilot",
    "openrouter",
    "ollama",
    "groq",
    "xai",
    "mistral",
    "together",
    "perplexity",
    "deepseek",
    "moonshot",
    "kimi",
    "kimi-coding",
    "qwen",
    "alibaba",
    "modelstudio",
    "zai",
    "cerebras",
    "huggingface",
    "nvidia",
    "chutes",
    "arcee",
    "fireworks",
    "venice",
    "qianfan",
    "volcengine",
    "byteplus",
    "minimax",
    "xiaomi",
    "synthetic",
    "litellm",
    "vercel-ai-gateway",
    "cloudflare-ai-gateway",
    "kilocode",
    "amazon-bedrock",
    "anthropic-vertex",
    "microsoft-foundry",
    "lmstudio",
    "sglang",
    "vllm",
    "opencode",
    "opencode-go",
    "stepfun",
]

_WEB_CHOICES = ["disabled", "brave", "perplexity", "gemini", "grok", "kimi"]
_CHANNEL_CHOICES = ["telegram", "discord", "slack"]
_OPENCLAW_SETUP_CACHE_TTL_SECONDS = 15.0
_OPENCLAW_SETUP_RUNTIME_START_TIMEOUT_SECONDS = 30
_OPENCLAW_SETUP_RUNTIME_WAIT_SECONDS = 8.0
_OPENCLAW_PROVIDER_CATALOG_CACHE: Dict[tuple[str, str], tuple[float, Dict[str, Any]]] = {}
_OPENCLAW_PROVIDER_AUTH_CACHE: Dict[tuple[str, str], tuple[float, Dict[str, Dict[str, Any]]]] = {}
_TELEGRAM_CHANNEL_MODE_PROXY_WEBHOOK = "proxy-webhook"

_PROVIDER_ENV_KEYS = dict(OPENCLAW_PROVIDER_ENV_KEYS)

_CHANNEL_ENV_KEYS = {
    "telegram": ["TELEGRAM_BOT_TOKEN"],
    "discord": ["DISCORD_BOT_TOKEN"],
    "slack": ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"],
}

_WEB_ENV_KEYS = {
    "brave": "BRAVE_API_KEY",
    "perplexity": "PERPLEXITY_API_KEY",
    "gemini": "GEMINI_API_KEY",
    "grok": "XAI_API_KEY",
    "kimi": "MOONSHOT_API_KEY",
}

_PROVIDER_SETUP_HINTS = {
    "openai-codex": {
        "title": "OpenAI Codex OAuth",
        "summary": "Codex uses OpenClaw CLI login, not an API key. Verify the login once, then OpenClaw can reuse its saved Codex auth profile.",
        "where": "",
        "input_required": False,
        "interactive_required": True,
        "setup_kind": "cli_oauth",
        "action_label": "Verify Codex login",
        "login_command": "",
        "check_command": "",
    },
    "amazon-bedrock": {
        "title": "Amazon Bedrock credentials",
        "summary": "Amazon Bedrock uses AWS credentials and region configuration, not a single API key field.",
        "where": "Configure the OpenClaw runtime with AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION, or another supported AWS credential chain before choosing amazon-bedrock models.",
        "input_required": False,
    },
    "qwen": {
        "title": "Qwen provider setup",
        "summary": "OpenClaw documents Qwen portal auth separately from the normal API-key providers. For production, OpenClaw recommends the Model Studio provider instead of the legacy Qwen portal flow.",
        "where": "Prefer the `modelstudio` provider with MODELSTUDIO_API_KEY. If you intentionally use legacy Qwen portal auth, complete that login inside OpenClaw first.",
        "input_required": False,
    },
    "google-gemini-cli": {
        "title": "Google Gemini CLI auth",
        "summary": "This provider uses the Google Gemini CLI auth flow rather than a plain API key entry in Armorer.",
        "where": "Complete the Google Gemini CLI login flow inside the OpenClaw runtime before selecting this provider.",
        "input_required": False,
    },
    "google-vertex": {
        "title": "Google Vertex auth",
        "summary": "This provider expects Google Cloud / Vertex credentials rather than a single Gemini API key field.",
        "where": "Configure ADC or service-account credentials for the OpenClaw runtime, then use the Google Vertex provider.",
        "input_required": False,
    },
    "anthropic-vertex": {
        "title": "Anthropic on Vertex auth",
        "summary": "This provider expects Google Cloud / Vertex credentials rather than a single Anthropic API key field.",
        "where": "Configure ADC or service-account credentials for the OpenClaw runtime, then use the Anthropic Vertex provider.",
        "input_required": False,
    },
    "github-copilot": {
        "title": "GitHub Copilot auth",
        "summary": "GitHub Copilot uses its own sign-in flow instead of a plain API key field in Armorer.",
        "where": "Complete the GitHub Copilot login flow inside OpenClaw before selecting this provider.",
        "input_required": False,
    },
}


def _armorer_run_instruction(agent: str, args: list[str]) -> str:
    alias = str(agent or "openclaw").strip() or "openclaw"
    return f"armorer run {alias} -- {' '.join(args)}"


def _provider_setup_hints_for_agent(agent: str) -> Dict[str, Dict[str, Any]]:
    hints = {key: dict(value) for key, value in _PROVIDER_SETUP_HINTS.items()}
    codex_hint = hints.get("openai-codex")
    if codex_hint is not None:
        login_command = _armorer_run_instruction(agent, ["models", "auth", "login", "--provider", "openai-codex"])
        check_command = _armorer_run_instruction(agent, ["models", "status", "--json"])
        codex_hint["where"] = (
            f"Run `{login_command}` on the machine where OpenClaw is installed. "
            f"After Codex sign-in finishes, come back here and Armorer will verify it with `{check_command}`."
        )
        codex_hint["login_command"] = login_command
        codex_hint["check_command"] = check_command
    return hints


def _provider_options_for_current(provider_catalog: Dict[str, Any], current_provider: str) -> List[str]:
    providers = [
        str(provider).strip()
        for provider in (provider_catalog.get("providers") or _PROVIDER_CHOICES)
        if str(provider).strip()
    ]
    for provider in [current_provider, *PROVIDER_AUTH_FLOWS.keys(), *_PROVIDER_SETUP_HINTS.keys()]:
        normalized = str(provider or "").strip()
        if normalized and normalized not in providers:
            providers.append(normalized)
    return providers


def _supported_setup_providers(provider_catalog: Dict[str, Any], current_provider: str = "") -> set[str]:
    providers = set(_provider_options_for_current(provider_catalog, current_provider))
    providers.update(_PROVIDER_ENV_KEYS.keys())
    providers.update(PROVIDER_AUTH_FLOWS.keys())
    providers.update(_PROVIDER_SETUP_HINTS.keys())
    return providers



def _normalize_openclaw_access_mode(value: Any) -> str:
    mode = str(value or "").strip().lower()
    if mode == "remote_tailscale":
        return "remote_tailscale"
    return "local"


def _openclaw_tailscale_state(current: OpenClawInstanceConfig) -> Dict[str, Any]:
    local_status = tailscale_status_summary()
    remote_target = str(current.remote_host or "").strip() if current.access_mode == "remote_tailscale" else ""
    if tailscale_host_is_local_machine(remote_target, str(local_status.get("magicdns_name") or "").strip()):
        remote_target = ""
    remote_status = tailscale_status_summary(remote_target) if remote_target else local_status
    local_serve_status = tailscale_serve_status_summary()
    remote_serve_status = tailscale_serve_status_summary(remote_target) if remote_target else local_serve_status
    magicdns_name = str(current.remote_magicdns_name or remote_status.get("magicdns_name") or "").strip()
    configured = bool(
        current.access_mode == "remote_tailscale"
        and remote_status.get("available")
        and remote_status.get("logged_in")
        and magicdns_name
        and remote_serve_status.get("enabled")
    )
    last_check_error = str(remote_status.get("last_check_error") or remote_serve_status.get("last_check_error") or "").strip()
    if current.access_mode == "remote_tailscale" and not magicdns_name and not last_check_error:
        last_check_error = "Tailscale is signed in, but no MagicDNS name is available on the selected host."
    return {
        "configured": configured,
        "local_available": bool(local_status.get("available")),
        "local_logged_in": bool(local_status.get("logged_in")),
        "remote_available": bool(remote_status.get("available")),
        "remote_logged_in": bool(remote_status.get("logged_in")),
        "remote_magicdns_name": magicdns_name,
        "tailnet_name": str(remote_status.get("tailnet_name") or local_status.get("tailnet_name") or "").strip(),
        "reachable": bool(remote_status.get("reachable") and magicdns_name and remote_serve_status.get("enabled")),
        "serve_enabled": bool(remote_serve_status.get("enabled")),
        "serve_configured": bool(remote_serve_status.get("configured")),
        "serve_enable_url": str(remote_serve_status.get("enable_url") or "").strip(),
        "last_check_error": last_check_error,
    }


def _is_channel_secret(key_name: str) -> bool:
    return any(key_name in values for values in _CHANNEL_ENV_KEYS.values())


def _channel_secret_value(cfg: ConfigManager, agent: str, key_name: str) -> Optional[str]:
    return cfg.get_scoped_secret(agent, key_name, fallback_to_global=False)


def _secret_value(cfg: ConfigManager, agent: str, key_name: str) -> Optional[str]:
    scoped_value = cfg.get_scoped_secret(agent, key_name, fallback_to_global=False)
    if isinstance(scoped_value, str) and scoped_value.strip():
        return scoped_value
    if _is_channel_secret(key_name):
        return _channel_secret_value(cfg, agent, key_name)
    return cfg.find_vault_key(key_name) or cfg.get_key(key_name)


def _resolve_app(agent: str):
    registry = AppRegistry()
    app = registry.get_app(agent)
    if not app:
        return None, None, {
            "ok": False,
            "message": f"OpenClaw instance '{agent}' is not installed. Install it first.",
        }
    if (app.agent_id or app.name) != "openclaw":
        return None, None, {
            "ok": False,
            "message": f"'{agent}' is not an OpenClaw instance.",
        }
    install_dir = resolve_openclaw_registered_install_path(app.install_path)
    if not install_dir.exists():
        return None, None, {
            "ok": False,
            "message": f"Install path no longer exists: {install_dir}",
        }
    return registry, app, install_dir


def _default_model(provider: str) -> str:
    provider_n = str(provider or "").strip().lower()
    return DEFAULT_MODELS.get(provider_n) or (CURATED_MODELS.get(provider_n, []) or ["gpt-4o"])[0]


def _fallback_provider_models(provider: str) -> List[str]:
    provider_n = str(provider or "").strip().lower()
    default = _default_model(provider_n)
    models = list(CURATED_MODELS.get(provider_n, []))
    if default and default not in models:
        models.insert(0, default)
    return models or [default]


def _build_openclaw_runtime_env(install_dir: Path) -> Dict[str, str]:
    run_env = os.environ.copy()
    getuid = getattr(os, "getuid", None)
    getgid = getattr(os, "getgid", None)
    if callable(getuid):
        run_env.setdefault("UID", str(getuid()))
    if callable(getgid):
        run_env.setdefault("GID", str(getgid()))
    env_vars = dotenv_values(install_dir / ".env")
    for key in ("OPENCLAW_CONFIG_DIR", "OPENCLAW_WORKSPACE_DIR"):
        raw = str(env_vars.get(key) or "").strip()
        if not raw:
            continue
        abs_p = Path(raw).expanduser()
        if not abs_p.is_absolute():
            abs_p = (install_dir / abs_p).resolve()
        run_env[key] = str(abs_p)
    for key, val in env_vars.items():
        if key in {"OPENCLAW_CONFIG_DIR", "OPENCLAW_WORKSPACE_DIR"}:
            continue
        sval = str(val or "").strip()
        if not sval:
            continue
        if sval.startswith("/") or sval.startswith("./") or sval.startswith("../"):
            run_env[key] = str((install_dir / sval).resolve())
    return run_env


def _static_provider_auth_statuses(
    install_dir: Path,
    *,
    provider: str = "",
) -> Dict[str, Dict[str, Any]]:
    config_path = Path(install_dir) / ".openclaw" / "openclaw.json"
    try:
        data = json.loads(config_path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    auth = data.get("auth") if isinstance(data, dict) else {}
    profiles = auth.get("profiles") if isinstance(auth, dict) else {}
    if not isinstance(profiles, dict):
        return {}

    statuses: Dict[str, Dict[str, Any]] = {}
    provider_filter = str(provider or "").strip().lower()
    for profile_id, profile in profiles.items():
        if not isinstance(profile, dict):
            continue
        profile_provider = str(profile.get("provider") or "").strip().lower()
        if not profile_provider and ":" in str(profile_id):
            profile_provider = str(profile_id).split(":", 1)[0].strip().lower()
        if not profile_provider:
            continue
        if provider_filter and profile_provider != provider_filter:
            continue
        statuses[profile_provider] = {
            "provider": profile_provider,
            "required": True,
            "ready": True,
            "status": "configured",
            "message": "OpenClaw has a saved provider auth profile.",
            "interactive_required": False,
            "login_command": "",
            "check_command": "",
            "profiles": [str(profile_id)],
            "missing_in_use": False,
            "checked": False,
        }
    return statuses


def _provider_runtime_auth_statuses(
    agent: str,
    install_dir: Path,
    *,
    provider: str = "",
) -> Dict[str, Dict[str, Any]]:
    provider = str(provider or "").strip().lower()
    if provider and provider not in PROVIDER_AUTH_FLOWS:
        return {}
    static_statuses = _static_provider_auth_statuses(install_dir, provider=provider)
    if static_statuses:
        return static_statuses
    cache_key = (str(install_dir.resolve()), str(agent or "").strip() or "openclaw")
    now = time.monotonic()
    cached = _OPENCLAW_PROVIDER_AUTH_CACHE.get(cache_key)
    if cached and cached[0] > now:
        statuses = dict(cached[1])
        return {provider: statuses[provider]} if provider and provider in statuses else statuses
    statuses = provider_auth_statuses(install_dir, agent)
    _OPENCLAW_PROVIDER_AUTH_CACHE[cache_key] = (now + _OPENCLAW_SETUP_CACHE_TTL_SECONDS, dict(statuses))
    return {provider: statuses[provider]} if provider and provider in statuses else statuses


def _openclaw_gateway_warming_warning(ready_result: Dict[str, Any]) -> str:
    status = str(ready_result.get("status") or "").strip()
    health = str(ready_result.get("health") or "").strip()
    restart_count = ready_result.get("restart_count")
    detail_parts: List[str] = []
    if status:
        detail_parts.append(f"status={status}")
    if health and health != "none":
        detail_parts.append(f"health={health}")
    if restart_count is not None:
        detail_parts.append(f"restarts={restart_count}")
    suffix = f" ({', '.join(detail_parts)})" if detail_parts else ""
    return (
        "OpenClaw settings were saved and the gateway is running, but Docker has not "
        f"reported it healthy yet{suffix}. Armorer will continue to show runtime health "
        "as it finishes warming."
    )


def _openclaw_gateway_can_continue_warming(ready_result: Dict[str, Any]) -> bool:
    if str(ready_result.get("status") or "").strip() != "running":
        return False
    if ready_result.get("restart_count") not in (None, 0, "0"):
        return False
    return True


def _normalize_openclaw_discovery_error(message: str) -> str:
    normalized = str(message or "").strip()
    if not normalized:
        return ""
    lowered = normalized.lower()
    if "gateway offline" in lowered or "no configuration file provided" in lowered:
        return "gateway offline"
    return normalized


def _openclaw_provider_catalog(agent: str, install_dir: Path, *, live: bool = False) -> Dict[str, Any]:
    cache_key = (str(install_dir.resolve()), str(agent or "").strip() or "openclaw", "live" if live else "fallback")
    now = time.monotonic()
    cached = _OPENCLAW_PROVIDER_CATALOG_CACHE.get(cache_key)
    if cached and cached[0] > now:
        return dict(cached[1])
    fallback_providers = list(_PROVIDER_CHOICES)
    fallback_models = {provider: _fallback_provider_models(provider) for provider in fallback_providers}
    if not live:
        payload = {
            "providers": fallback_providers,
            "provider_default_models": {provider: _default_model(provider) for provider in fallback_providers},
            "provider_models": fallback_models,
            "discovery_error": "",
        }
        _OPENCLAW_PROVIDER_CATALOG_CACHE[cache_key] = (now + _OPENCLAW_SETUP_CACHE_TTL_SECONDS, dict(payload))
        return payload
    models, discovery_error = openclaw_discovered_catalog(
        agent,
        resolve_install_dir=lambda candidate: install_dir if candidate == agent else None,
        build_runtime_env=_build_openclaw_runtime_env,
    )
    if not models:
        payload = {
            "providers": fallback_providers,
            "provider_default_models": {provider: _default_model(provider) for provider in fallback_providers},
            "provider_models": fallback_models,
            "discovery_error": _normalize_openclaw_discovery_error(discovery_error),
        }
        _OPENCLAW_PROVIDER_CATALOG_CACHE[cache_key] = (now + _OPENCLAW_SETUP_CACHE_TTL_SECONDS, dict(payload))
        return payload

    discovered_providers: List[str] = []
    seen_providers: set[str] = set()
    provider_models: Dict[str, List[str]] = {}
    for provider in openclaw_discovered_providers(models):
        normalized_provider = normalize_openclaw_provider_id(provider)
        if normalized_provider in seen_providers:
            continue
        seen_providers.add(normalized_provider)
        discovered_providers.append(normalized_provider)
    for entry in models:
        key = str(entry.get("key") or "").strip()
        if "/" not in key:
            continue
        raw_provider, raw_model = key.split("/", 1)
        provider = normalize_openclaw_provider_id(raw_provider)
        model = str(raw_model or "").strip()
        if not provider or not model:
            continue
        bucket = provider_models.setdefault(provider, [])
        if model not in bucket:
            bucket.append(model)
    providers = discovered_providers or fallback_providers
    default_models = {
        provider: (provider_models.get(provider, []) or [_default_model(provider)])[0]
        for provider in providers
    }
    for provider in providers:
        provider_models.setdefault(provider, [_default_model(provider)])
    payload = {
        "providers": providers,
        "provider_default_models": default_models,
        "provider_models": provider_models,
        "discovery_error": _normalize_openclaw_discovery_error(discovery_error),
    }
    _OPENCLAW_PROVIDER_CATALOG_CACHE[cache_key] = (now + _OPENCLAW_SETUP_CACHE_TTL_SECONDS, dict(payload))
    return payload


def _openclaw_runtime_status(agent: str) -> Dict[str, Any]:
    try:
        from armorer.tools.orchestrator import get_agent_status

        payload = get_agent_status(agent)
        status = payload.get("status") if isinstance(payload, dict) else {}
        return status if isinstance(status, dict) else {}
    except Exception:
        return {}


def _openclaw_runtime_is_running(status: Dict[str, Any]) -> bool:
    state = str(status.get("state") or "").strip().lower()
    return state in {"running", "partial"}


def _ensure_openclaw_runtime_for_catalog(agent: str, install_dir: Path) -> Dict[str, Any]:
    status = _openclaw_runtime_status(agent)
    if _openclaw_runtime_is_running(status):
        return {"attempted": False, "running": True, "status": status}

    try:
        from armorer.tools.orchestrator import run_agent

        result = run_agent(
            agent,
            mode="background",
            timeout=_OPENCLAW_SETUP_RUNTIME_START_TIMEOUT_SECONDS,
        )
    except Exception as exc:
        return {
            "attempted": True,
            "running": False,
            "ok": False,
            "status": status,
            "message": f"Armorer could not start OpenClaw for model discovery: {exc}",
        }

    _OPENCLAW_PROVIDER_CATALOG_CACHE.pop((str(install_dir.resolve()), str(agent or "").strip() or "openclaw"), None)
    deadline = time.monotonic() + _OPENCLAW_SETUP_RUNTIME_WAIT_SECONDS
    next_status = _openclaw_runtime_status(agent)
    while not _openclaw_runtime_is_running(next_status) and time.monotonic() < deadline:
        time.sleep(0.5)
        next_status = _openclaw_runtime_status(agent)

    return {
        "attempted": True,
        "running": _openclaw_runtime_is_running(next_status),
        "ok": bool(result.get("ok")) if isinstance(result, dict) else False,
        "status": next_status or status,
        "message": (str(result.get("stderr") or result.get("stdout") or "").strip()[-700:] if isinstance(result, dict) else ""),
    }


def _normalize_csv_list(raw: Any) -> List[str]:
    if raw is None:
        return []
    if isinstance(raw, list):
        return [str(v).strip() for v in raw if str(v).strip()]
    if isinstance(raw, str):
        value = raw.strip()
        if not value or value.lower() in {"none", "skip", "no"}:
            return []
        return [part.strip() for part in value.split(",") if part.strip()]
    return []


def _redact_setup_payload(value: Any) -> Any:
    """Return tool output that is safe for chat transcripts."""
    if isinstance(value, dict):
        redacted: Dict[str, Any] = {}
        for key, item in value.items():
            key_text = str(key or "")
            lowered = key_text.lower()
            if any(marker in lowered for marker in ("secret", "token", "apikey", "api_key", "password", "credential")):
                redacted[key] = "[redacted]" if item else item
            elif key_text in {
                "OPENAI_API_KEY",
                "ANTHROPIC_API_KEY",
                "GEMINI_API_KEY",
                "GOOGLE_API_KEY",
                "GH_TOKEN",
                "GITHUB_TOKEN",
                "TELEGRAM_BOT_TOKEN",
                "DISCORD_BOT_TOKEN",
                "SLACK_BOT_TOKEN",
                "SLACK_APP_TOKEN",
            }:
                redacted[key] = "[redacted]" if item else item
            else:
                redacted[key] = _redact_setup_payload(item)
        return redacted
    if isinstance(value, list):
        return [_redact_setup_payload(item) for item in value]
    return value


def _credential_hint(key_name: str) -> Dict[str, str]:
    return dict(CREDENTIAL_HELP.get(key_name) or {})


def _list_skill_metadata(
    install_dir: Path,
    cfg: ConfigManager,
    agent: str,
    staged_secrets: Optional[Dict[str, str]] = None,
) -> List[Dict[str, Any]]:
    staged = staged_secrets or {}
    runtime = describe_openclaw_runtime(install_dir)
    discovered_skills = discover_openclaw_skills(install_dir)
    required_bins: List[str] = []
    for skill in discovered_skills:
        required_bins.extend(skill.required_bins or [])
        required_bins.extend(skill.any_bins or [])
    bin_cache = runtime_openclaw_bin_map(install_dir, required_bins)

    def env_lookup(name: str) -> Optional[str]:
        return staged.get(name) or _secret_value(cfg, agent, name)

    def bin_lookup(name: str) -> bool:
        if name not in bin_cache:
            bin_cache[name] = runtime_openclaw_bin_exists(install_dir, name)
        return bin_cache[name]

    skills: List[Dict[str, Any]] = []
    for skill in discovered_skills:
        feasibility = assess_openclaw_skill_feasibility(
            skill,
            runtime,
            env_lookup=env_lookup,
            bin_lookup=bin_lookup,
        )
        skills.append(
            {
                "key": skill.key,
                "name": skill.name,
                "description": skill.description,
                "primary_env": skill.primary_env,
                "required_env": list(skill.required_env),
                "present_env": [
                    env_name
                    for env_name in dict.fromkeys([skill.primary_env, *skill.required_env])
                    if env_name and env_lookup(env_name)
                ],
                "required_bins": list(skill.required_bins),
                "ready": feasibility.ready,
                "selectable": feasibility.selectable,
                "status": feasibility.status,
                "reason": feasibility.reason,
                "missing_env": list(feasibility.missing_env),
                "missing_bins": list(feasibility.missing_bins),
                "install_help": list(feasibility.install_help),
                "supported_installers": list(feasibility.supported_installers),
                "auto_install_supported": bool(feasibility.auto_install_supported),
                "runtime_support": dict(feasibility.runtime_support),
                "runtime": dict(feasibility.runtime),
            }
        )
    return skills


def _merge_config(current: OpenClawInstanceConfig, config_patch: Dict[str, Any]) -> OpenClawInstanceConfig:
    merged = asdict(current)
    for key, value in (config_patch or {}).items():
        if key not in merged:
            continue
        if key in {"enabled_channels", "enabled_skills", "trusted_proxies"}:
            merged[key] = _normalize_csv_list(value)
        elif key == "skill_settings" and isinstance(value, dict):
            merged[key] = value
        elif value is not None:
            merged[key] = value

    merged["access_mode"] = _normalize_openclaw_access_mode(merged.get("access_mode"))
    if merged["access_mode"] != "remote_tailscale":
        merged["remote_host"] = ""
        merged["remote_magicdns_name"] = ""

    provider = str(merged.get("primary_provider") or current.primary_provider)
    if not merged.get("default_model"):
        merged["default_model"] = _default_model(provider)
    return OpenClawInstanceConfig(**merged)


def _prepare_skill_settings(
    agent: str,
    install_dir: Path,
    cfg: ConfigManager,
    selected_skills: List[str],
    staged_secrets: Dict[str, str],
) -> tuple[List[str], Dict[str, Dict[str, Any]], List[str], Dict[str, Dict[str, Any]]]:
    catalog = {skill.key: skill for skill in discover_openclaw_skills(install_dir)}
    ready_skills: List[str] = []
    skill_settings: Dict[str, Dict[str, Any]] = {}
    warnings: List[str] = []
    skill_outcomes: Dict[str, Dict[str, Any]] = {}
    selected_skill_objs = [catalog[name] for name in selected_skills if name in catalog]

    def env_lookup(name: str) -> Optional[str]:
        return staged_secrets.get(name) or _secret_value(cfg, agent, name)

    runtime_result = ensure_openclaw_skill_runtime_dependencies(install_dir, selected_skill_objs, env_lookup=env_lookup)
    warnings.extend(runtime_result.get("warnings", []))
    runtime_skills = runtime_result.get("skills") or {}

    for skill_name in selected_skills:
        skill = catalog.get(skill_name)
        if not skill:
            warnings.append(f"Unknown skill '{skill_name}' was skipped.")
            continue
        runtime_state = runtime_skills.get(skill_name) or {}
        skill_outcomes[skill_name] = {
            "key": skill_name,
            "ready": bool(runtime_state.get("ready")),
            "selectable": bool(runtime_state.get("selectable")),
            "status": str(runtime_state.get("status") or ""),
            "reason": str(runtime_state.get("reason") or ""),
            "missing_env": list(runtime_state.get("missing_env") or []),
            "missing_bins": list(runtime_state.get("missing_bins") or []),
            "install_help": list(runtime_state.get("install_help") or []),
            "supported_installers": list(runtime_state.get("supported_installers") or []),
            "auto_install_supported": bool(runtime_state.get("auto_install_supported")),
            "runtime_support": dict(runtime_state.get("runtime_support") or {}),
            "runtime": dict(runtime_state.get("runtime") or {}),
            "unsupported_installers": list(runtime_state.get("unsupported_installers") or []),
            "runtime_verify_failed": bool(runtime_state.get("runtime_verify_failed")),
            "install_attempted": bool(runtime_state.get("install_attempted")),
            "installed": bool(runtime_state.get("installed")),
            "selected_installer": str(runtime_state.get("selected_installer") or "").strip(),
        }
        if not runtime_state.get("ready"):
            continue
        ready_skills.append(skill_name)
        entry: Dict[str, Any] = {"enabled": True}
        if skill.primary_env and env_lookup(skill.primary_env):
            entry["apiKey"] = env_lookup(skill.primary_env)
        extra_env = {
            env_key: env_lookup(env_key)
            for env_key in skill.required_env
            if env_lookup(env_key)
        }
        if extra_env:
            entry["env"] = extra_env
        skill_settings[skill_name] = entry
    return ready_skills, skill_settings, warnings, skill_outcomes


def _format_skill_decision_reason(outcome: Dict[str, Any]) -> str:
    explicit_reason = str(outcome.get("reason") or "").strip()
    if explicit_reason:
        return explicit_reason
    parts: List[str] = []
    missing_bins = [str(v).strip() for v in outcome.get("missing_bins") or [] if str(v).strip()]
    unsupported = [str(v).strip() for v in outcome.get("unsupported_installers") or [] if str(v).strip()]
    if outcome.get("runtime_verify_failed") and missing_bins:
        parts.append("runtime verification failed for " + ", ".join(missing_bins))
    elif missing_bins:
        parts.append("runtime binaries still missing: " + ", ".join(missing_bins))
    if unsupported:
        parts.append("no supported runtime installer (" + ", ".join(unsupported) + ")")
    installer = str(outcome.get("selected_installer") or "").strip()
    if installer and outcome.get("install_attempted") and not outcome.get("installed"):
        parts.append(f"installer attempted: {installer}")
    return "; ".join(parts) or "runtime setup is incomplete"


def _build_pending_skill_decision(
    selected_skills: List[str],
    ready_skills: List[str],
    skill_outcomes: Dict[str, Dict[str, Any]],
) -> Optional[Dict[str, Any]]:
    failed: List[Dict[str, Any]] = []
    ready_set = set(ready_skills)
    for skill_name in selected_skills:
        if skill_name in ready_set:
            continue
        outcome = dict(skill_outcomes.get(skill_name) or {})
        if not outcome or outcome.get("missing_env") or not outcome.get("selectable", True):
            continue
        if not outcome.get("missing_bins") and not outcome.get("runtime_verify_failed") and not outcome.get("unsupported_installers"):
            continue
        failed.append(
            {
                "key": skill_name,
                "reason": _format_skill_decision_reason(outcome),
                "missing_bins": list(outcome.get("missing_bins") or []),
                "unsupported_installers": list(outcome.get("unsupported_installers") or []),
                "runtime_verify_failed": bool(outcome.get("runtime_verify_failed")),
                "install_attempted": bool(outcome.get("install_attempted")),
                "selected_installer": str(outcome.get("selected_installer") or "").strip(),
            }
        )
    if not failed:
        return None
    failed_keys = ", ".join(item["key"] for item in failed)
    return {
        "message": (
            "Some selected skills could not be prepared in the OpenClaw runtime. "
            f"Continue without them? Failed skills: {failed_keys}."
        ),
        "failed_skills": failed,
        "continue_with_skills": list(ready_skills),
        "options": [
            "continue_without_failed",
            "stop_and_revise",
            "retry_after_runtime_changes",
        ],
    }


def _collect_effective_secrets(
    agent: str,
    install_dir: Path,
    cfg: ConfigManager,
    proposed: OpenClawInstanceConfig,
    staged_secrets: Dict[str, str],
) -> Dict[str, str]:
    effective = dict(staged_secrets)

    def remember(key_name: Optional[str]) -> None:
        if not key_name:
            return
        current = str(effective.get(key_name) or "").strip()
        if current:
            return
        value = staged_secrets.get(key_name) or _secret_value(cfg, agent, key_name)
        if value:
            effective[key_name] = value

    remember(_PROVIDER_ENV_KEYS.get(proposed.primary_provider))
    if proposed.primary_provider == "ollama":
        remember("OLLAMA_BASE_URL")

    for channel in proposed.enabled_channels:
        for key_name in _CHANNEL_ENV_KEYS.get(channel, []):
            remember(key_name)

    remember(_WEB_ENV_KEYS.get(proposed.web_search_provider))

    skill_catalog = {skill.key: skill for skill in discover_openclaw_skills(install_dir)}
    for skill_name in proposed.enabled_skills:
        skill = skill_catalog.get(skill_name)
        if not skill:
            continue
        for key_name in dict.fromkeys([skill.primary_env, *skill.required_env]):
            remember(key_name)

    return effective


@tool(category="setup_state", verification_level="live_state", safe_for_retrieval=True)
def get_openclaw_setup_context(agent: str, ensure_runtime: bool = False) -> Dict[str, Any]:
    """Return current OpenClaw config state, available options, credential hints, and skill readiness."""
    _, app_meta, resolved = _resolve_app(agent)
    if not app_meta:
        return resolved
    install_dir = resolved
    cfg = ConfigManager(env_path=str(install_dir / ".env"))
    current = load_openclaw_instance_config(
        install_dir,
        app_meta.app_config_state if isinstance(app_meta.app_config_state, dict) else {},
    )
    tailscale = _openclaw_tailscale_state(current)
    runtime_start = (
        _ensure_openclaw_runtime_for_catalog(agent, install_dir)
        if ensure_runtime
        else {"attempted": False, "running": _openclaw_runtime_is_running(_openclaw_runtime_status(agent))}
    )
    provider_catalog = _openclaw_provider_catalog(agent, install_dir)
    provider_options = _provider_options_for_current(provider_catalog, current.primary_provider)
    provider_auth_statuses = _provider_runtime_auth_statuses(
        agent,
        install_dir,
        provider=current.primary_provider,
    )
    runtime = describe_openclaw_runtime(install_dir)

    required_credentials: Dict[str, Dict[str, Any]] = {}
    for provider, env_key in _PROVIDER_ENV_KEYS.items():
        required_credentials[env_key] = {
            "kind": "provider",
            "provider": provider,
            "present": bool(_secret_value(cfg, agent, env_key)),
            "help": _credential_hint(env_key),
        }
    for keys in _CHANNEL_ENV_KEYS.values():
        for env_key in keys:
            required_credentials[env_key] = {
                "kind": "channel",
                "present": bool(_secret_value(cfg, agent, env_key)),
                "help": _credential_hint(env_key),
            }
    for provider, env_key in _WEB_ENV_KEYS.items():
        required_credentials[env_key] = {
            "kind": "web",
            "provider": provider,
            "present": bool(_secret_value(cfg, agent, env_key)),
            "help": _credential_hint(env_key),
        }
    for skill in discover_openclaw_skills(install_dir):
        for env_key in dict.fromkeys([skill.primary_env, *skill.required_env]):
            if not env_key:
                continue
            required_credentials[env_key] = {
                "kind": "skill",
                "skill": skill.key,
                "present": bool(_secret_value(cfg, agent, env_key)),
                "help": _credential_hint(env_key),
            }

    provider_env = _PROVIDER_ENV_KEYS.get(current.primary_provider, "")
    current_provider_key_present = bool(provider_env and _secret_value(cfg, agent, provider_env))
    channel_state = {
        channel: {
            "enabled": channel in current.enabled_channels,
            "required_keys": list(_CHANNEL_ENV_KEYS.get(channel, [])),
            "present_keys": [
                key_name
                for key_name in _CHANNEL_ENV_KEYS.get(channel, [])
                if _secret_value(cfg, agent, key_name)
            ],
            "missing_keys": [
                key_name
                for key_name in _CHANNEL_ENV_KEYS.get(channel, [])
                if not _secret_value(cfg, agent, key_name)
            ],
        }
        for channel in _CHANNEL_CHOICES
    }
    web_env = _WEB_ENV_KEYS.get(current.web_search_provider, "")
    web_key_present = bool(web_env and _secret_value(cfg, agent, web_env))
    next_questions: List[str] = []
    if current.primary_provider:
        next_questions.append(
            f"Confirm whether to keep provider '{current.primary_provider}' or switch to one of: {', '.join(provider_options)}."
        )
    else:
        next_questions.append(f"Ask which provider to use: {', '.join(provider_options)}.")
    if current.default_model:
        next_questions.append(
            f"Confirm whether to keep model '{current.default_model}' or replace it with an exact model id."
        )
    else:
        next_questions.append("Ask for the exact model id after the provider is chosen.")
    if provider_env:
        if current_provider_key_present:
            next_questions.append(f"Tell the user {provider_env} is already set and ask whether to keep it.")
        else:
            next_questions.append(f"Ask for {provider_env} and explain where to get it.")
    if current.enabled_channels:
        for channel in current.enabled_channels:
            missing = channel_state.get(channel, {}).get("missing_keys", [])
            if missing:
                next_questions.append(
                    f"Tell the user channel '{channel}' is enabled but missing credentials: {', '.join(missing)}."
                )
            else:
                next_questions.append(
                    f"Tell the user channel '{channel}' is already configured and its required credentials are present."
                )
    if current.web_search_provider and current.web_search_provider != "disabled":
        if web_key_present:
            next_questions.append(
                f"Tell the user web search provider '{current.web_search_provider}' is already configured and its credential is present."
            )
        elif web_env:
            next_questions.append(
                f"Tell the user web search provider '{current.web_search_provider}' is selected but {web_env} is missing."
            )

    return {
        "ok": True,
        "agent": agent,
        "current_config": asdict(current),
        "state_summary": {
            "provider": current.primary_provider,
            "model": current.default_model,
            "access_mode": current.access_mode,
            "remote_host": current.remote_host,
            "remote_magicdns_name": tailscale.get("remote_magicdns_name") or current.remote_magicdns_name,
            "provider_credential_key": provider_env,
            "provider_credential_present": current_provider_key_present,
            "provider_recommended_default_model": _default_model(current.primary_provider),
            "enabled_channels": list(current.enabled_channels),
            "channel_state": channel_state,
            "web_search_provider": current.web_search_provider,
            "web_search_credential_key": web_env,
            "web_search_credential_present": web_key_present,
            "enabled_skills": list(current.enabled_skills),
            "tailscale": tailscale,
        },
        "options": {
            "providers": provider_options,
            "provider_credential_keys": {
                provider: env_key
                for provider, env_key in _PROVIDER_ENV_KEYS.items()
                if env_key
            },
            "provider_setup_hints": _provider_setup_hints_for_agent(agent),
            "provider_auth_statuses": provider_auth_statuses,
            "provider_default_models": dict(
                provider_catalog.get("provider_default_models")
                or {provider: _default_model(provider) for provider in _PROVIDER_CHOICES}
            ),
            "provider_models": dict(
                provider_catalog.get("provider_models")
                or {provider: [_default_model(provider)] for provider in _PROVIDER_CHOICES}
            ),
            "provider_discovery_error": str(provider_catalog.get("discovery_error") or ""),
            "runtime_start": runtime_start,
            "skill_runtime": {
                "execution_mode": runtime.execution_mode,
                "os_family": runtime.os_family,
                "architecture": runtime.architecture,
                "package_managers": list(runtime.package_managers),
                "supports_host_integration": bool(runtime.supports_host_integration),
            },
            "web_search_providers": list(_WEB_CHOICES),
            "channels": list(_CHANNEL_CHOICES),
            "access_modes": ["local", "remote_tailscale"],
            "skills": _list_skill_metadata(install_dir, cfg, agent),
        },
        "tailscale": tailscale,
        "credentials": required_credentials,
        "setup_kb": {
            "model_setup_requires": ["primary_provider", "default_model", provider_env or "provider_api_key"],
            "channel_requirements": {
                channel: list(keys)
                for channel, keys in _CHANNEL_ENV_KEYS.items()
            },
            "ask_order": {
                "models": ["provider", "exact_model_id", "matching_api_key"],
                "channels": ["confirm_channel", "missing_tokens_only", "bind_and_verify"],
                "web_search": ["provider", "matching_api_key"],
            },
            "next_questions": next_questions,
        },
        "message": (
            f"OpenClaw setup context for '{agent}'. "
            f"Current provider: {current.primary_provider}. Current model: {current.default_model}."
        ),
    }


@tool(category="setup_state", verification_level="selection_validation", safe_for_retrieval=True)
def validate_openclaw_selection(
    agent: str,
    config_patch: Optional[Dict[str, Any]] = None,
    secrets: Optional[Dict[str, str]] = None,
) -> Dict[str, Any]:
    """Validate a proposed OpenClaw config patch before applying it."""
    _, app_meta, resolved = _resolve_app(agent)
    if not app_meta:
        return resolved
    install_dir = resolved
    cfg = ConfigManager(env_path=str(install_dir / ".env"))
    current = load_openclaw_instance_config(
        install_dir,
        app_meta.app_config_state if isinstance(app_meta.app_config_state, dict) else {},
    )
    proposed = _merge_config(current, config_patch or {})
    provider_catalog = _openclaw_provider_catalog(agent, install_dir)
    provider_auth_statuses = _provider_runtime_auth_statuses(
        agent,
        install_dir,
        provider=proposed.primary_provider,
    )
    staged_secrets = dict(secrets or {})
    tailscale = _openclaw_tailscale_state(proposed)

    errors: List[str] = []
    warnings: List[str] = []
    missing_credentials: List[Dict[str, Any]] = []

    supported_providers = _supported_setup_providers(provider_catalog, current.primary_provider)
    if proposed.primary_provider not in supported_providers:
        errors.append(f"Unsupported provider '{proposed.primary_provider}'.")

    provider_env = _PROVIDER_ENV_KEYS.get(proposed.primary_provider)
    if provider_env and not (staged_secrets.get(provider_env) or _secret_value(cfg, agent, provider_env)):
        missing_credentials.append({"key": provider_env, "reason": f"Required for provider '{proposed.primary_provider}'.", "help": _credential_hint(provider_env)})
    provider_auth = provider_auth_statuses.get(proposed.primary_provider)
    if provider_auth and not provider_auth.get("ready"):
        errors.append(str(provider_auth.get("message") or f"OpenClaw authentication is still required for provider '{proposed.primary_provider}'."))

    invalid_channels = [channel for channel in proposed.enabled_channels if channel not in _CHANNEL_CHOICES]
    if invalid_channels:
        errors.append(f"Unsupported channels: {', '.join(invalid_channels)}.")
    for channel in proposed.enabled_channels:
        for env_key in _CHANNEL_ENV_KEYS.get(channel, []):
            if not (staged_secrets.get(env_key) or _secret_value(cfg, agent, env_key)):
                missing_credentials.append({"key": env_key, "reason": f"Required for channel '{channel}'.", "help": _credential_hint(env_key)})

    if proposed.web_search_provider not in _WEB_CHOICES:
        errors.append(f"Unsupported web search provider '{proposed.web_search_provider}'.")
    web_env = _WEB_ENV_KEYS.get(proposed.web_search_provider)
    if web_env and not (staged_secrets.get(web_env) or _secret_value(cfg, agent, web_env)):
        missing_credentials.append({"key": web_env, "reason": f"Required for web search provider '{proposed.web_search_provider}'.", "help": _credential_hint(web_env)})

    available_skills = {skill.key for skill in discover_openclaw_skills(install_dir)}
    invalid_skills = [skill for skill in proposed.enabled_skills if skill not in available_skills]
    if invalid_skills:
        errors.append(f"Unknown skills selected: {', '.join(invalid_skills)}.")

    ready_skills, skill_settings, skill_warnings, skill_outcomes = _prepare_skill_settings(
        agent,
        install_dir,
        cfg,
        list(proposed.enabled_skills),
        staged_secrets,
    )
    warnings.extend(skill_warnings)
    for skill_name in proposed.enabled_skills:
        outcome = skill_outcomes.get(skill_name) or {}
        if not outcome.get("selectable", True):
            reason = str(outcome.get("reason") or "").strip() or "This skill is unavailable on the current runtime."
            warnings.append(f"Skill '{skill_name}' was skipped because it is unavailable on this runtime. {reason}")
            continue
        for env_key in outcome.get("missing_env") or []:
            missing_credentials.append(
                {
                    "key": env_key,
                    "reason": f"Required for skill '{skill_name}'.",
                    "help": _credential_hint(env_key),
                }
            )
        if outcome.get("missing_bins") and not outcome.get("auto_install_supported") and not outcome.get("runtime_verify_failed"):
            reason = str(outcome.get("reason") or "").strip()
            if reason:
                errors.append(f"Skill '{skill_name}' is not ready on this runtime. {reason}")
            else:
                errors.append(
                    f"Skill '{skill_name}' is not ready on this runtime because required binaries are missing: {', '.join(outcome.get('missing_bins') or [])}."
                )
    pending_skill_decision = _build_pending_skill_decision(
        list(proposed.enabled_skills),
        ready_skills,
        skill_outcomes,
    )

    if proposed.access_mode == "remote_tailscale":
        if not tailscale.get("remote_available"):
            if proposed.remote_host:
                errors.append(f"Tailscale CLI is not installed or reachable on '{proposed.remote_host}'.")
            else:
                errors.append("Tailscale CLI is not installed on this host.")
        elif not tailscale.get("remote_logged_in"):
            if proposed.remote_host:
                errors.append(f"Sign in to Tailscale on '{proposed.remote_host}' before enabling remote OpenClaw access.")
            else:
                errors.append("Sign in to Tailscale on this host before enabling remote OpenClaw access.")
        elif not tailscale.get("serve_enabled"):
            errors.append("Enable Tailscale Serve in your tailnet before enabling remote OpenClaw access.")
        elif not tailscale.get("remote_magicdns_name"):
            errors.append("Tailscale did not report a MagicDNS name for the selected host.")
        proposed.remote_magicdns_name = str(tailscale.get("remote_magicdns_name") or "").strip()

    return {
        "ok": not errors,
        "current_config": asdict(current),
        "proposed_config": asdict(proposed),
        "errors": errors,
        "warnings": warnings,
        "tailscale": tailscale,
        "provider_auth_statuses": provider_auth_statuses,
        "missing_credentials": missing_credentials,
        "prepared_skills": ready_skills,
        "skill_settings": skill_settings,
        "skill_outcomes": skill_outcomes,
        "pending_skill_decision": pending_skill_decision,
        "message": "Validation complete." if not errors else errors[0],
    }


@tool(category="setup_state", verification_level="setup_mutation")
def apply_openclaw_config(
    agent: str,
    config_patch: Optional[Dict[str, Any]] = None,
    secrets: Optional[Dict[str, str]] = None,
    bind_channels: bool = True,
    pairing_codes: Optional[Dict[str, str]] = None,
    unready_skill_action: str = "",
) -> Dict[str, Any]:
    """Apply an OpenClaw config patch and persist any provided secrets."""
    registry, app_meta, resolved = _resolve_app(agent)
    if not registry:
        return resolved
    install_dir = resolved
    cfg = ConfigManager(env_path=str(install_dir / ".env"))
    current = load_openclaw_instance_config(
        install_dir,
        app_meta.app_config_state if isinstance(app_meta.app_config_state, dict) else {},
    )
    proposed = _merge_config(current, config_patch or {})
    staged_secrets = dict(secrets or {})

    if not config_patch and not staged_secrets and pairing_codes:
        pairing_result = approve_openclaw_pairings(install_dir, pairing_codes or {})
        return {
            "ok": True,
            "message": "OpenClaw pairing approval processed.",
            "warnings": list(pairing_result.get("warnings") or []),
            "channels_bound": False,
            "channel_binding": {"bound_channels": [], "warnings": []},
            "channel_verification": {"statuses": {}, "warnings": []},
            "pairing_approval": pairing_result,
            "result": {
                "app_config_state": asdict(current),
                "managed_files": list(app_meta.managed_files or []),
                "channels_enabled": list(current.enabled_channels),
                "skills_enabled": list(current.enabled_skills),
            },
        }

    validation = validate_openclaw_selection(agent, config_patch=config_patch, secrets=staged_secrets)

    for key_name, value in staged_secrets.items():
        if not value:
            continue
        description = f"OpenClaw credential for {agent}"
        if key_name == "OLLAMA_BASE_URL":
            cfg.set_key(key_name, value)
        elif _is_channel_secret(key_name):
            cfg.save_scoped_secret(agent, key_name, value, description=description)
        elif key_name in set(_PROVIDER_ENV_KEYS.values()) | set(_WEB_ENV_KEYS.values()):
            cfg.save_to_vault(key_name, value, description=description)
        else:
            cfg.save_scoped_secret(agent, key_name, value, description=description)

    if not validation.get("ok"):
        return validation
    if validation.get("missing_credentials"):
        return {
            "ok": False,
            "message": "Missing credentials required before applying OpenClaw configuration.",
            "errors": list(validation.get("errors") or []),
            "warnings": list(validation.get("warnings") or []),
            "missing_credentials": list(validation.get("missing_credentials") or []),
            "prepared_skills": list(validation.get("prepared_skills") or []),
        }
    pending_skill_decision = validation.get("pending_skill_decision") or {}
    if pending_skill_decision and unready_skill_action != "continue_without_failed":
        return {
            "ok": False,
            "requires_confirmation": True,
            "message": str(pending_skill_decision.get("message") or "Some selected skills could not be prepared in the OpenClaw runtime."),
            "errors": [],
            "warnings": list(validation.get("warnings") or []),
            "missing_credentials": [],
            "prepared_skills": list(validation.get("prepared_skills") or []),
            "skill_outcomes": dict(validation.get("skill_outcomes") or {}),
            "pending_skill_decision": pending_skill_decision,
        }

    validated_proposed = validation.get("proposed_config")
    if isinstance(validated_proposed, dict):
        proposed = OpenClawInstanceConfig(**validated_proposed)

    prepared_skills = list(validation.get("prepared_skills") or [])
    proposed.enabled_skills = prepared_skills
    proposed.skill_settings = dict(validation.get("skill_settings") or {})
    effective_secrets = _collect_effective_secrets(agent, install_dir, cfg, proposed, staged_secrets)

    managed_skill_keys = sorted(
        set(current.enabled_skills)
        | set(current.skill_settings.keys())
        | set(proposed.enabled_skills)
        | set(proposed.skill_settings.keys())
    )
    result = apply_openclaw_instance_config(
        install_dir,
        proposed,
        secrets_map=effective_secrets,
        managed_skill_keys=managed_skill_keys,
    )
    runtime_access_issues = list(result.get("runtime_access_issues") or [])
    if runtime_access_issues:
        return {
            "ok": False,
            "message": "OpenClaw runtime files were written, but the gateway runtime still cannot read them.",
            "errors": runtime_access_issues,
            "warnings": list(validation.get("warnings") or []),
            "missing_credentials": [],
            "prepared_skills": prepared_skills,
        }

    runtime_restart = {"restarted": False, "warnings": []}
    if result.get("runtime_env_changed") or result.get("bootstrap_config_changed") or result.get("compose_changed"):
        try:
            ensure_openclaw_runtime_bootstrap(install_dir)
        except Exception as exc:
            return {
                "ok": False,
                "message": "OpenClaw runtime changed, but Armorer could not prepare the gateway runtime for restart.",
                "errors": [str(exc)],
                "warnings": list(validation.get("warnings") or []),
                "missing_credentials": [],
                "prepared_skills": prepared_skills,
            }
        services = load_compose_services(install_dir)
        if "openclaw-gateway" in services:
            restart_result = recreate_compose_service(install_dir, "openclaw-gateway")
            if restart_result.returncode == 0:
                runtime_restart["restarted"] = True
                # Fresh OpenClaw installs can stage bundled plugin runtime deps after the
                # gateway process starts. During that cold path /healthz can stay blocked
                # for several minutes, so avoid reporting a false setup failure.
                ready_result = wait_for_compose_service_ready(install_dir, "openclaw-gateway", timeout_seconds=480)
                if not ready_result.get("ok"):
                    if _openclaw_gateway_can_continue_warming(ready_result):
                        runtime_restart.setdefault("warnings", []).append(
                            _openclaw_gateway_warming_warning(ready_result)
                        )
                    else:
                        detail_parts: List[str] = []
                        status = str(ready_result.get("status") or "").strip()
                        health = str(ready_result.get("health") or "").strip()
                        if status:
                            detail_parts.append(f"status={status}")
                        if health and health != "none":
                            detail_parts.append(f"health={health}")
                        if ready_result.get("restart_count") is not None:
                            detail_parts.append(f"restarts={ready_result.get('restart_count')}")
                        errors = [
                            "OpenClaw gateway did not become ready after configuration was applied."
                        ]
                        if detail_parts:
                            errors.append("Gateway state: " + ", ".join(detail_parts))
                        compose_ps = str(ready_result.get("compose_ps") or "").strip()
                        recent_logs = str(ready_result.get("recent_logs") or "").strip()
                        if compose_ps:
                            errors.append("compose ps:\n" + compose_ps)
                        if recent_logs:
                            errors.append("recent logs:\n" + recent_logs[:2000])
                        return {
                            "ok": False,
                            "message": "OpenClaw gateway failed to become ready after setup.",
                            "errors": errors,
                            "warnings": list(validation.get("warnings") or []),
                            "missing_credentials": [],
                            "prepared_skills": prepared_skills,
                        }
            else:
                err = (restart_result.stderr or restart_result.stdout or "").strip()
                return {
                    "ok": False,
                    "message": "OpenClaw runtime changed, but Armorer could not restart the gateway automatically.",
                    "errors": [err.splitlines()[-1] if err else "unknown error"],
                    "warnings": list(validation.get("warnings") or []),
                    "missing_credentials": [],
                    "prepared_skills": prepared_skills,
                }
    tailscale_publish = {"configured": False, "message": ""}
    if proposed.access_mode == "remote_tailscale":
        publish_host = str(proposed.remote_host or "").strip() or None
        current_magicdns_name = str(tailscale_status_summary().get("magicdns_name") or "").strip()
        if tailscale_host_is_local_machine(publish_host, current_magicdns_name):
            publish_host = None
        tailscale_publish = ensure_tailscale_serve("localhost:3000", host=publish_host)
        if not tailscale_publish.get("ok"):
            return {
                "ok": False,
                "message": "OpenClaw settings were saved, but Armorer could not publish the dashboard over Tailscale HTTPS.",
                "errors": [str(tailscale_publish.get("message") or "Tailscale Serve configuration failed.")],
                "warnings": list(validation.get("warnings") or []),
                "missing_credentials": [],
                "prepared_skills": prepared_skills,
            }
    if bind_channels:
        channels_to_bind = [
            channel
            for channel in list(proposed.enabled_channels)
            if not (
                channel == "telegram"
                and str(getattr(proposed, "telegram_channel_mode", "") or "").strip() == _TELEGRAM_CHANNEL_MODE_PROXY_WEBHOOK
            )
        ]
        channel_bind = bind_openclaw_channels(install_dir, channels_to_bind, effective_secrets)
        if (
            "telegram" in list(proposed.enabled_channels)
            and str(getattr(proposed, "telegram_channel_mode", "") or "").strip() == _TELEGRAM_CHANNEL_MODE_PROXY_WEBHOOK
            and "telegram" not in list(channel_bind.get("config_managed_channels") or [])
        ):
            channel_bind["config_managed_channels"] = list(channel_bind.get("config_managed_channels") or []) + ["telegram"]
        channels_to_verify = sorted(
            set(channel_bind.get("bound_channels", []) or [])
            | set(channel_bind.get("config_managed_channels", []) or [])
        )
        channel_verify = verify_openclaw_channels(install_dir, channels_to_verify) if channels_to_verify else {"statuses": {}, "warnings": []}
    else:
        channel_bind = {"bound_channels": [], "config_managed_channels": [], "warnings": []}
        channel_verify = {"statuses": {}, "warnings": []}
    pairing_result = approve_openclaw_pairings(install_dir, pairing_codes or {}) if pairing_codes else {"statuses": {}, "warnings": []}
    app_meta.app_config_state = result.get("app_config_state", {})
    app_meta.managed_files = result.get("managed_files", [])
    app_meta.channels_enabled = result.get("channels_enabled", [])
    app_meta.skills_enabled = result.get("skills_enabled", [])
    app_meta.injected_skills = result.get("skills_enabled", [])
    registry.add_app(app_meta)

    warnings = list(validation.get("warnings") or [])
    if pending_skill_decision and unready_skill_action == "continue_without_failed":
        failed = [str(item.get("key") or "").strip() for item in pending_skill_decision.get("failed_skills") or [] if str(item.get("key") or "").strip()]
        if failed:
            warnings.append("Continuing without failed skills: " + ", ".join(failed) + ".")
    warnings.extend(runtime_restart.get("warnings", []))
    warnings.extend(channel_bind.get("warnings", []))
    warnings.extend(channel_verify.get("warnings", []))
    warnings.extend(pairing_result.get("warnings", []))
    return {
        "ok": True,
        "message": (
            f"Applied OpenClaw configuration for '{agent}'. "
            f"Provider: {proposed.primary_provider}. Model: {proposed.default_model}. "
            f"Channels: {', '.join(proposed.enabled_channels) or 'none'}. "
            f"Web search: {proposed.web_search_provider}. "
            f"Skills enabled: {', '.join(prepared_skills) or 'none'}."
        ),
        "warnings": warnings,
        "runtime_restart": runtime_restart,
        "channels_bound": bind_channels,
        "channel_binding": channel_bind,
        "channel_verification": channel_verify,
        "pairing_approval": pairing_result,
        "tailscale_publish": tailscale_publish,
        "result": result,
    }


@tool(category="setup_state", verification_level="secret_mutation")
def set_openclaw_secret(agent: str, key: str, value: str) -> Dict[str, Any]:
    """Store or update an OpenClaw runtime secret for a specific agent."""
    normalized_key = str(key or "").strip()
    normalized_value = str(value or "").strip()
    if not normalized_key or not normalized_value:
        return {"ok": False, "message": "Both key and value are required."}
    result = apply_openclaw_config(
        agent,
        config_patch={},
        secrets={normalized_key: normalized_value},
        bind_channels=False,
    )
    if not result.get("ok"):
        return result
    return {
        "ok": True,
        "agent": agent,
        "key": normalized_key,
        "message": f"Saved {normalized_key} for OpenClaw agent '{agent}'.",
        "result": result,
    }


@tool(category="setup_state", verification_level="setup_mutation")
def update_openclaw_setup(
    agent: str,
    provider: str = "",
    model: str = "",
    add_skills: Optional[List[str]] = None,
    set_skills: Optional[List[str]] = None,
    remove_skills: Optional[List[str]] = None,
    secrets: Optional[Dict[str, str]] = None,
    enable_channels: Optional[List[str]] = None,
    disable_channels: Optional[List[str]] = None,
    web_search_provider: str = "",
    access_mode: str = "",
    remote_host: str = "",
    bind_channels: bool = True,
    unready_skill_action: str = "",
) -> Dict[str, Any]:
    """
    Incrementally update an installed OpenClaw agent setup.

    Use this from Armorer chat for requests like "add GitHub skills and use this
    GH_TOKEN", "switch OpenClaw to Gemini", or "enable Telegram". The function
    preserves existing setup unless a specific field is provided.
    """
    normalized_agent = str(agent or "").strip() or "openclaw"
    context = get_openclaw_setup_context(normalized_agent)
    if not context.get("ok"):
        return context
    current = dict(context.get("current_config") or {})

    config_patch: Dict[str, Any] = {}
    normalized_provider = str(provider or "").strip()
    normalized_model = str(model or "").strip()
    normalized_web = str(web_search_provider or "").strip()
    normalized_access = str(access_mode or "").strip()
    normalized_remote_host = str(remote_host or "").strip()

    if normalized_provider:
        config_patch["primary_provider"] = normalize_openclaw_provider_id(normalized_provider)
    if normalized_model:
        config_patch["default_model"] = normalized_model
    if normalized_web:
        config_patch["web_search_provider"] = normalized_web
    if normalized_access:
        config_patch["access_mode"] = normalized_access
    if normalized_remote_host:
        config_patch["remote_host"] = normalized_remote_host

    current_skills = [str(item).strip() for item in current.get("enabled_skills") or [] if str(item).strip()]
    if set_skills is not None:
        next_skills = _normalize_csv_list(set_skills)
    else:
        next_skills = list(current_skills)
        for skill_name in _normalize_csv_list(add_skills):
            if skill_name not in next_skills:
                next_skills.append(skill_name)
        remove_set = set(_normalize_csv_list(remove_skills))
        if remove_set:
            next_skills = [skill_name for skill_name in next_skills if skill_name not in remove_set]
    if next_skills != current_skills or set_skills is not None:
        config_patch["enabled_skills"] = next_skills

    current_channels = [str(item).strip() for item in current.get("enabled_channels") or [] if str(item).strip()]
    next_channels = list(current_channels)
    for channel in _normalize_csv_list(enable_channels):
        if channel not in next_channels:
            next_channels.append(channel)
    disable_set = set(_normalize_csv_list(disable_channels))
    if disable_set:
        next_channels = [channel for channel in next_channels if channel not in disable_set]
    if next_channels != current_channels:
        config_patch["enabled_channels"] = next_channels

    normalized_secrets = {
        str(key or "").strip(): str(value or "").strip()
        for key, value in dict(secrets or {}).items()
        if str(key or "").strip() and str(value or "").strip()
    }
    if not config_patch and not normalized_secrets:
        return {
            "ok": True,
            "agent": normalized_agent,
            "message": "No OpenClaw setup changes were requested.",
            "changed_fields": [],
            "saved_secret_keys": [],
            "current_config": _redact_setup_payload(current),
        }

    result = apply_openclaw_config(
        normalized_agent,
        config_patch=config_patch,
        secrets=normalized_secrets,
        bind_channels=bind_channels,
        unready_skill_action=unready_skill_action,
    )
    safe_result = _redact_setup_payload(result)
    saved_secret_keys = sorted(normalized_secrets.keys())
    changed_fields = sorted(config_patch.keys())
    message = str(safe_result.get("message") or "").strip()
    if result.get("ok"):
        details: List[str] = []
        if changed_fields:
            details.append("changed " + ", ".join(changed_fields))
        if saved_secret_keys:
            details.append("saved credentials " + ", ".join(saved_secret_keys))
        if details:
            message = f"Updated OpenClaw setup for '{normalized_agent}': " + "; ".join(details) + "."
    return {
        "ok": bool(result.get("ok")),
        "agent": normalized_agent,
        "message": message or "OpenClaw setup update finished.",
        "changed_fields": changed_fields,
        "saved_secret_keys": saved_secret_keys,
        "requires_confirmation": bool(result.get("requires_confirmation")),
        "warnings": list(safe_result.get("warnings") or []),
        "errors": list(safe_result.get("errors") or []),
        "missing_credentials": list(safe_result.get("missing_credentials") or []),
        "prepared_skills": list(safe_result.get("prepared_skills") or []),
        "pending_skill_decision": safe_result.get("pending_skill_decision") or {},
        "result": safe_result,
    }
