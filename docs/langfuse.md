# Langfuse Observability (Optional)

Armorer can optionally send traces to [Langfuse](https://langfuse.com) for full observability of every LLM call, tool invocation, latency, and token cost.

## Quick Setup

### 1. Install the extras

```bash
pip install armorer[langfuse]
# or with uv:
uv pip install armorer[langfuse]
```

### 2. Configure via CLI

```bash
armorer config
# → Configure Langfuse
# → Enable/Disable  → toggle ON
# → Set API Keys    → enter public + secret keys
# → Set Base URL    → EU / US / self-hosted
```

### 3. Use Armorer normally

All agent calls are now traced automatically. Open your Langfuse dashboard to see:

- **LLM calls** with input/output, model, tokens, cost
- **Tool usage** including shell commands, file reads/writes
- **Full agent traces** with step-by-step execution breakdown
- **Latency** per step and total

## Configuration Keys

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `LANGFUSE_ENABLED` | Config | `false` | Toggle tracing on/off |
| `LANGFUSE_PUBLIC_KEY` | Vault | — | Project public key from Langfuse |
| `LANGFUSE_SECRET_KEY` | Vault | — | Project secret key from Langfuse |
| `LANGFUSE_BASE_URL` | Config | `https://cloud.langfuse.com` | EU, US, or self-hosted URL |

## Self-Hosted Langfuse

If running your own Langfuse instance, set the base URL to your instance:

```bash
armorer config
# → Configure Langfuse → Set Base URL → Custom / Self-hosted
# Enter: https://langfuse.your-company.com
```

## How It Works

Armorer uses the **Strands SDK's OpenTelemetry** integration. When enabled:

1. `BaseAgent._setup_langfuse()` reads your keys from the vault
2. Sets `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS`
3. Calls `StrandsTelemetry().setup_otlp_exporter()` once per session
4. Each `Agent()` gets `trace_attributes` with session ID and tags

**Zero overhead when disabled** — no imports, no env vars, no network calls.
