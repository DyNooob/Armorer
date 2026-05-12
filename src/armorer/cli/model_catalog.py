"""Provider model catalog helpers for interactive model selection."""

from __future__ import annotations

from typing import Dict, List
from urllib.parse import urljoin

import httpx

from armorer.config import ConfigManager

CUSTOM_MODEL_CHOICE = "Enter custom model ID..."

DEFAULT_MODELS: Dict[str, str] = {
    "openai": "gpt-5.4",
    "openai-codex": "gpt-5.4",
    "anthropic": "claude-sonnet-4-6",
    "gemini": "gemini-2.5-flash",
    "google": "gemini-3.1-pro-preview",
    "bedrock": "anthropic.claude-sonnet-4-6",
    "amazon-bedrock": "anthropic.claude-sonnet-4-6",
    "anthropic-vertex": "claude-sonnet-4-6",
    "google-vertex": "claude-sonnet-4-6",
    "github-copilot": "gpt-4o",
    "openrouter": "openai/gpt-5.4",
    "ollama": "llama3.1",
    "groq": "llama-3.3-70b-versatile",
    "xai": "grok-4",
    "mistral": "mistral-large-latest",
    "together": "moonshotai/Kimi-K2.5",
    "cerebras": "llama-3.3-70b",
    "perplexity": "sonar",
    "huggingface": "deepseek-ai/DeepSeek-R1",
    "nvidia": "nvidia/nemotron-3-super-120b-a12b",
    "qwen": "qwen3.5-plus",
    "alibaba": "qwen3.5-plus",
    "modelstudio": "qwen3.5-plus",
    "qianfan": "deepseek-v3.2",
    "volcengine": "doubao-seed-1-8-251228",
    "byteplus": "seed-1-8-251228",
    "venice": "kimi-k2-5",
    "sglang": "local",
    "vllm": "local",
    "lmstudio": "qwen/qwen3.5-9b",
    "zai": "glm-5.1",
    "moonshot": "kimi-k2.5",
    "kimi": "kimi-code",
    "kimi-coding": "kimi-code",
    "deepseek": "deepseek-chat",
    "chutes": "zai-org/GLM-4.7-TEE",
    "arcee": "trinity-large-thinking",
    "fireworks": "accounts/fireworks/routers/kimi-k2p5-turbo",
    "litellm": "claude-opus-4-6",
    "vercel-ai-gateway": "anthropic/claude-opus-4.6",
    "cloudflare-ai-gateway": "claude-sonnet-4-5",
    "kilocode": "kilo/auto",
    "minimax": "MiniMax-M2.7",
    "xiaomi": "mimo-v2-flash",
    "synthetic": "hf:MiniMaxAI/MiniMax-M2.5",
    "microsoft-foundry": "gpt-4.1",
    "opencode": "kimi-k2.5",
    "opencode-go": "kimi-k2.5",
    "stepfun": "step-3",
    "stepfun-plan": "step-3",
    "custom": "",
}

CURATED_MODELS: Dict[str, List[str]] = {
    "openai": ["gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-5", "gpt-4.1"],
    "openai-codex": ["gpt-5.4", "gpt-5.4-mini", "gpt-5", "gpt-4.1"],
    "anthropic": [
        "claude-opus-4-6",
        "claude-sonnet-4-6",
        "claude-haiku-4-5",
        "claude-haiku-4-5-20251001",
    ],
    "gemini": [
        "gemini-3.1-pro-preview",
        "gemini-3-flash-preview",
        "gemini-3.1-flash-lite-preview",
        "gemini-2.5-pro",
        "gemini-2.5-flash",
        "gemini-2.5-flash-lite",
    ],
    "google": [
        "gemini-3.1-pro-preview",
        "gemini-3-flash-preview",
        "gemini-3.1-flash-lite-preview",
        "gemini-2.5-pro",
        "gemini-2.5-flash",
    ],
    "bedrock": [
        "anthropic.claude-opus-4-6-v1",
        "anthropic.claude-sonnet-4-6",
        "anthropic.claude-haiku-4-5-20251001-v1:0",
        "us.anthropic.claude-sonnet-4-20250514-v1:0",
    ],
    "amazon-bedrock": [
        "anthropic.claude-opus-4-6-v1",
        "anthropic.claude-sonnet-4-6",
        "anthropic.claude-haiku-4-5-20251001-v1:0",
        "us.anthropic.claude-sonnet-4-20250514-v1:0",
    ],
    "anthropic-vertex": ["claude-opus-4-6", "claude-sonnet-4-6"],
    "google-vertex": ["claude-opus-4-6", "claude-sonnet-4-6", "gemini-2.5-pro", "gemini-2.5-flash"],
    "github-copilot": ["gpt-4o", "gpt-5.4", "gpt-5.4-mini", "claude-sonnet-4-6"],
    "openrouter": [
        "openai/gpt-5.4",
        "openai/gpt-5.4-mini",
        "anthropic/claude-sonnet-4-6",
        "google/gemini-2.5-pro",
        "qwen/qwen-2.5-coder-32b-instruct",
    ],
    "ollama": ["llama3.1", "qwen2.5-coder:32b", "mistral", "phi4", "gemma3"],
    "groq": ["llama-3.3-70b-versatile", "openai/gpt-oss-120b", "qwen/qwen3-32b"],
    "xai": ["grok-4", "grok-3", "grok-3-fast", "grok-3-mini", "grok-3-mini-fast"],
    "mistral": ["mistral-large-latest", "mistral-medium-latest", "codestral-latest", "ministral-8b-latest"],
    "together": [
        "moonshotai/Kimi-K2.5",
        "zai-org/GLM-4.7",
        "meta-llama/Llama-3.3-70B-Instruct-Turbo",
        "deepseek-ai/DeepSeek-V3.1",
        "deepseek-ai/DeepSeek-R1",
    ],
    "cerebras": ["llama-3.3-70b", "qwen-3-32b", "llama3.1-8b"],
    "perplexity": ["sonar", "sonar-pro", "sonar-reasoning", "sonar-reasoning-pro"],
    "huggingface": [
        "deepseek-ai/DeepSeek-R1",
        "deepseek-ai/DeepSeek-V3.1",
        "meta-llama/Llama-3.3-70B-Instruct-Turbo",
        "openai/gpt-oss-120b",
    ],
    "nvidia": ["nvidia/nemotron-3-super-120b-a12b", "meta/llama-3.1-70b-instruct"],
    "qwen": ["qwen3.5-plus", "qwen3-max-2026-01-23", "qwen3-coder-next", "qwen3-coder-plus"],
    "alibaba": ["qwen3.5-plus", "qwen3-max-2026-01-23", "qwen3-coder-plus"],
    "modelstudio": ["qwen3.5-plus", "qwen3-max-2026-01-23", "qwen3-coder-next", "qwen3-coder-plus"],
    "qianfan": ["deepseek-v3.2", "ernie-5.0-thinking-preview"],
    "volcengine": ["doubao-seed-1-8-251228", "doubao-seed-code-preview-251028", "deepseek-v3-2-251201", "ark-code-latest"],
    "byteplus": ["seed-1-8-251228", "ark-code-latest"],
    "venice": [
        "kimi-k2-5",
        "llama-3.3-70b",
        "qwen3-235b-a22b-thinking-2507",
        "qwen3-coder-480b-a35b-instruct",
    ],
    "sglang": ["local", "default"],
    "vllm": ["local", "default"],
    "lmstudio": ["qwen/qwen3.5-9b", "local", "default"],
    "zai": ["glm-5.1", "glm-5", "glm-5-turbo", "glm-4.7", "glm-4.6"],
    "moonshot": ["kimi-k2.5", "kimi-latest", "moonshot-v1-128k"],
    "kimi": ["kimi-code", "kimi-k2.5"],
    "kimi-coding": ["kimi-code", "kimi-k2.5"],
    "deepseek": ["deepseek-chat", "deepseek-reasoner"],
    "chutes": [
        "zai-org/GLM-4.7-TEE",
        "Qwen/Qwen3-32B",
        "deepseek-ai/DeepSeek-V3-0324-TEE",
        "Qwen/Qwen3-235B-A22B-Instruct-2507-TEE",
    ],
    "arcee": ["trinity-large-thinking", "trinity-large-preview", "trinity-mini"],
    "fireworks": ["accounts/fireworks/routers/kimi-k2p5-turbo"],
    "litellm": ["claude-opus-4-6", "claude-sonnet-4-6", "gpt-5.4"],
    "vercel-ai-gateway": ["anthropic/claude-opus-4.6", "openai/gpt-5.4", "openai/gpt-5.4-pro"],
    "cloudflare-ai-gateway": ["claude-sonnet-4-5", "openai/gpt-5.4"],
    "kilocode": ["kilo/auto", "anthropic/claude-sonnet-4"],
    "minimax": ["MiniMax-M2.7", "MiniMax-Text-01", "MiniMax-VL-01"],
    "xiaomi": ["mimo-v2-flash", "mimo-v2-pro", "mimo-v2-omni"],
    "synthetic": [
        "hf:MiniMaxAI/MiniMax-M2.5",
        "hf:moonshotai/Kimi-K2-Thinking",
        "hf:zai-org/GLM-4.7",
        "hf:deepseek-ai/DeepSeek-R1-0528",
    ],
    "microsoft-foundry": ["gpt-4.1", "gpt-4o"],
    "opencode": ["kimi-k2.5"],
    "opencode-go": ["kimi-k2.5"],
    "stepfun": ["step-3", "step-2-16k", "step-2-mini"],
    "stepfun-plan": ["step-3", "step-2-16k", "step-2-mini"],
    "custom": [],
}


def _dedupe_keep_order(values: List[str]) -> List[str]:
    out: List[str] = []
    seen = set()
    for raw in values:
        value = str(raw or "").strip()
        if not value or value in seen:
            continue
        seen.add(value)
        out.append(value)
    return out


def _safe_get_json(url: str, headers: Dict[str, str] | None = None) -> Dict:
    try:
        resp = httpx.get(url, headers=headers or {}, timeout=6.0)
        resp.raise_for_status()
        data = resp.json()
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _probe_url(url: str, headers: Dict[str, str]) -> str:
    """Return an empty string on success, or a concise user-facing error."""
    try:
        resp = httpx.get(url, headers=headers, timeout=8.0)
    except httpx.ConnectError:
        return f"Cannot reach {url} - check network or endpoint URL."
    except httpx.TimeoutException:
        return f"Request to {url} timed out."
    except Exception as exc:
        return str(exc)
    if resp.status_code == 401:
        return "API key rejected (401 Unauthorized) - check the credential."
    if resp.status_code == 403:
        return "Access denied (403 Forbidden) - the API key may lack required permissions."
    if resp.status_code == 404:
        return f"Endpoint not found (404) - {url}"
    if resp.status_code >= 400:
        try:
            body = resp.json()
            msg = body.get("error", {}).get("message") or body.get("message") or body.get("detail") or ""
        except Exception:
            msg = resp.text[:200]
        return f"Provider returned {resp.status_code}: {msg}" if msg else f"Provider returned HTTP {resp.status_code}."
    return ""


def _probe_custom_inference(url: str, headers: Dict[str, str], model: str) -> str:
    try:
        resp = httpx.post(
            url,
            headers={**headers, "Content-Type": "application/json"},
            json={"model": model, "max_tokens": 1, "messages": [{"role": "user", "content": "Say ok."}]},
            timeout=12.0,
        )
    except httpx.ConnectError:
        return f"Cannot reach {url} - check network or endpoint URL."
    except httpx.TimeoutException:
        return f"Request to {url} timed out."
    except Exception as exc:
        return str(exc)
    if resp.status_code == 401:
        return "API key rejected (401 Unauthorized) - check the credential."
    if resp.status_code == 403:
        return "Access denied (403 Forbidden) - the API key may lack required permissions."
    if resp.status_code == 404:
        return f"Endpoint not found (404) - {url}"
    if resp.status_code >= 400:
        try:
            body = resp.json()
            msg = body.get("error", {}).get("message") or body.get("message") or body.get("detail") or ""
        except Exception:
            msg = resp.text[:200]
        return f"Provider returned {resp.status_code}: {msg}" if msg else f"Provider returned HTTP {resp.status_code}."
    return ""


def _normalize_custom_base_url(value: str) -> str:
    base = str(value or "").strip()
    if not base:
        return ""
    return base.rstrip("/") + "/"


def _custom_models_url(base_url: str) -> str:
    return urljoin(_normalize_custom_base_url(base_url), "models")


def _custom_chat_url(base_url: str, api_format: str) -> str:
    suffix = "messages" if str(api_format or "").strip().lower() == "anthropic" else "chat/completions"
    return urljoin(_normalize_custom_base_url(base_url), suffix)


def verify_provider_connection(
    provider: str,
    model: str,
    cm: ConfigManager,
    api_key: str = "",
    *,
    base_url: str = "",
    api_format: str = "",
) -> Dict[str, str]:
    """Return {"ok": "true"/"false", "message": str} for settings UI verification."""
    p = str(provider or "").strip().lower()
    m = str(model or "").strip()

    def _result(ok: bool, message: str) -> Dict[str, str]:
        return {"ok": "true" if ok else "false", "message": message}

    if p == "ollama":
        base = str(api_key or cm.get_key("OLLAMA_BASE_URL") or "http://localhost:11434").strip().rstrip("/")
        if base.endswith("/v1"):
            base = base[:-3]
        err = _probe_url(f"{base}/api/tags", {})
        if err:
            return _result(False, err)
        return _result(True, f"Ollama reachable at {base}.")

    if p == "custom":
        fmt = str(api_format or cm.get_key("CUSTOM_LLM_API_FORMAT") or "openai").strip().lower()
        if fmt not in {"openai", "anthropic"}:
            return _result(False, "Custom provider API compatibility must be 'openai' or 'anthropic'.")
        base = str(base_url or cm.get_key("CUSTOM_LLM_BASE_URL") or "").strip()
        if not base:
            return _result(False, "CUSTOM_LLM_BASE_URL is not configured.")
        key = api_key or cm.find_vault_key("CUSTOM_LLM_API_KEY") or cm.get_key("CUSTOM_LLM_API_KEY") or ""
        if not key:
            return _result(False, "CUSTOM_LLM_API_KEY is not configured.")
        headers = (
            {"x-api-key": key, "anthropic-version": "2023-06-01"}
            if fmt == "anthropic"
            else {"Authorization": f"Bearer {key}"}
        )
        err = _probe_url(_custom_models_url(base), headers)
        if err and "Endpoint not found (404)" in err and m:
            err = _probe_custom_inference(_custom_chat_url(base, fmt), headers, m)
        if err:
            return _result(False, err)
        return _result(True, f"Connection to custom {fmt}-compatible endpoint OK - API key accepted.")

    key_map = {
        "openai": ("OPENAI_API_KEY", "https://api.openai.com/v1/models"),
        "openai-codex": ("OPENAI_API_KEY", "https://api.openai.com/v1/models"),
        "anthropic": ("ANTHROPIC_API_KEY", "https://api.anthropic.com/v1/models"),
        "gemini": ("GEMINI_API_KEY", None),
        "google": ("GEMINI_API_KEY", None),
        "openrouter": ("OPENROUTER_API_KEY", "https://openrouter.ai/api/v1/credits"),
        "groq": ("GROQ_API_KEY", "https://api.groq.com/openai/v1/models"),
        "xai": ("XAI_API_KEY", "https://api.x.ai/v1/models"),
        "mistral": ("MISTRAL_API_KEY", "https://api.mistral.ai/v1/models"),
        "together": ("TOGETHER_API_KEY", "https://api.together.xyz/v1/models"),
        "cerebras": ("CEREBRAS_API_KEY", "https://api.cerebras.ai/v1/models"),
        "minimax": ("MINIMAX_API_KEY", "https://api.minimax.io/v1/models"),
        "xiaomi": ("XIAOMI_API_KEY", "https://api.xiaomi.com/v1/models"),
        "bedrock": ("BEDROCK_API_KEY", None),
    }

    if p not in key_map:
        return _result(False, f"Verification not supported for provider '{p}'.")

    env_key, url = key_map[p]
    if p == "bedrock":
        return _result(False, "Bedrock uses AWS credentials - verify via AWS CLI or IAM console.")

    key = api_key or cm.find_vault_key(env_key) or cm.get_key(env_key) or ""
    if not key:
        return _result(False, f"{env_key} is not configured.")

    if p in {"gemini", "google"}:
        err = _probe_url(f"https://generativelanguage.googleapis.com/v1beta/models?key={key}", {})
        if err:
            return _result(False, err)
        return _result(True, "Gemini API key accepted.")

    headers = {"Authorization": f"Bearer {key}"}
    if p == "anthropic":
        headers = {"x-api-key": key, "anthropic-version": "2023-06-01"}

    assert url is not None
    err = _probe_url(url, headers)
    if err:
        return _result(False, err)

    return _result(True, f"Connection to {p} OK - API key accepted.")


def _fetch_openai_models(cm: ConfigManager) -> List[str]:
    key = (cm.find_vault_key("OPENAI_API_KEY") or "").strip()
    if not key:
        return []
    data = _safe_get_json(
        "https://api.openai.com/v1/models",
        headers={"Authorization": f"Bearer {key}"},
    )
    items = data.get("data") or []
    return [it.get("id", "") for it in items if isinstance(it, dict)]


def _fetch_gemini_models(cm: ConfigManager) -> List[str]:
    key = (cm.find_vault_key("GEMINI_API_KEY") or "").strip()
    if not key:
        return []
    data = _safe_get_json(f"https://generativelanguage.googleapis.com/v1beta/models?key={key}")
    out: List[str] = []
    for item in data.get("models") or []:
        if not isinstance(item, dict):
            continue
        raw_name = str(item.get("name") or "").strip()
        if not raw_name:
            continue
        out.append(raw_name.split("/", 1)[-1])
    return out


def _fetch_openrouter_models() -> List[str]:
    data = _safe_get_json("https://openrouter.ai/api/v1/models")
    items = data.get("data") or []
    return [it.get("id", "") for it in items if isinstance(it, dict)]


def _fetch_ollama_models(cm: ConfigManager) -> List[str]:
    base = (cm.get_key("OLLAMA_BASE_URL") or "http://localhost:11434/v1/").strip()
    root = base.rstrip("/")
    if root.endswith("/v1"):
        root = root[:-3]
    tags_data = _safe_get_json(f"{root}/api/tags")
    out = [it.get("name", "") for it in (tags_data.get("models") or []) if isinstance(it, dict)]
    if out:
        return out

    models_data = _safe_get_json(f"{base.rstrip('/')}/models")
    return [it.get("id", "") for it in (models_data.get("data") or []) if isinstance(it, dict)]


def _fetch_openai_compat_models(url: str, key: str) -> List[str]:
    data = _safe_get_json(url, headers={"Authorization": f"Bearer {key}"})
    return [it.get("id", "") for it in (data.get("data") or []) if isinstance(it, dict)]


def _fetch_anthropic_models(cm: ConfigManager) -> List[str]:
    key = (cm.find_vault_key("ANTHROPIC_API_KEY") or "").strip()
    if not key:
        return []
    data = _safe_get_json(
        "https://api.anthropic.com/v1/models",
        headers={"x-api-key": key, "anthropic-version": "2023-06-01"},
    )
    return [it.get("id", "") for it in (data.get("data") or []) if isinstance(it, dict)]


def _fetch_groq_models(cm: ConfigManager) -> List[str]:
    key = (cm.find_vault_key("GROQ_API_KEY") or "").strip()
    if not key:
        return []
    return _fetch_openai_compat_models("https://api.groq.com/openai/v1/models", key)


def _fetch_xai_models(cm: ConfigManager) -> List[str]:
    key = (cm.find_vault_key("XAI_API_KEY") or "").strip()
    if not key:
        return []
    return _fetch_openai_compat_models("https://api.x.ai/v1/models", key)


def _fetch_mistral_models(cm: ConfigManager) -> List[str]:
    key = (cm.find_vault_key("MISTRAL_API_KEY") or "").strip()
    if not key:
        return []
    data = _safe_get_json("https://api.mistral.ai/v1/models", headers={"Authorization": f"Bearer {key}"})
    return [it.get("id", "") for it in (data.get("data") or []) if isinstance(it, dict)]


def _fetch_together_models(cm: ConfigManager) -> List[str]:
    key = (cm.find_vault_key("TOGETHER_API_KEY") or "").strip()
    if not key:
        return []
    return _fetch_openai_compat_models("https://api.together.xyz/v1/models", key)


def _fetch_cerebras_models(cm: ConfigManager) -> List[str]:
    key = (cm.find_vault_key("CEREBRAS_API_KEY") or "").strip()
    if not key:
        return []
    return _fetch_openai_compat_models("https://api.cerebras.ai/v1/models", key)


def _fetch_minimax_models(cm: ConfigManager) -> List[str]:
    key = (cm.find_vault_key("MINIMAX_API_KEY") or "").strip()
    if not key:
        return []
    return _fetch_openai_compat_models("https://api.minimax.io/v1/models", key)


def _fetch_custom_models(cm: ConfigManager) -> List[str]:
    base = str(cm.get_key("CUSTOM_LLM_BASE_URL") or "").strip()
    if not base:
        return []
    key = (cm.find_vault_key("CUSTOM_LLM_API_KEY") or cm.get_key("CUSTOM_LLM_API_KEY") or "").strip()
    if not key:
        return []
    api_format = str(cm.get_key("CUSTOM_LLM_API_FORMAT") or "openai").strip().lower()
    if api_format == "anthropic":
        data = _safe_get_json(
            _custom_models_url(base),
            headers={"x-api-key": key, "anthropic-version": "2023-06-01"},
        )
        return [it.get("id", "") for it in (data.get("data") or []) if isinstance(it, dict)]
    return _fetch_openai_compat_models(_custom_models_url(base), key)


def get_latest_models(provider: str, cm: ConfigManager) -> List[str]:
    provider_n = str(provider or "").strip().lower()
    if not provider_n:
        return []
    fetched: List[str] = []
    if provider_n in {"openai", "openai-codex"}:
        fetched = _fetch_openai_models(cm)
    elif provider_n == "anthropic":
        fetched = _fetch_anthropic_models(cm)
    elif provider_n == "gemini":
        fetched = _fetch_gemini_models(cm)
    elif provider_n == "openrouter":
        fetched = _fetch_openrouter_models()
    elif provider_n == "ollama":
        fetched = _fetch_ollama_models(cm)
    elif provider_n == "groq":
        fetched = _fetch_groq_models(cm)
    elif provider_n == "xai":
        fetched = _fetch_xai_models(cm)
    elif provider_n == "mistral":
        fetched = _fetch_mistral_models(cm)
    elif provider_n == "together":
        fetched = _fetch_together_models(cm)
    elif provider_n == "cerebras":
        fetched = _fetch_cerebras_models(cm)
    elif provider_n == "minimax":
        fetched = _fetch_minimax_models(cm)
    elif provider_n == "custom":
        fetched = _fetch_custom_models(cm)

    curated = CURATED_MODELS.get(provider_n, [])
    default_model = DEFAULT_MODELS.get(provider_n, "")
    merged = _dedupe_keep_order(fetched + curated + ([default_model] if default_model else []))
    return merged[:20]
