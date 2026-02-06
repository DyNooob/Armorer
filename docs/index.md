# Welcome to Armorer 🛡️

**Armorer** is a secure-by-default installer and runner for Autonomous AI Agents.

It bridges the gap between powerful AI capabilities and system security, ensuring that agents like **OpenClaw** operate within strict, user-defined boundaries.

## Key Features

*   **🛡️ Secure Installer**: Only standard Docker containers are used. No hidden scripts.
*   **🧠 AI Security Architect**: An interactive interview process to determine the least-privilege risk profile for your use case.
*   **🔍 Vulnerability Scanning**: Automatically detects dangerous dependencies (`safety`) and risky code patterns (`bandit`) like RCE or unsafe deserialization.
*   **🔑 Secure Credentials**: Stores API keys in your System Keyring and injects them via Docker Secrets—never exposing them in plain text.
*   **📦 Sandboxing**: Defines strict Network and Filesystem policies (e.g., Read-Only access to specific folders).

## Quick Start

```bash
# Global Install (Recommended)
uv tool install .

# Configure Keys (Securely)
armorer configure

# Install & Secure an Agent
armorer install openclaw
```
