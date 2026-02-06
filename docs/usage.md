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

You can start the installed agent immediately after installation or at any time using:

```bash
armorer run openclaw
```

This command:
1.  Retrieves your API Key from the Secure Keychain.
2.  Injects it into the container via **Docker Secrets**.
3.  Starts the agent with the defined Security Profile constraints.
