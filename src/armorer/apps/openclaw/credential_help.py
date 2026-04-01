from typing import Dict


CREDENTIAL_HELP: Dict[str, Dict[str, str]] = {
    "OPENAI_API_KEY": {
        "title": "OpenAI API Key",
        "summary": "Create an API key in your OpenAI platform account, then paste the key value here.",
        "where": "OpenAI platform console -> API keys.",
    },
    "ANTHROPIC_API_KEY": {
        "title": "Anthropic API Key",
        "summary": "Create a key in the Anthropic console for the workspace you want OpenClaw to use.",
        "where": "Anthropic Console -> API Keys.",
    },
    "GEMINI_API_KEY": {
        "title": "Google Gemini API Key",
        "summary": "Create an API key in Google AI Studio and paste the generated key here.",
        "where": "Google AI Studio -> Get API key.",
    },
    "OPENROUTER_API_KEY": {
        "title": "OpenRouter API Key",
        "summary": "Create a key in OpenRouter and use that key to access routed models.",
        "where": "OpenRouter dashboard -> Keys.",
    },
    "GROQ_API_KEY": {
        "title": "Groq API Key",
        "summary": "Create a Groq API key and paste it here to use Groq-hosted models.",
        "where": "Groq console -> API Keys.",
    },
    "MISTRAL_API_KEY": {
        "title": "Mistral API Key",
        "summary": "Create a Mistral API key for the workspace you want OpenClaw to use.",
        "where": "Mistral console -> API keys.",
    },
    "TOGETHER_API_KEY": {
        "title": "Together API Key",
        "summary": "Create a Together API key to use Together-hosted model endpoints.",
        "where": "Together dashboard -> API Keys.",
    },
    "CEREBRAS_API_KEY": {
        "title": "Cerebras API Key",
        "summary": "Create a Cerebras API key for Cerebras-hosted model inference.",
        "where": "Cerebras cloud console -> API keys.",
    },
    "OLLAMA_BASE_URL": {
        "title": "Ollama Base URL",
        "summary": "Use the native Ollama base URL that OpenClaw should call. OpenClaw expects the upstream Ollama endpoint, not an OpenAI-compatible /v1 suffix.",
        "where": "Typical local value: http://localhost:11434",
    },
    "VLLM_API_KEY": {
        "title": "vLLM API Key",
        "summary": "Set the token OpenClaw should send to your vLLM server. If your self-hosted vLLM endpoint does not enforce auth, any non-empty value is fine for discovery.",
        "where": "Use the token configured on your vLLM gateway, or a placeholder value if the endpoint is intentionally unauthenticated.",
    },
    "AI_GATEWAY_API_KEY": {
        "title": "Vercel AI Gateway API Key",
        "summary": "Create or reuse an AI Gateway key for requests routed through Vercel AI Gateway.",
        "where": "Vercel dashboard -> AI Gateway -> API Keys.",
    },
    "CLOUDFLARE_AI_GATEWAY_API_KEY": {
        "title": "Cloudflare AI Gateway API Key",
        "summary": "Use the upstream provider key that Cloudflare AI Gateway should forward on requests.",
        "where": "For Anthropic-backed gateways, use your Anthropic API key together with the Cloudflare gateway settings.",
    },
    "KILOCODE_API_KEY": {
        "title": "Kilo Gateway API Key",
        "summary": "Create a Kilo Gateway API key for routed model access.",
        "where": "Kilo Gateway dashboard.",
    },
    "MINIMAX_API_KEY": {
        "title": "MiniMax API Key",
        "summary": "Create a MiniMax API key for MiniMax-hosted model access.",
        "where": "MiniMax console -> API keys.",
    },
    "XIAOMI_API_KEY": {
        "title": "Xiaomi MiMo API Key",
        "summary": "Create a Xiaomi MiMo API key for Xiaomi-hosted model access.",
        "where": "Xiaomi MiMo console or account settings.",
    },
    "TELEGRAM_BOT_TOKEN": {
        "title": "Telegram Bot Token",
        "summary": "Create a bot with BotFather, then copy the HTTP API token it returns.",
        "where": "Telegram chat with BotFather -> /newbot.",
    },
    "DISCORD_BOT_TOKEN": {
        "title": "Discord Bot Token",
        "summary": "Create an application and bot in the Discord developer portal, then copy the bot token.",
        "where": "Discord Developer Portal -> Applications -> Bot.",
    },
    "SLACK_BOT_TOKEN": {
        "title": "Slack Bot Token",
        "summary": "Create or edit a Slack app, install it to your workspace, then copy the bot token.",
        "where": "Slack API -> Your Apps -> OAuth & Permissions.",
    },
    "SLACK_APP_TOKEN": {
        "title": "Slack App Token",
        "summary": "Enable Socket Mode for your Slack app and generate an app-level token.",
        "where": "Slack API -> Your Apps -> Basic Information / Socket Mode.",
    },
    "BRAVE_API_KEY": {
        "title": "Brave Search API Key",
        "summary": "Create a Brave Search API key if you want the Brave web-search skill to work.",
        "where": "Brave Search API dashboard.",
    },
    "PERPLEXITY_API_KEY": {
        "title": "Perplexity API Key",
        "summary": "Create a Perplexity API key if you want OpenClaw web search to use Perplexity.",
        "where": "Perplexity account settings -> API.",
    },
    "XAI_API_KEY": {
        "title": "xAI API Key",
        "summary": "Create an xAI API key if you want OpenClaw web search to use Grok.",
        "where": "xAI console -> API keys.",
    },
    "KIMI_API_KEY": {
        "title": "Kimi API Key",
        "summary": "Create a Moonshot API key if you want OpenClaw web search to use Kimi.",
        "where": "Moonshot AI console -> API keys.",
    },
    "MOONSHOT_API_KEY": {
        "title": "Moonshot API Key",
        "summary": "Create a Moonshot API key for the Moonshot API provider (`moonshot/...`).",
        "where": "Moonshot AI console -> API keys.",
    },
    "HUGGINGFACE_HUB_TOKEN": {
        "title": "Hugging Face Token",
        "summary": "Create a fine-grained Hugging Face token with Inference Provider access. OpenClaw also accepts the same value via HF_TOKEN.",
        "where": "Hugging Face account settings -> Tokens.",
    },
    "NVIDIA_API_KEY": {
        "title": "NVIDIA API Key",
        "summary": "Create an NVIDIA API key for NVIDIA-hosted model endpoints.",
        "where": "NVIDIA API catalog / NIM settings.",
    },
    "QIANFAN_API_KEY": {
        "title": "Qianfan API Key",
        "summary": "Create a Qianfan API key for Baidu Qianfan-hosted models.",
        "where": "Baidu Qianfan console -> API keys.",
    },
    "VOLCANO_ENGINE_API_KEY": {
        "title": "Volcengine API Key",
        "summary": "Create a Volcengine (Doubao) API key for Volcengine-hosted models.",
        "where": "Volcengine console -> API keys.",
    },
    "BYTEPLUS_API_KEY": {
        "title": "BytePlus API Key",
        "summary": "Create a BytePlus API key for BytePlus-hosted model access.",
        "where": "BytePlus ModelArk console -> API keys.",
    },
    "VENICE_API_KEY": {
        "title": "Venice API Key",
        "summary": "Create a Venice API key for Venice-hosted model access.",
        "where": "Venice dashboard -> API keys.",
    },
    "SGLANG_API_KEY": {
        "title": "SGLang API Key",
        "summary": "Set the token OpenClaw should send to your SGLang server. If your self-hosted endpoint does not enforce auth, any non-empty value is fine for discovery.",
        "where": "Use the token configured on your SGLang gateway, or a placeholder value if the endpoint is intentionally unauthenticated.",
    },
    "ZAI_API_KEY": {
        "title": "Z.AI API Key",
        "summary": "Create a Z.AI API key for GLM / Z.AI-hosted model access.",
        "where": "Z.AI console -> API keys.",
    },
    "MODELSTUDIO_API_KEY": {
        "title": "Model Studio API Key",
        "summary": "Create a Qwen / Model Studio API key for Model Studio-hosted model access.",
        "where": "Alibaba Cloud Model Studio console -> API keys.",
    },
    "SYNTHETIC_API_KEY": {
        "title": "Synthetic API Key",
        "summary": "Create a Synthetic API key for Synthetic-hosted model access.",
        "where": "Synthetic dashboard -> API keys.",
    },
    "LITELLM_API_KEY": {
        "title": "LiteLLM Virtual Key",
        "summary": "Use the LiteLLM virtual key or proxy token configured on your LiteLLM gateway.",
        "where": "LiteLLM proxy settings or dashboard.",
    },
}
