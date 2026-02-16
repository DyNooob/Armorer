# Usage Guide

## 1. Configure Providers

Before installing agents, you must configure your AI providers. Armorer stores your API keys securely in your system's keychain.

```bash
armorer configure
```

-   **Interactive Prompts**: You will be asked to select a provider (OpenAI, Anthropic, etc.) and enter your API Key.
-   **Security**: Keys are **never** stored in plain text.

## 2. Install an Agent

Use the `install` command to securely set up an agent.

```bash
armorer install openclaw
```

### The Security Interview
Armorer's **AI Security Architect** will interview you to determine the risk profile:

1.  **Vulnerability Scan**: First, the codebase is scanned for security risks (RCE, unsafe code).
2.  **Interview**: The AI asks about your use case (e.g., "Do you need file access?").
3.  **Profile Selection**:
    -   `SANDBOXED`: No network, no file access.
    -   `SCOPED_READ`/`SCOPED_WRITE`: Access to specific folders only.
    -   `HIGH_RISK`: Full access (Discouraged).

## 3. Run the Agent

Start an installed agent with the `run` command:

```bash
armorer run openclaw
```

### Interactive Mode & Agent Guidance
If the application is a CLI tool, Armorer will ask how you want to run it:
-   **Background**: Runs silently as a server (ideal for persistent gateways).
-   **Interactive CLI**: Drops you directly into the application's shell.

**Agent Guidance**: If you run a CLI app without arguments, Armorer's AI Agent will analyze the help text and offer a menu of common startup commands (e.g., "Run Setup Wizard").

You can also pass arguments directly:
```bash
armorer run openclaw -- onboard
```

## 4. Uninstalling

To remove an agent, its containers, volumes, and files:

```bash
armorer uninstall openclaw
```

This ensures a clean system state by cleaning up Docker resources and local directories.

## 5. Secure Chat & Oversight

Armorer includes a powerful conversational interface that allows you to interact with the **Armorer Core** (the background security service).

```bash
armorer chat
```

Through this chat, you can:
-   **Audit History**: "Check openclaw's history for leaked keys."
-   **Manage Metadata**: "I moved my logs to .hidden_logs, please monitor that folder."
-   **Perform Redactions**: If Armorer finds a secret, it will prompt you via an interactive menu to redact it.

### Sandbox Mode (Optional)
By default, the CLI runs on your host machine for speed. To run the CLI itself inside a Docker container for maximum isolation ("Inception Mode"), use:

```bash
ARMORER_SANDBOX=1 armorer chat
```

## 6. Managing the Core Service

The **Armorer Core** runs in the background to monitor agents and process chat commands.

```bash
# Check if the Core is active
armorer core status

# View internal logs (debugging)
armorer core logs

# Restart/Update the Core
armorer core restart
```

For more details on how the oversight system works, see the [Oversight Hub Documentation](features/oversight.md).

## 7. Messaging Security Controls

If you use Telegram/Signal gateways, configure security controls before production use:

1. Set admin allowlists:
   - `ARMORER_TELEGRAM_ADMIN_USER_IDS`
   - `ARMORER_TELEGRAM_ADMIN_CHAT_IDS`
2. Set a task signing key:
   - `ARMORER_TASK_SIGNING_KEY` (vault secret)
3. Keep confirmations enabled for high-risk actions:
   - `/confirm <token>` flow is required for destructive lifecycle actions.
4. Tune rate limits:
   - `ARMORER_TELEGRAM_RATE_LIMIT_COUNT`
   - `ARMORER_TELEGRAM_RATE_LIMIT_WINDOW_S`

See [Security Baseline](security_baseline.md) for full details and defaults.

### OTEL Monitoring (Default for OpenClaw)

OpenClaw is monitored via OTEL event feeds by default (instead of file tracking).

- Armorer reads runtime events from: `~/.armorer/otel_events/*.jsonl`
- Guard inspection runs on OTEL event payloads in near real-time.
- File tracking is still used for redaction overwrite of runtime files.
- To use full legacy file-first tracking for a specific agent, switch its `monitoring_mode` to `file` in the app registry entry.

For any agent that supports OTLP/HTTP emission, point it to Armorer's local collector endpoint:

```bash
armorer gateway otel setup
```

Default endpoint is `http://127.0.0.1:4318` and collector output is persisted in `~/.armorer/otel_events/`.
