# OpenClaw Knowledge Base

## What is OpenClaw?
OpenClaw is a self-hosted, personal AI agent platform. It is designed to be a private alternative to centralized AI services, allowing users to run powerful agents locally or on their own servers. It typically includes a web-based dashboard, a gateway for secure communication, and a CLI for management.

## Architecture
OpenClaw deployment usually consists of two main components:
1.  **OpenClaw Gateway**: The central hub that manages agent sessions, authentication, and communication between the UI and the agents.
2.  **OpenClaw CLI/App**: The interactive component where the agent logic resides and where users can trigger onboarding or specific tasks.

## Security Risks & Considerations
Deploying OpenClaw (and similar personal AI agents) involves significant security surface areas:

### 1. Remote Code Execution (RCE)
By design, AI agents often have the ability to execute code, run shell commands, or interact with the local filesystem. If the OpenClaw dashboard or gateway is exposed to the internet without proper protection, an attacker could potentially hijack the agent to run malicious commands on the host system.
- **Mitigation**: Always run OpenClaw in a strictly scoped Docker container. Use Armorer's network policies to restrict outbound access.

### 2. Secret Exposure
OpenClaw requires various API keys (e.g., Anthropic, OpenAI) and session tokens (e.g., `CLAUDE_AI_SESSION_KEY`) to function. These are often stored in `.env` files.
- **Mitigation**: Use Armorer's Vault to manage these secrets securely. Monitor `.env` and log files for accidental leakage of these tokens.

### 3. Gateway Token Authentication
The `OPENCLAW_GATEWAY_TOKEN` is critical for securing the connection between the Web UI and the Gateway. If this token is missing or weak, unauthorized users may be able to access your AI sessions.
- **Mitigation**: Ensure a strong, unique token is set in the `.env` file and used in the tokenized dashboard URL.

## Deployment Best Practices

### Docker Configuration
- **Recommended Image**: `alpine/openclaw:latest` is the preferred lightweight image.
- **Daemon Configuration**: 
    - **Do NOT** override the `command` or `entrypoint` for the daemon service. The default entrypoint correctly handles initialization and config loading.
    - Expose port `8080`.
- **CLI Configuration**: 
    - Use the `openclaw` binary as the default entrypoint to ensure ad-hoc commands (like `onboard` or `status`) work immediately.
    - Example:
      ```yaml
      entrypoint: ["openclaw"]
      ```
    - This allows you to run `armorer run openclaw -- onboard` successfully.

### Common Issues & Debugging
1.  **"Pull access denied"**: The `docker-compose.yml` is missing a `build` context or trying to pull a private/non-existent image.
    - *Fix*: Use `alpine/openclaw`.
2.  **Daemon Restarting Loop**: Often caused by an incorrect `command` override in `docker-compose.yml` that conflicts with the image's internal entrypoint script.
    - *Fix*: Remove the `command:` line for the daemon service.
3.  **CLI Exits Immediately**: The CLI container finishes its default command and stops.
    - *Fix*: Use `command: ["sleep infinity"]` to keep it running as a utility service.

## How Armorer Helps
Armorer provides several specialized features to make OpenClaw deployments more secure and manageable:

### 1. Automated Onboarding Detection
Armorer identifies when an OpenClaw installation requires an `onboard` command and provides an interactive menu to trigger it immediately after installation.

### 2. Path & Volume Translation
OpenClaw often requires complex volume mounts for configuration and workspaces. Armorer automatically handles the translation between your host paths and the Docker container's internal paths, preventing mounting errors.

### 3. Real-time Security Monitoring
Armorer's Core service watches OpenClaw's configuration and session files. If a secret is accidentally written to a log file or a configuration is weakened, Armorer will alert you and offer to redact the sensitive information.

### 4. Agentic Troubleshooting
If OpenClaw fails to start (e.g., due to an incompatible Docker image or a missing environment variable), Armorer uses its internal Expert Debugger to analyze the logs and apply fixes to the `docker-compose.yml` automatically.