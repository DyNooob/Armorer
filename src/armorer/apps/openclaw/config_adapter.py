import base64
import hashlib
import json
import os
import platform
import secrets
import socket
import stat
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Dict, List
from urllib.parse import urlsplit, urlunsplit

from armorer.config import ConfigManager
from armorer.openclaw_config import (
    canonicalize_openclaw_mount_env_paths,
    derive_openclaw_control_ui_origins,
    ensure_openclaw_bootstrap_config,
    ensure_openclaw_instance_ports,
    resolve_openclaw_runtime_image,
)
from .skills import discover_openclaw_skills


OPENCLAW_PROVIDER_ENV_KEYS = {
    "openai": "OPENAI_API_KEY",
    "anthropic": "ANTHROPIC_API_KEY",
    "gemini": "GEMINI_API_KEY",
    "google": "GEMINI_API_KEY",
    "alibaba": "MODELSTUDIO_API_KEY",
    "arcee": "ARCEEAI_API_KEY",
    "chutes": "CHUTES_API_KEY",
    "deepseek": "DEEPSEEK_API_KEY",
    "fireworks": "FIREWORKS_API_KEY",
    "groq": "GROQ_API_KEY",
    "xai": "XAI_API_KEY",
    "moonshot": "MOONSHOT_API_KEY",
    "kimi": "KIMI_API_KEY",
    "kimi-coding": "KIMI_API_KEY",
    "mistral": "MISTRAL_API_KEY",
    "together": "TOGETHER_API_KEY",
    "cerebras": "CEREBRAS_API_KEY",
    "perplexity": "PERPLEXITY_API_KEY",
    "huggingface": "HUGGINGFACE_HUB_TOKEN",
    "nvidia": "NVIDIA_API_KEY",
    "qianfan": "QIANFAN_API_KEY",
    "volcengine": "VOLCANO_ENGINE_API_KEY",
    "volcengine-plan": "VOLCANO_ENGINE_API_KEY",
    "byteplus": "BYTEPLUS_API_KEY",
    "byteplus-plan": "BYTEPLUS_API_KEY",
    "venice": "VENICE_API_KEY",
    "sglang": "SGLANG_API_KEY",
    "vllm": "VLLM_API_KEY",
    "lmstudio": "LM_API_TOKEN",
    "zai": "ZAI_API_KEY",
    "modelstudio": "MODELSTUDIO_API_KEY",
    "synthetic": "SYNTHETIC_API_KEY",
    "litellm": "LITELLM_API_KEY",
    "openrouter": "OPENROUTER_API_KEY",
    "vercel-ai-gateway": "AI_GATEWAY_API_KEY",
    "cloudflare-ai-gateway": "CLOUDFLARE_AI_GATEWAY_API_KEY",
    "kilocode": "KILOCODE_API_KEY",
    "minimax": "MINIMAX_API_KEY",
    "microsoft-foundry": "AZURE_OPENAI_API_KEY",
    "opencode": "OPENCODE_API_KEY",
    "opencode-go": "OPENCODE_API_KEY",
    "qwen": "QWEN_API_KEY",
    "stepfun": "STEPFUN_API_KEY",
    "stepfun-plan": "STEPFUN_API_KEY",
    "xiaomi": "XIAOMI_API_KEY",
    "ollama": "OLLAMA_BASE_URL",
}

_PROVIDER_WRITE_ALIASES = {
    "gemini": "google",
}

_PROVIDER_READ_ALIASES = {
    "google": "gemini",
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

_OPENCLAW_RUNTIME_UID = 1000
_OPENCLAW_RUNTIME_GID = 1000
_OTEL_HOST_ALIAS = "host.docker.internal"
_OTEL_DEFAULT_PORT = "4318"
_TELEGRAM_CHANNEL_MODE_PROXY_WEBHOOK = "proxy-webhook"
_ARMORER_DISABLED_DEFAULT_PLUGIN_IDS = {
    "acpx",
    "bonjour",
    "browser",
    "device-pair",
    "phone-control",
    "talk-voice",
}


def _qualified_model(provider: str, model: str) -> str:
    provider = str(provider or "").strip()
    model = str(model or "").strip()
    if not provider:
        return model
    provider = _PROVIDER_WRITE_ALIASES.get(provider, provider)
    if "/" in model:
        return model
    return f"{provider}/{model}"


def _split_qualified_model(value: str) -> tuple[str, str]:
    text = str(value or "").strip()
    if "/" not in text:
        return "", text
    provider, model = text.split("/", 1)
    normalized_provider = _PROVIDER_READ_ALIASES.get(provider.strip(), provider.strip())
    return normalized_provider, model.strip()


def _normalize_ollama_runtime_url(value: str) -> str:
    url = str(value or "").strip() or "http://localhost:11434/v1/"
    while url.endswith("/"):
        url = url[:-1]
    if url.endswith("/v1"):
        url = url[:-3]
    url = url.replace("://localhost", "://host.docker.internal")
    url = url.replace("://127.0.0.1", "://host.docker.internal")
    return url


def _valid_gateway_token(value: str) -> bool:
    token = str(value or "").strip()
    return len(token) >= 16


@dataclass
class OpenClawInstanceConfig:
    access_mode: str = "local"
    remote_host: str = ""
    remote_magicdns_name: str = ""
    primary_provider: str = "openai"
    default_model: str = "gpt-4o"
    enabled_channels: List[str] = field(default_factory=list)
    telegram_channel_mode: str = ""
    telegram_public_webhook_url: str = ""
    telegram_internal_webhook_url: str = ""
    telegram_webhook_secret: str = ""
    enabled_skills: List[str] = field(default_factory=list)
    trusted_proxies: List[str] = field(default_factory=list)
    skill_settings: Dict[str, Dict[str, Any]] = field(default_factory=dict)
    web_search_provider: str = "disabled"


def _load_env_map(env_path: Path) -> Dict[str, str]:
    env: Dict[str, str] = {}
    try:
        exists = env_path.exists()
    except Exception:
        return env
    if not exists:
        return env
    try:
        lines = env_path.read_text().splitlines()
    except Exception:
        return env
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        env[key.strip()] = value.strip()
    return env


def _save_env_map(env_path: Path, env: Dict[str, str]) -> None:
    existing_lines = env_path.read_text().splitlines() if env_path.exists() else []
    output: List[str] = []
    seen = set()
    for line in existing_lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in line:
            output.append(line)
            continue
        key, _ = line.split("=", 1)
        key = key.strip()
        if key in env:
            output.append(f"{key}={env[key]}")
            seen.add(key)
        else:
            output.append(line)
    for key, value in env.items():
        if key in seen:
            continue
        if output and output[-1].strip():
            output.append("")
        output.append(f"{key}={value}")
        seen.add(key)
    env_path.write_text("\n".join(output).rstrip() + "\n")


def _sync_env_map(env_path: Path, updates: Dict[str, str], managed_keys: List[str]) -> None:
    env_path.parent.mkdir(parents=True, exist_ok=True)
    env = _load_env_map(env_path)
    managed = {str(key).strip() for key in managed_keys if str(key).strip()}
    for key in managed:
        env.pop(key, None)
    for key, value in updates.items():
        key_name = str(key).strip()
        if not key_name:
            continue
        normalized = str(value or "").strip()
        if normalized:
            env[key_name] = normalized
    existing_order = [line.split("=", 1)[0].strip() for line in env_path.read_text().splitlines() if "=" in line] if env_path.exists() else []
    ordered_keys: List[str] = []
    seen = set()
    for key in existing_order:
        if key in env and key not in seen:
            ordered_keys.append(key)
            seen.add(key)
    for key in env:
        if key not in seen:
            ordered_keys.append(key)
            seen.add(key)
    lines = [f"{key}={env[key]}" for key in ordered_keys]
    env_path.write_text(("\n".join(lines) + "\n") if lines else "")


def _load_json_dict(path: Path) -> Dict[str, Any]:
    try:
        exists = path.exists()
    except Exception:
        return {}
    if not exists:
        return {}
    try:
        data = json.loads(path.read_text())
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _collect_env_secret_ids(value: Any) -> set[str]:
    env_ids: set[str] = set()
    if isinstance(value, dict):
        key_ref = value.get("keyRef")
        if isinstance(key_ref, dict) and str(key_ref.get("source") or "").strip() == "env":
            env_id = str(key_ref.get("id") or "").strip()
            if env_id:
                env_ids.add(env_id)
        if str(value.get("source") or "").strip() == "env":
            env_id = str(value.get("id") or "").strip()
            if env_id:
                env_ids.add(env_id)
        for child in value.values():
            env_ids.update(_collect_env_secret_ids(child))
    elif isinstance(value, list):
        for child in value:
            env_ids.update(_collect_env_secret_ids(child))
    return env_ids


def _collect_openclaw_env_secret_ids(install_dir: Path) -> set[str]:
    env_ids: set[str] = set()
    for rel_path in (
        ".openclaw/openclaw.json",
        ".openclaw/agents/main/agent/auth-profiles.json",
        ".openclaw/agents/main/agent/models.json",
    ):
        env_ids.update(_collect_env_secret_ids(_load_json_dict(install_dir / rel_path)))
    return env_ids


def _load_armorer_secret(config_manager: ConfigManager, key_name: str) -> str:
    key = str(key_name or "").strip()
    if not key:
        return ""
    for loader in (
        lambda: config_manager.get_scoped_secret("openclaw", key, fallback_to_global=True),
        lambda: config_manager.get_key(key),
    ):
        try:
            value = str(loader() or "").strip()
        except Exception:
            value = ""
        if value:
            return value
    return ""


def _save_json_dict(path: Path, data: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n")


def _seed_openclaw_agent_auth_profile(
    install_dir: Path,
    *,
    provider: str,
    env_key: str,
    secret_present: bool,
) -> bool:
    if not secret_present:
        return False
    provider_id = _PROVIDER_WRITE_ALIASES.get(str(provider or "").strip(), str(provider or "").strip())
    if not provider_id or not env_key:
        return False
    auth_path = install_dir / ".openclaw" / "agents" / "main" / "agent" / "auth-profiles.json"
    previous_text = auth_path.read_text() if auth_path.exists() else ""
    store = _load_json_dict(auth_path)
    store["version"] = int(store.get("version") or 1)
    profiles = store.get("profiles")
    if not isinstance(profiles, dict):
        profiles = {}
        store["profiles"] = profiles
    profile_id = f"{provider_id}:default"
    profiles[profile_id] = {
        "type": "api_key",
        "provider": provider_id,
        "keyRef": {
            "source": "env",
            "provider": "default",
            "id": env_key,
        },
    }
    _save_json_dict(auth_path, store)
    return previous_text != auth_path.read_text()


def _base64_url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def _openclaw_public_key_raw(public_key_pem: str) -> bytes | None:
    try:
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

        public_key = serialization.load_pem_public_key(public_key_pem.encode("utf-8"))
        if not isinstance(public_key, Ed25519PublicKey):
            return None
        return public_key.public_bytes(
            encoding=serialization.Encoding.Raw,
            format=serialization.PublicFormat.Raw,
        )
    except Exception:
        return None


def _load_or_create_openclaw_device_identity(identity_path: Path) -> Dict[str, Any] | None:
    existing = _load_json_dict(identity_path)
    public_key_pem = str(existing.get("publicKeyPem") or "").strip()
    private_key_pem = str(existing.get("privateKeyPem") or "").strip()
    public_raw = _openclaw_public_key_raw(public_key_pem)
    if public_raw and private_key_pem:
        device_id = hashlib.sha256(public_raw).hexdigest()
        if existing.get("deviceId") != device_id:
            existing["deviceId"] = device_id
            _save_json_dict(identity_path, existing)
        return existing

    try:
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

        private_key = Ed25519PrivateKey.generate()
        public_key = private_key.public_key()
        public_key_pem = public_key.public_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        ).decode("ascii")
        private_key_pem = private_key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.PKCS8,
            encryption_algorithm=serialization.NoEncryption(),
        ).decode("ascii")
        public_raw = public_key.public_bytes(
            encoding=serialization.Encoding.Raw,
            format=serialization.PublicFormat.Raw,
        )
    except Exception:
        return None

    identity = {
        "version": 1,
        "deviceId": hashlib.sha256(public_raw).hexdigest(),
        "publicKeyPem": public_key_pem,
        "privateKeyPem": private_key_pem,
        "createdAtMs": int(time.time() * 1000),
    }
    _save_json_dict(identity_path, identity)
    try:
        identity_path.chmod(0o600)
    except Exception:
        pass
    return identity


def _seed_openclaw_armorer_operator_device(install_dir: Path) -> bool:
    identity_path = install_dir / ".openclaw" / "identity" / "device.json"
    paired_path = install_dir / ".openclaw" / "devices" / "paired.json"
    previous_identity_text = identity_path.read_text() if identity_path.exists() else ""
    previous_paired_text = paired_path.read_text() if paired_path.exists() else ""

    identity = _load_or_create_openclaw_device_identity(identity_path)
    if not identity:
        return False
    public_raw = _openclaw_public_key_raw(str(identity.get("publicKeyPem") or ""))
    if not public_raw:
        return False
    device_id = str(identity.get("deviceId") or "").strip()
    if not device_id:
        return False

    paired = _load_json_dict(paired_path)
    now_ms = int(time.time() * 1000)
    operator_scopes = [
        "operator.admin",
        "operator.read",
        "operator.write",
        "operator.approvals",
        "operator.pairing",
        "operator.talk.secrets",
    ]
    existing = paired.get(device_id)
    if not isinstance(existing, dict):
        existing = {}
    tokens = existing.get("tokens")
    if not isinstance(tokens, dict):
        tokens = {}
    operator_token = tokens.get("operator")
    if not isinstance(operator_token, dict) or operator_token.get("revokedAtMs"):
        operator_token = {
            "token": secrets.token_urlsafe(32),
            "role": "operator",
            "scopes": operator_scopes,
            "createdAtMs": now_ms,
        }
    else:
        operator_token = dict(operator_token)
        operator_token["role"] = "operator"
        operator_token["scopes"] = operator_scopes
        operator_token.pop("revokedAtMs", None)
    tokens["operator"] = operator_token
    existing.update(
        {
            "deviceId": device_id,
            "publicKey": _base64_url(public_raw),
            "displayName": "Armorer managed OpenClaw operator",
            "platform": platform.system().lower() or "unknown",
            "clientId": "gateway-client",
            "clientMode": "backend",
            "role": "operator",
            "roles": ["operator"],
            "scopes": operator_scopes,
            "approvedScopes": operator_scopes,
            "tokens": tokens,
            "createdAtMs": int(existing.get("createdAtMs") or now_ms),
            "approvedAtMs": int(existing.get("approvedAtMs") or now_ms),
        }
    )
    paired[device_id] = existing
    _save_json_dict(paired_path, paired)
    return (
        previous_identity_text != (identity_path.read_text() if identity_path.exists() else "")
        or previous_paired_text != (paired_path.read_text() if paired_path.exists() else "")
    )


def _runtime_user_can_read(path: Path) -> bool:
    try:
        st = path.stat()
    except Exception:
        return False
    mode = stat.S_IMODE(st.st_mode)
    if st.st_uid == _OPENCLAW_RUNTIME_UID and mode & stat.S_IRUSR:
        return True
    if st.st_gid == _OPENCLAW_RUNTIME_GID and mode & stat.S_IRGRP:
        return True
    if mode & stat.S_IROTH:
        return True
    return False


def _runtime_user_can_enter_dir(path: Path) -> bool:
    try:
        st = path.stat()
    except Exception:
        return False
    mode = stat.S_IMODE(st.st_mode)
    if st.st_uid == _OPENCLAW_RUNTIME_UID and mode & stat.S_IXUSR and mode & stat.S_IRUSR:
        return True
    if st.st_gid == _OPENCLAW_RUNTIME_GID and mode & stat.S_IXGRP and mode & stat.S_IRGRP:
        return True
    if mode & stat.S_IXOTH and mode & stat.S_IROTH:
        return True
    return False


def _repair_openclaw_runtime_access(install_dir: Path, config_path: Path, runtime_env_path: Path) -> List[str]:
    issues: List[str] = []
    config_dir = install_dir / ".openclaw"
    workspace_dir = install_dir / "workspace"
    config_dir.mkdir(parents=True, exist_ok=True)
    workspace_dir.mkdir(parents=True, exist_ok=True)

    def _touch_permissions(path: Path, mode: int) -> None:
        try:
            if path.is_symlink():
                return
        except Exception:
            return
        try:
            os.chown(path, _OPENCLAW_RUNTIME_UID, _OPENCLAW_RUNTIME_GID)
        except FileNotFoundError:
            return
        except Exception:
            pass
        try:
            path.chmod(mode)
        except FileNotFoundError:
            return
        except Exception as exc:
            issues.append(f"Could not set permissions on {path.name}: {exc}")

    stale_config_workspace = config_dir / "workspace"

    for root_dir in (config_dir, workspace_dir):
        if root_dir.exists():
            _touch_permissions(root_dir, 0o755)
        for dirpath, dirnames, filenames in os.walk(root_dir):
            current_dir = Path(dirpath)
            if current_dir == config_dir and "workspace" in dirnames and stale_config_workspace != workspace_dir:
                dirnames[:] = [name for name in dirnames if name != "workspace"]
            _touch_permissions(current_dir, 0o755)
            for dirname in dirnames:
                _touch_permissions(current_dir / dirname, 0o755)
            for filename in filenames:
                file_path = current_dir / filename
                mode = 0o644
                if file_path == runtime_env_path:
                    mode = 0o644
                _touch_permissions(file_path, mode)

    for required_path in (config_path, runtime_env_path):
        if required_path.exists():
            _touch_permissions(required_path, 0o644)

    if platform.system() == "Darwin":
        # Docker Desktop bind mounts do not expose Linux UID/GID semantics on
        # the macOS host. The host-side POSIX check below can report false
        # negatives even when the node runtime can read the mounted files.
        return []

    if not _runtime_user_can_enter_dir(config_dir):
        issues.append(f"OpenClaw runtime cannot enter config directory {config_dir}.")
    if config_path.exists() and not _runtime_user_can_read(config_path):
        issues.append(f"OpenClaw runtime cannot read {config_path.name}.")
    if runtime_env_path.exists() and not _runtime_user_can_read(runtime_env_path):
        issues.append(f"OpenClaw runtime cannot read {runtime_env_path.name}.")
    if not _runtime_user_can_enter_dir(workspace_dir):
        issues.append(f"OpenClaw runtime cannot access workspace directory {workspace_dir}.")
    return list(dict.fromkeys(issues))


def _find_compose_path(install_dir: Path) -> Path | None:
    for name in ("docker-compose.yml", "docker-compose.yaml"):
        candidate = install_dir / name
        if candidate.exists():
            return candidate
    return None


def _ensure_openclaw_runtime_host_alias(install_dir: Path, config: OpenClawInstanceConfig | None = None) -> bool:
    compose_path = _find_compose_path(install_dir)
    if compose_path is None:
        return False
    try:
        import yaml
    except Exception:
        return False

    try:
        data = yaml.safe_load(compose_path.read_text()) or {}
    except Exception:
        return False
    services = data.get("services")
    if not isinstance(services, dict):
        return False

    changed = False
    alias_entry = f"{_OTEL_HOST_ALIAS}:host-gateway"
    for service_name in ("openclaw-gateway", "openclaw-cli"):
        service = services.get(service_name)
        if not isinstance(service, dict):
            continue
        service_env = service.get("environment")
        if not isinstance(service_env, dict):
            service_env = {}
            service["environment"] = service_env
            changed = True
        managed_env = {
            "OPENCLAW_BUNDLED_PLUGINS_DIR": "/app/dist/extensions",
            "OPENCLAW_PLUGIN_STAGE_DIR": "/app/dist/extensions",
            "OPENCLAW_DEFER_STARTUP_SIDECARS": "1",
            "GIT_CONFIG_GLOBAL": "/home/node/.openclaw/.gitconfig",
        }
        for key, value in managed_env.items():
            if service_env.get(key) != value:
                service_env[key] = value
                changed = True
        for key in (
            "OPENCLAW_SKIP_BROWSER_CONTROL_SERVER",
            "OPENCLAW_SKIP_CANVAS_HOST",
            "OPENCLAW_SKIP_CHANNELS",
            "OPENCLAW_SKIP_GMAIL_WATCHER",
            "OPENCLAW_SKIP_CRON",
        ):
            if key in service_env:
                service_env.pop(key, None)
                changed = True
        if str(service.get("network_mode") or "").strip():
            if service.get("extra_hosts"):
                service.pop("extra_hosts", None)
                changed = True
            continue
        extra_hosts = service.get("extra_hosts")
        if not isinstance(extra_hosts, list):
            extra_hosts = []
        normalized = [str(item).strip() for item in extra_hosts if str(item).strip()]
        if alias_entry not in normalized:
            normalized.append(alias_entry)
            service["extra_hosts"] = normalized
            changed = True

    if changed:
        compose_path.write_text(yaml.safe_dump(data, sort_keys=False))
    return changed


def _collector_endpoint_base() -> str:
    cfg = ConfigManager()
    endpoint = str(cfg.get_key("ARMORER_OTEL_ENDPOINT") or "").strip()
    if endpoint:
        return endpoint
    port = str(cfg.get_key("ARMORER_OTEL_COLLECTOR_PORT") or _OTEL_DEFAULT_PORT).strip() or _OTEL_DEFAULT_PORT
    return f"http://127.0.0.1:{port}"


def _normalize_openclaw_otel_runtime_endpoint(endpoint: str) -> str:
    raw = str(endpoint or "").strip()
    if not raw:
        raw = f"http://127.0.0.1:{_OTEL_DEFAULT_PORT}"
    parsed = urlsplit(raw)
    hostname = (parsed.hostname or "").strip().lower()
    if hostname in {"127.0.0.1", "localhost", "::1"}:
        netloc_host = _OTEL_HOST_ALIAS
        if parsed.port:
            netloc_host = f"{netloc_host}:{parsed.port}"
        parsed = parsed._replace(netloc=netloc_host)
    return urlunsplit(parsed).rstrip("/")


def _endpoint_reachable(endpoint: str, timeout: float = 0.75) -> bool:
    parsed = urlsplit(str(endpoint or "").strip())
    host = parsed.hostname
    if not host:
        return False
    port = parsed.port
    if port is None:
        port = 443 if parsed.scheme == "https" else 80
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _openclaw_otel_enabled(endpoint: str) -> bool:
    override = os.getenv("ARMORER_OPENCLAW_OTEL_ENABLED", "").strip().lower()
    if override in {"1", "true", "yes", "on"}:
        return _endpoint_reachable(endpoint)
    if override in {"0", "false", "no", "off"}:
        return False
    cfg = ConfigManager()
    config_override = str(cfg.get_key("ARMORER_OPENCLAW_OTEL_ENABLED") or "").strip().lower()
    if config_override in {"1", "true", "yes", "on"}:
        return _endpoint_reachable(endpoint)
    if config_override in {"0", "false", "no", "off"}:
        return False
    collector_enabled = str(cfg.get_key("ARMORER_OTEL_COLLECTOR_ENABLED") or "").strip().lower()
    if collector_enabled in {"0", "false", "no", "off"}:
        return False
    return False


def _apply_openclaw_otel_diagnostics(data: Dict[str, Any], app_name: str) -> None:
    endpoint_base = _collector_endpoint_base()
    enabled = _openclaw_otel_enabled(endpoint_base)
    diagnostics = data.get("diagnostics")
    if not isinstance(diagnostics, dict):
        diagnostics = {}
        data["diagnostics"] = diagnostics
    diagnostics["enabled"] = enabled
    diagnostics["otel"] = {
        "enabled": enabled,
        "endpoint": _normalize_openclaw_otel_runtime_endpoint(endpoint_base),
        "protocol": "http/protobuf",
        "serviceName": str(app_name or "openclaw").strip() or "openclaw",
        "traces": True,
        "metrics": True,
        "logs": True,
    }

    plugins = data.get("plugins")
    if not isinstance(plugins, dict):
        plugins = {}
        data["plugins"] = plugins
    plugins["enabled"] = True
    entries = plugins.get("entries")
    if not isinstance(entries, dict):
        entries = {}
        plugins["entries"] = entries
    entry = entries.get("diagnostics-otel")
    if not isinstance(entry, dict):
        entry = {}
    entry["enabled"] = enabled
    entries["diagnostics-otel"] = entry


def _apply_openclaw_minimal_plugin_defaults(data: Dict[str, Any]) -> None:
    plugins = data.get("plugins")
    if not isinstance(plugins, dict):
        plugins = {}
        data["plugins"] = plugins
    plugins["enabled"] = True
    slots = plugins.get("slots")
    if not isinstance(slots, dict):
        slots = {}
        plugins["slots"] = slots
    # Keep Armorer-managed first-run setup lean and deterministic. OpenClaw's
    # default memory plugin can do expensive startup work before the dashboard
    # responds, so users can opt into memory after the base agent is healthy.
    slots.setdefault("memory", "none")
    entries = plugins.get("entries")
    if not isinstance(entries, dict):
        entries = {}
        plugins["entries"] = entries
    memory_entry = entries.get("memory-core")
    if not isinstance(memory_entry, dict):
        memory_entry = {}
    if slots.get("memory") == "none" and memory_entry.get("enabled") is not True:
        memory_entry["enabled"] = False
        entries["memory-core"] = memory_entry
    for plugin_id in sorted(_ARMORER_DISABLED_DEFAULT_PLUGIN_IDS):
        entry = entries.get(plugin_id)
        if not isinstance(entry, dict):
            entry = {}
        if entry.get("enabled") is not True:
            entry["enabled"] = False
        entries[plugin_id] = entry


def _infer_remote_tailscale_origin(data: dict[str, Any]) -> str:
    gateway = data.get("gateway") if isinstance(data.get("gateway"), dict) else {}
    if not isinstance(gateway, dict):
        return ""
    control_ui = gateway.get("controlUi") if isinstance(gateway.get("controlUi"), dict) else {}
    if not isinstance(control_ui, dict):
        return ""
    origins = control_ui.get("allowedOrigins")
    if not isinstance(origins, list):
        return ""
    for origin in origins:
        value = str(origin or "").strip()
        if not value.lower().startswith("https://"):
            continue
        host = value[8:].split("/", 1)[0].strip().lower()
        if host.endswith(".ts.net"):
            return host
    return ""


def load_openclaw_instance_config(install_dir: Path, app_state: Dict[str, Any] | None = None) -> OpenClawInstanceConfig:
    env = _load_env_map(install_dir / ".env")
    runtime_env = _load_env_map(install_dir / ".openclaw" / ".env")
    for key, value in runtime_env.items():
        env.setdefault(key, value)
    data = _load_json_dict(install_dir / ".openclaw" / "openclaw.json")
    state = app_state or {}

    access_mode = str(state.get("access_mode") or "local").strip().lower()
    if access_mode not in {"local", "remote_tailscale"}:
        access_mode = "local"
    gateway = data.get("gateway", {}) if isinstance(data.get("gateway"), dict) else {}
    channels_cfg = data.get("channels", {}) if isinstance(data.get("channels"), dict) else {}
    trusted_proxies = gateway.get("trustedProxies", [])
    remote_host = str(state.get("remote_host") or "").strip()
    remote_magicdns_name = str(state.get("remote_magicdns_name") or "").strip()
    inferred_magicdns_name = _infer_remote_tailscale_origin(data)
    if inferred_magicdns_name:
        if not remote_magicdns_name:
            remote_magicdns_name = inferred_magicdns_name
        if access_mode == "local":
            access_mode = "remote_tailscale"
        if not remote_host:
            remote_host = inferred_magicdns_name

    primary_provider = str(state.get("primary_provider") or "openai")
    default_model = str(state.get("default_model") or "gpt-4o")
    enabled_channels = list(state.get("enabled_channels") or [])
    telegram_channel_mode = str(state.get("telegram_channel_mode") or "").strip()
    telegram_public_webhook_url = str(state.get("telegram_public_webhook_url") or "").strip()
    telegram_internal_webhook_url = str(state.get("telegram_internal_webhook_url") or "").strip()
    telegram_webhook_secret = str(state.get("telegram_webhook_secret") or "").strip()
    enabled_skills = list(state.get("enabled_skills") or [])
    skill_settings = dict(state.get("skill_settings") or {})
    web_search_provider = str(state.get("web_search_provider") or "disabled")

    for provider, key in OPENCLAW_PROVIDER_ENV_KEYS.items():
        if env.get(key):
            primary_provider = str(state.get("primary_provider") or provider)
            break

    for channel, keys in _CHANNEL_ENV_KEYS.items():
        if any(env.get(key) for key in keys):
            if channel not in enabled_channels:
                enabled_channels.append(channel)
    for channel, channel_cfg in channels_cfg.items():
        if isinstance(channel_cfg, dict) and channel_cfg.get("enabled") is True:
            normalized_channel = str(channel or "").strip()
            if normalized_channel and normalized_channel not in enabled_channels:
                enabled_channels.append(normalized_channel)
    telegram_cfg = channels_cfg.get("telegram") if isinstance(channels_cfg.get("telegram"), dict) else {}
    if isinstance(telegram_cfg, dict):
        webhook_url = str(telegram_cfg.get("webhookUrl") or "").strip()
        webhook_secret = str(telegram_cfg.get("webhookSecret") or "").strip()
        webhook_host = str(telegram_cfg.get("webhookHost") or "").strip()
        webhook_port = str(telegram_cfg.get("webhookPort") or "").strip()
        webhook_path = str(telegram_cfg.get("webhookPath") or "").strip()
        if webhook_url and webhook_secret:
            telegram_channel_mode = _TELEGRAM_CHANNEL_MODE_PROXY_WEBHOOK
            telegram_public_webhook_url = telegram_public_webhook_url or webhook_url
            if not telegram_internal_webhook_url and webhook_host and webhook_path:
                suffix = f":{webhook_port}" if webhook_port else ""
                telegram_internal_webhook_url = f"http://{webhook_host}{suffix}{webhook_path}"
            telegram_webhook_secret = telegram_webhook_secret or webhook_secret

    armorer_cfg = data.get("armorer", {}) if isinstance(data.get("armorer"), dict) else {}
    agent_cfg = data.get("agent", {}) if isinstance(data.get("agent"), dict) else {}
    agents_cfg = data.get("agents", {}) if isinstance(data.get("agents"), dict) else {}
    defaults_cfg = agents_cfg.get("defaults", {}) if isinstance(agents_cfg.get("defaults"), dict) else {}
    defaults_model = defaults_cfg.get("model")
    skills_cfg = data.get("skills", {}) if isinstance(data.get("skills"), dict) else {}
    skill_entries = skills_cfg.get("entries", {}) if isinstance(skills_cfg.get("entries"), dict) else {}
    tools_cfg = data.get("tools", {}) if isinstance(data.get("tools"), dict) else {}
    web_cfg = tools_cfg.get("web", {}) if isinstance(tools_cfg.get("web"), dict) else {}
    web_search_cfg = web_cfg.get("search", {}) if isinstance(web_cfg.get("search"), dict) else {}
    configured_model = ""
    if isinstance(agent_cfg.get("model"), str):
        configured_model = str(agent_cfg.get("model") or "").strip()
    elif isinstance(defaults_model, str):
        configured_model = str(defaults_model or "").strip()
    elif isinstance(defaults_model, dict):
        configured_model = str(defaults_model.get("primary") or "").strip()
    if configured_model:
        configured_provider, configured_model_id = _split_qualified_model(configured_model)
        if configured_provider:
            primary_provider = configured_provider
        if configured_model_id:
            default_model = configured_model_id

    if web_search_provider == "disabled" and isinstance(armorer_cfg.get("webSearchProvider"), str):
        web_search_provider = str(armorer_cfg.get("webSearchProvider") or "disabled")
    if web_search_provider == "disabled" and web_search_cfg:
        if web_search_cfg.get("enabled") is False:
            web_search_provider = "disabled"
        else:
            web_search_provider = str(web_search_cfg.get("provider") or "brave")
    if not enabled_skills:
        enabled_skills = [
            str(skill_key)
            for skill_key, skill_entry in skill_entries.items()
            if isinstance(skill_entry, dict) and skill_entry.get("enabled") is not False
        ]
    if not skill_settings:
        for skill_key in enabled_skills:
            skill_entry = skill_entries.get(skill_key, {})
            if isinstance(skill_entry, dict):
                skill_settings[str(skill_key)] = skill_entry

    return OpenClawInstanceConfig(
        access_mode=access_mode,
        remote_host=remote_host,
        remote_magicdns_name=remote_magicdns_name,
        primary_provider=primary_provider,
        default_model=default_model,
        enabled_channels=enabled_channels,
        telegram_channel_mode=telegram_channel_mode,
        telegram_public_webhook_url=telegram_public_webhook_url,
        telegram_internal_webhook_url=telegram_internal_webhook_url,
        telegram_webhook_secret=telegram_webhook_secret,
        enabled_skills=enabled_skills,
        trusted_proxies=[str(v) for v in trusted_proxies] if isinstance(trusted_proxies, list) else [],
        skill_settings=skill_settings,
        web_search_provider=web_search_provider,
    )


def apply_openclaw_instance_config(
    install_dir: Path,
    config: OpenClawInstanceConfig,
    secrets_map: Dict[str, str] | None = None,
    managed_skill_keys: list[str] | None = None,
) -> Dict[str, Any]:
    secrets_map = secrets_map or {}
    ensure_openclaw_instance_ports(install_dir)

    env_path = install_dir / ".env"
    env = _load_env_map(env_path)
    env, _ = canonicalize_openclaw_mount_env_paths(install_dir, env)
    runtime_env_path = install_dir / ".openclaw" / ".env"
    existing_runtime_env = _load_env_map(runtime_env_path)
    config_manager = ConfigManager(env_path=str(env_path))
    config_env_secret_ids = _collect_openclaw_env_secret_ids(install_dir)
    skill_env_keys = {
        key_name
        for skill in discover_openclaw_skills(install_dir)
        for key_name in dict.fromkeys([skill.primary_env, *skill.required_env])
        if str(key_name or "").strip()
    }
    env["OPENCLAW_IMAGE"] = resolve_openclaw_runtime_image(env)
    env.setdefault("OPENCLAW_GATEWAY_TOKEN", secrets.token_hex(32))
    gateway_token = str(env.get("OPENCLAW_GATEWAY_TOKEN") or "").strip()
    if not _valid_gateway_token(gateway_token):
        gateway_token = secrets.token_hex(32)
        env["OPENCLAW_GATEWAY_TOKEN"] = gateway_token

    env["OPENCLAW_GATEWAY_BIND"] = "lan"

    provider_key = OPENCLAW_PROVIDER_ENV_KEYS.get(config.primary_provider)
    if provider_key and secrets_map.get(provider_key):
        env[provider_key] = secrets_map[provider_key]
    for key_name, value in existing_runtime_env.items():
        if (
            key_name
            and value
            and (
                key_name in OPENCLAW_PROVIDER_ENV_KEYS.values()
                or key_name in _WEB_ENV_KEYS.values()
                or key_name in {env_key for values in _CHANNEL_ENV_KEYS.values() for env_key in values}
                or key_name in skill_env_keys
                or key_name in config_env_secret_ids
            )
        ):
            env.setdefault(key_name, value)

    for key_name in config_env_secret_ids:
        if env.get(key_name):
            continue
        referenced_secret = str(secrets_map.get(key_name) or existing_runtime_env.get(key_name) or "").strip()
        if not referenced_secret:
            referenced_secret = _load_armorer_secret(config_manager, key_name)
        if referenced_secret:
            env[key_name] = referenced_secret

    env["MODEL_PROVIDER"] = config.primary_provider
    env["Armorer_MODEL"] = config.default_model

    if config.primary_provider == "ollama":
        if secrets_map.get("OLLAMA_BASE_URL"):
            env["OLLAMA_BASE_URL"] = secrets_map["OLLAMA_BASE_URL"]
        env.setdefault("OLLAMA_API_KEY", "ollama-local")

    for channel in config.enabled_channels:
        for key in _CHANNEL_ENV_KEYS.get(channel, []):
            if secrets_map.get(key):
                env[key] = secrets_map[key]

    _save_env_map(env_path, env)

    runtime_env_updates: Dict[str, str] = {}
    runtime_env_managed_keys: List[str] = list(OPENCLAW_PROVIDER_ENV_KEYS.values()) + list(_WEB_ENV_KEYS.values())
    for key_name in sorted(config_env_secret_ids):
        if key_name not in runtime_env_managed_keys:
            runtime_env_managed_keys.append(key_name)
        referenced_secret = str(
            secrets_map.get(key_name)
            or env.get(key_name)
            or existing_runtime_env.get(key_name)
            or _load_armorer_secret(config_manager, key_name)
            or ""
        ).strip()
        if referenced_secret:
            runtime_env_updates[key_name] = referenced_secret
    provider_key = OPENCLAW_PROVIDER_ENV_KEYS.get(config.primary_provider)
    if provider_key:
        provider_secret = str(
            secrets_map.get(provider_key) or env.get(provider_key) or existing_runtime_env.get(provider_key) or ""
        ).strip()
        if provider_secret:
            runtime_env_updates[provider_key] = provider_secret
    if config.primary_provider == "ollama":
        runtime_env_managed_keys.extend(["OLLAMA_BASE_URL", "OLLAMA_API_KEY"])
        ollama_base = str(
            secrets_map.get("OLLAMA_BASE_URL")
            or env.get("OLLAMA_BASE_URL")
            or existing_runtime_env.get("OLLAMA_BASE_URL")
            or ""
        ).strip()
        ollama_key = str(
            env.get("OLLAMA_API_KEY") or existing_runtime_env.get("OLLAMA_API_KEY") or "ollama-local"
        ).strip()
        if ollama_base:
            runtime_env_updates["OLLAMA_BASE_URL"] = ollama_base
        if ollama_key:
            runtime_env_updates["OLLAMA_API_KEY"] = ollama_key
    for channel in _CHANNEL_ENV_KEYS:
        for key_name in _CHANNEL_ENV_KEYS.get(channel, []):
            runtime_env_managed_keys.append(key_name)
            if channel in config.enabled_channels:
                channel_secret = str(
                    secrets_map.get(key_name) or env.get(key_name) or existing_runtime_env.get(key_name) or ""
                ).strip()
                if channel_secret:
                    runtime_env_updates[key_name] = channel_secret
    web_env_key = _WEB_ENV_KEYS.get(config.web_search_provider)
    if web_env_key:
        web_secret = str(
            secrets_map.get(web_env_key) or env.get(web_env_key) or existing_runtime_env.get(web_env_key) or ""
        ).strip()
        if web_secret:
            runtime_env_updates[web_env_key] = web_secret
    for skill in discover_openclaw_skills(install_dir):
        skill_keys = [
            key_name
            for key_name in dict.fromkeys([skill.primary_env, *skill.required_env])
            if str(key_name or "").strip()
        ]
        for key_name in skill_keys:
            if key_name not in runtime_env_managed_keys:
                runtime_env_managed_keys.append(key_name)
            skill_env = {}
            raw_skill_state = config.skill_settings.get(skill.key) if isinstance(config.skill_settings, dict) else None
            if isinstance(raw_skill_state, dict):
                skill_env = raw_skill_state.get("env") if isinstance(raw_skill_state.get("env"), dict) else {}
            skill_secret = str(
                secrets_map.get(key_name)
                or env.get(key_name)
                or existing_runtime_env.get(key_name)
                or skill_env.get(key_name)
                or ""
            ).strip()
            if skill_secret:
                runtime_env_updates[key_name] = skill_secret
    previous_runtime_env = runtime_env_path.read_text() if runtime_env_path.exists() else ""
    _sync_env_map(runtime_env_path, runtime_env_updates, runtime_env_managed_keys)
    current_runtime_env = runtime_env_path.read_text() if runtime_env_path.exists() else ""
    auth_profiles_changed = False
    if provider_key:
        auth_profiles_changed = _seed_openclaw_agent_auth_profile(
            install_dir,
            provider=config.primary_provider,
            env_key=provider_key,
            secret_present=bool(runtime_env_updates.get(provider_key)),
        )
    operator_device_changed = _seed_openclaw_armorer_operator_device(install_dir)

    config_path = install_dir / ".openclaw" / "openclaw.json"
    previous_config_text = config_path.read_text() if config_path.exists() else ""
    data = _load_json_dict(config_path)
    gateway = data.setdefault("gateway", {})
    gateway["mode"] = "local"
    auth_cfg = gateway.get("auth")
    if not isinstance(auth_cfg, dict):
        auth_cfg = {}
    auth_cfg["mode"] = "token"
    auth_cfg["token"] = gateway_token
    gateway["auth"] = auth_cfg
    remote_cfg = gateway.get("remote")
    if not isinstance(remote_cfg, dict):
        remote_cfg = {}
    remote_cfg["token"] = gateway_token
    gateway["remote"] = remote_cfg
    control_ui = gateway.setdefault("controlUi", {})
    allowed_origins = list(derive_openclaw_control_ui_origins(install_dir))
    remote_magicdns_name = str(config.remote_magicdns_name or "").strip()
    if config.access_mode == "remote_tailscale" and remote_magicdns_name:
        secure_origin = f"https://{remote_magicdns_name}"
        if secure_origin not in allowed_origins:
            allowed_origins.append(secure_origin)
    control_ui["allowedOrigins"] = allowed_origins
    gateway.pop("trustedProxies", None)

    data.pop("agent", None)
    agents = data.setdefault("agents", {})
    defaults = agents.setdefault("defaults", {})
    defaults["model"] = {"primary": _qualified_model(config.primary_provider, config.default_model)}

    models = data.setdefault("models", {})
    providers = models.setdefault("providers", {})
    if config.primary_provider == "ollama":
        ollama_provider = providers.setdefault("ollama", {})
        ollama_provider["baseUrl"] = _normalize_ollama_runtime_url(
            secrets_map.get("OLLAMA_BASE_URL") or env.get("OLLAMA_BASE_URL") or ""
        )
        ollama_provider["api"] = "ollama"
        ollama_provider["apiKey"] = env.get("OLLAMA_API_KEY", "ollama-local")
        ollama_provider["models"] = [
            {
                "id": config.default_model,
                "name": config.default_model,
            }
        ]

    channels_cfg = data.get("channels")
    if not isinstance(channels_cfg, dict):
        channels_cfg = {}
        data["channels"] = channels_cfg
    managed_channels = set(_CHANNEL_ENV_KEYS.keys())
    selected_channels = set(config.enabled_channels)
    for channel in managed_channels:
        existing_channel_cfg = channels_cfg.get(channel)
        if channel in selected_channels:
            next_channel_cfg = dict(existing_channel_cfg) if isinstance(existing_channel_cfg, dict) else {}
            next_channel_cfg["enabled"] = True
            if channel == "telegram":
                if env.get("TELEGRAM_BOT_TOKEN"):
                    next_channel_cfg["botToken"] = env["TELEGRAM_BOT_TOKEN"]
                if str(config.telegram_channel_mode or "").strip() == _TELEGRAM_CHANNEL_MODE_PROXY_WEBHOOK:
                    public_url = str(config.telegram_public_webhook_url or "").strip()
                    secret_value = str(config.telegram_webhook_secret or "").strip()
                    internal_url = str(config.telegram_internal_webhook_url or "").strip()
                    parsed_internal = urlsplit(internal_url)
                    if public_url:
                        next_channel_cfg["webhookUrl"] = public_url
                    if secret_value:
                        next_channel_cfg["webhookSecret"] = secret_value
                    if parsed_internal.hostname:
                        next_channel_cfg["webhookHost"] = parsed_internal.hostname
                    if parsed_internal.port:
                        next_channel_cfg["webhookPort"] = parsed_internal.port
                    if parsed_internal.path:
                        next_channel_cfg["webhookPath"] = parsed_internal.path
                else:
                    for field_name in ("webhookUrl", "webhookSecret", "webhookHost", "webhookPort", "webhookPath"):
                        next_channel_cfg.pop(field_name, None)
            channels_cfg[channel] = next_channel_cfg
            continue
        if isinstance(existing_channel_cfg, dict):
            next_channel_cfg = dict(existing_channel_cfg)
            next_channel_cfg["enabled"] = False
            channels_cfg[channel] = next_channel_cfg

    skills = data.setdefault("skills", {})
    entries = skills.setdefault("entries", {})
    desired_skill_keys = set(config.enabled_skills) | set(config.skill_settings.keys())
    managed_skill_scope = set(managed_skill_keys or []) | desired_skill_keys
    for skill_key in managed_skill_scope:
        existing_entry = entries.get(skill_key, {}) if isinstance(entries.get(skill_key), dict) else {}
        next_entry = dict(existing_entry)
        next_entry["enabled"] = False
        if skill_key in config.skill_settings:
            desired = config.skill_settings[skill_key]
            next_entry.update(desired)
            next_entry["enabled"] = True
        entries[skill_key] = next_entry

    tools = data.setdefault("tools", {})
    web = tools.setdefault("web", {})
    search = web.setdefault("search", {})
    if config.web_search_provider == "disabled":
        search["enabled"] = False
        search.pop("provider", None)
        search.pop("apiKey", None)
        search.pop("perplexity", None)
        search.pop("gemini", None)
        search.pop("grok", None)
        search.pop("kimi", None)
    else:
        search["enabled"] = True
        search["provider"] = config.web_search_provider
        if config.web_search_provider == "brave" and secrets_map.get("BRAVE_API_KEY"):
            search["apiKey"] = secrets_map["BRAVE_API_KEY"]
        elif config.web_search_provider == "perplexity" and secrets_map.get("PERPLEXITY_API_KEY"):
            search.setdefault("perplexity", {})["apiKey"] = secrets_map["PERPLEXITY_API_KEY"]
        elif config.web_search_provider == "gemini" and secrets_map.get("GEMINI_API_KEY"):
            search.setdefault("gemini", {})["apiKey"] = secrets_map["GEMINI_API_KEY"]
        elif config.web_search_provider == "grok" and secrets_map.get("XAI_API_KEY"):
            search.setdefault("grok", {})["apiKey"] = secrets_map["XAI_API_KEY"]
        elif config.web_search_provider == "kimi":
            kimi_key = secrets_map.get("KIMI_API_KEY") or secrets_map.get("MOONSHOT_API_KEY")
            if kimi_key:
                search.setdefault("kimi", {})["apiKey"] = kimi_key

    data.pop("armorer", None)
    _apply_openclaw_otel_diagnostics(data, install_dir.name)
    _apply_openclaw_minimal_plugin_defaults(data)

    _save_json_dict(config_path, data)
    ensure_openclaw_bootstrap_config(config_path, install_dir)
    current_config_text = config_path.read_text() if config_path.exists() else ""
    compose_changed = _ensure_openclaw_runtime_host_alias(install_dir, config)

    access_issues = _repair_openclaw_runtime_access(install_dir, config_path, runtime_env_path)

    return {
        "app_config_state": asdict(config),
        "managed_files": [
            ".env",
            ".openclaw/.env",
            ".openclaw/openclaw.json",
            ".openclaw/agents/main/agent/auth-profiles.json",
            ".openclaw/identity/device.json",
            ".openclaw/devices/paired.json",
        ],
        "channels_enabled": list(config.enabled_channels),
        "skills_enabled": list(config.enabled_skills),
        "runtime_env_changed": previous_runtime_env != current_runtime_env or auth_profiles_changed or operator_device_changed,
        "bootstrap_config_changed": previous_config_text != current_config_text,
        "compose_changed": compose_changed,
        "runtime_access_issues": access_issues,
    }
