"""Provider model catalog helpers for interactive model selection."""

from __future__ import annotations

from typing import Dict, List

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


def get_latest_models(provider: str, cm: ConfigManager) -> List[str]:
    provider_n = str(provider or "").strip().lower()
    if not provider_n:
        return []
    fetched: List[str] = []
    if provider_n == "openai":
        fetched = _fetch_openai_models(cm)
    elif provider_n == "gemini":
        fetched = _fetch_gemini_models(cm)
    elif provider_n == "openrouter":
        fetched = _fetch_openrouter_models()
    elif provider_n == "ollama":
        fetched = _fetch_ollama_models(cm)

    curated = CURATED_MODELS.get(provider_n, [])
    default_model = DEFAULT_MODELS.get(provider_n, "")
    merged = _dedupe_keep_order(fetched + curated + ([default_model] if default_model else []))
    return merged[:20]
