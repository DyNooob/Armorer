from __future__ import annotations

from dataclasses import asdict
from pathlib import Path
from typing import Any, Dict, List, Optional

from armorer.agent_sdk import tool
from armorer.apps.openclaw import (
    OpenClawInstanceConfig,
    apply_openclaw_instance_config,
    bind_openclaw_channels,
    check_openclaw_skill,
    discover_openclaw_skills,
    load_openclaw_instance_config,
    verify_openclaw_channels,
)
from armorer.apps.openclaw.credential_help import CREDENTIAL_HELP
from armorer.config import ConfigManager
from armorer.registry import AppRegistry


_PROVIDER_CHOICES = ["openai", "anthropic", "gemini", "openrouter", "ollama"]
_WEB_CHOICES = ["disabled", "brave", "perplexity", "gemini", "grok", "kimi"]
_CHANNEL_CHOICES = ["telegram", "discord", "slack"]

_PROVIDER_ENV_KEYS = {
    "openai": "OPENAI_API_KEY",
    "anthropic": "ANTHROPIC_API_KEY",
    "gemini": "GEMINI_API_KEY",
    "openrouter": "OPENROUTER_API_KEY",
    "ollama": "OLLAMA_BASE_URL",
}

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
    install_dir = Path(app.install_path)
    if not install_dir.exists():
        return None, None, {
            "ok": False,
            "message": f"Install path no longer exists: {install_dir}",
        }
    return registry, app, install_dir


def _default_model(provider: str) -> str:
    return {
        "openai": "gpt-4o",
        "anthropic": "claude-sonnet-4-20250514",
        "gemini": "gemini-2.0-flash",
        "openrouter": "qwen/qwen-2.5-coder-32b-instruct",
        "ollama": "llama3",
    }.get(provider, "gpt-4o")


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


def _credential_hint(key_name: str) -> Dict[str, str]:
    return dict(CREDENTIAL_HELP.get(key_name) or {})


def _list_skill_metadata(install_dir: Path, cfg: ConfigManager, staged_secrets: Optional[Dict[str, str]] = None) -> List[Dict[str, Any]]:
    staged = staged_secrets or {}

    def env_lookup(name: str) -> Optional[str]:
        return staged.get(name) or cfg.find_vault_key(name) or cfg.get_key(name)

    skills: List[Dict[str, Any]] = []
    for skill in discover_openclaw_skills(install_dir):
        check = check_openclaw_skill(skill, env_lookup=env_lookup)
        skills.append(
            {
                "key": skill.key,
                "name": skill.name,
                "description": skill.description,
                "primary_env": skill.primary_env,
                "required_env": list(skill.required_env),
                "required_bins": list(skill.required_bins),
                "ready": check.ready,
                "missing_env": list(check.missing_env),
                "missing_bins": list(check.missing_bins),
                "install_help": list(check.install_help),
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

    provider = str(merged.get("primary_provider") or current.primary_provider)
    if not merged.get("default_model"):
        merged["default_model"] = _default_model(provider)
    return OpenClawInstanceConfig(**merged)


def _prepare_skill_settings(
    install_dir: Path,
    cfg: ConfigManager,
    selected_skills: List[str],
    staged_secrets: Dict[str, str],
) -> tuple[List[str], Dict[str, Dict[str, Any]], List[str]]:
    catalog = {skill.key: skill for skill in discover_openclaw_skills(install_dir)}
    ready_skills: List[str] = []
    skill_settings: Dict[str, Dict[str, Any]] = {}
    warnings: List[str] = []

    def env_lookup(name: str) -> Optional[str]:
        return staged_secrets.get(name) or cfg.find_vault_key(name) or cfg.get_key(name)

    for skill_name in selected_skills:
        skill = catalog.get(skill_name)
        if not skill:
            warnings.append(f"Unknown skill '{skill_name}' was skipped.")
            continue
        result = check_openclaw_skill(skill, env_lookup=env_lookup)
        if not result.ready:
            parts: List[str] = []
            if result.missing_env:
                parts.append(f"missing credentials: {', '.join(result.missing_env)}")
            if result.missing_bins:
                parts.append(f"missing binaries: {', '.join(result.missing_bins)}")
            if result.install_help:
                parts.append(f"available installers: {', '.join(result.install_help)}")
            warnings.append(f"Skill '{skill_name}' not enabled because " + "; ".join(parts))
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
    return ready_skills, skill_settings, warnings


@tool
def get_openclaw_setup_context(agent: str) -> Dict[str, Any]:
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

    required_credentials: Dict[str, Dict[str, Any]] = {}
    for provider, env_key in _PROVIDER_ENV_KEYS.items():
        required_credentials[env_key] = {
            "kind": "provider",
            "provider": provider,
            "present": bool(cfg.find_vault_key(env_key) or cfg.get_key(env_key)),
            "help": _credential_hint(env_key),
        }
    for keys in _CHANNEL_ENV_KEYS.values():
        for env_key in keys:
            required_credentials[env_key] = {
                "kind": "channel",
                "present": bool(cfg.find_vault_key(env_key) or cfg.get_key(env_key)),
                "help": _credential_hint(env_key),
            }
    for provider, env_key in _WEB_ENV_KEYS.items():
        required_credentials[env_key] = {
            "kind": "web",
            "provider": provider,
            "present": bool(cfg.find_vault_key(env_key) or cfg.get_key(env_key)),
            "help": _credential_hint(env_key),
        }

    return {
        "ok": True,
        "agent": agent,
        "current_config": asdict(current),
        "options": {
            "providers": list(_PROVIDER_CHOICES),
            "web_search_providers": list(_WEB_CHOICES),
            "channels": list(_CHANNEL_CHOICES),
            "skills": _list_skill_metadata(install_dir, cfg),
        },
        "credentials": required_credentials,
        "message": (
            f"OpenClaw setup context for '{agent}'. "
            f"Current provider: {current.primary_provider}. Current model: {current.default_model}."
        ),
    }


@tool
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
    staged_secrets = dict(secrets or {})

    errors: List[str] = []
    warnings: List[str] = []
    missing_credentials: List[Dict[str, Any]] = []

    if proposed.primary_provider not in _PROVIDER_CHOICES:
        errors.append(f"Unsupported provider '{proposed.primary_provider}'.")

    provider_env = _PROVIDER_ENV_KEYS.get(proposed.primary_provider)
    if provider_env and not (staged_secrets.get(provider_env) or cfg.find_vault_key(provider_env) or cfg.get_key(provider_env)):
        missing_credentials.append({"key": provider_env, "reason": f"Required for provider '{proposed.primary_provider}'.", "help": _credential_hint(provider_env)})

    invalid_channels = [channel for channel in proposed.enabled_channels if channel not in _CHANNEL_CHOICES]
    if invalid_channels:
        errors.append(f"Unsupported channels: {', '.join(invalid_channels)}.")
    for channel in proposed.enabled_channels:
        for env_key in _CHANNEL_ENV_KEYS.get(channel, []):
            if not (staged_secrets.get(env_key) or cfg.find_vault_key(env_key) or cfg.get_key(env_key)):
                missing_credentials.append({"key": env_key, "reason": f"Required for channel '{channel}'.", "help": _credential_hint(env_key)})

    if proposed.web_search_provider not in _WEB_CHOICES:
        errors.append(f"Unsupported web search provider '{proposed.web_search_provider}'.")
    web_env = _WEB_ENV_KEYS.get(proposed.web_search_provider)
    if web_env and not (staged_secrets.get(web_env) or cfg.find_vault_key(web_env) or cfg.get_key(web_env)):
        missing_credentials.append({"key": web_env, "reason": f"Required for web search provider '{proposed.web_search_provider}'.", "help": _credential_hint(web_env)})

    available_skills = {skill.key for skill in discover_openclaw_skills(install_dir)}
    invalid_skills = [skill for skill in proposed.enabled_skills if skill not in available_skills]
    if invalid_skills:
        errors.append(f"Unknown skills selected: {', '.join(invalid_skills)}.")

    ready_skills, skill_settings, skill_warnings = _prepare_skill_settings(
        install_dir,
        cfg,
        list(proposed.enabled_skills),
        staged_secrets,
    )
    warnings.extend(skill_warnings)
    if ready_skills != list(proposed.enabled_skills):
        blocked = [skill for skill in proposed.enabled_skills if skill not in ready_skills]
        if blocked:
            warnings.append(f"Some selected skills are not ready and would be skipped: {', '.join(blocked)}.")

    return {
        "ok": not errors,
        "current_config": asdict(current),
        "proposed_config": asdict(proposed),
        "errors": errors,
        "warnings": warnings,
        "missing_credentials": missing_credentials,
        "prepared_skills": ready_skills,
        "skill_settings": skill_settings,
        "message": "Validation complete." if not errors else "Validation failed.",
    }


@tool
def apply_openclaw_config(
    agent: str,
    config_patch: Optional[Dict[str, Any]] = None,
    secrets: Optional[Dict[str, str]] = None,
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

    validation = validate_openclaw_selection(agent, config_patch=config_patch, secrets=staged_secrets)
    if not validation.get("ok"):
        return validation

    prepared_skills = list(validation.get("prepared_skills") or [])
    proposed.enabled_skills = prepared_skills
    proposed.skill_settings = dict(validation.get("skill_settings") or {})

    for key_name, value in staged_secrets.items():
        if not value:
            continue
        description = f"OpenClaw credential for {agent}"
        if key_name == "OLLAMA_BASE_URL":
            cfg.set_key(key_name, value)
        else:
            cfg.save_to_vault(key_name, value, description=description)

    result = apply_openclaw_instance_config(install_dir, proposed, secrets_map=staged_secrets)
    channel_bind = bind_openclaw_channels(install_dir, list(proposed.enabled_channels), staged_secrets)
    channel_verify = verify_openclaw_channels(install_dir, list(proposed.enabled_channels)) if proposed.enabled_channels else {"statuses": {}, "warnings": []}
    app_meta.app_config_state = result.get("app_config_state", {})
    app_meta.managed_files = result.get("managed_files", [])
    app_meta.channels_enabled = result.get("channels_enabled", [])
    app_meta.skills_enabled = result.get("skills_enabled", [])
    app_meta.injected_skills = result.get("skills_enabled", [])
    registry.add_app(app_meta)

    warnings = list(validation.get("warnings") or [])
    warnings.extend(channel_bind.get("warnings", []))
    warnings.extend(channel_verify.get("warnings", []))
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
        "channel_binding": channel_bind,
        "channel_verification": channel_verify,
        "result": result,
    }
