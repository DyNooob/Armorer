# 🛡️ Armorer CLI

**Secure Installer for Agentic Applications**

Armorer is a security-focused CLI tool designed to install and configure AI agents (like OpenClaw) with appropriate sandboxing based on user intent.

## 🚀 Quick Start

### Installation

Ensure you have Python 3.10+ installed.

```bash
# Clone the repository
git clone <repo-url>
cd Armorer

# Install with pip (editable mode recommended for dev)
pip install -e .
```

## ✨ Key Features

-   **AI-Driven Security Interview**: Automatically determines risk profiles based on your use case.
-   **Credential Vault**: Store API keys once in your system keyring and auto-fill them for any agent installation.
-   **Skill Armory**: A centralized library of MCP (Model Context Protocol) servers that can be injected into any agent.
-   **Intelligent Launcher**: Automatic detection of CLI capabilities with guided startup menus.
-   **Clean Uninstallation**: One-command cleanup of containers, volumes, and files.

## 🚀 Quick Start

### Installation

To run `armorer` directly from anywhere, install it as a tool using `uv`:

```bash
uv tool install .
```

Now you can simply run:
```bash
armorer configure
armorer install openclaw
armorer run openclaw
```

## How To Use Armorer

There are three practical ways to operate Armorer.

### 1. Use a Coding Agent Directly Against This Repo

If you are using Codex or Claude Code, they can operate Armorer directly from this repository without going through `armorer chat`.

Repo-local instruction files:

- [AGENTS.md](AGENTS.md)
- [SKILL.md](SKILL.md)

Project-local skill entry points:

- [.codex/skills/armorer/SKILL.md](.codex/skills/armorer/SKILL.md)
- [.claude/skills/armorer/SKILL.md](.claude/skills/armorer/SKILL.md)

These files tell a coding agent how to:

- inspect installed apps
- install and uninstall apps through Armorer
- run apps through Armorer
- use Armorer-managed configuration flows
- inspect jobs, chat logs, and Core behavior
- verify results instead of assuming success

Typical examples:

```bash
uv run armorer list
uv run armorer install openclaw --yes --skip-scan
uv run armorer run openclaw
uv run armorer app configure openclaw
uv run armorer uninstall openclaw --force
```

This is the best option when you want a coding agent to drive the workflow end-to-end from the repo.

### Install The Armorer Skill

If you want Codex or Claude Code to install the Armorer skill rather than just use the repo directly, use the packaged skill bundle here:

- [skills/armorer/SKILL.md](skills/armorer/SKILL.md)

Armorer CLI can install the bundled skill for you:

```bash
uv run armorer skill install --target codex
uv run armorer skill install --target claude
uv run armorer skill install --target all
uv run armorer skill install --target all --scope project
```

Codex:

- install the root skill or the packaged bundle from this repository
- if using Codex's installer flow, prefer the `skills/armorer` path
- restart Codex after installation

Claude Code:

- project-local usage is available immediately through `.claude/skills/armorer`
- plugin packaging is provided at [.claude-plugin/plugin.json](.claude-plugin/plugin.json)
- the Claude plugin exposes the bundled skill from `skills/armorer`

This split keeps the repository usable in three modes:

- direct repo-local guidance through `AGENTS.md` and `SKILL.md`
- installable skill bundle through `skills/armorer`
- Claude plugin packaging through `.claude-plugin`

### 2. Use Armorer Chat

Armorer also provides a conversational TUI:

```bash
uv run armorer chat
```

Use this when you want Armorer Core to:

- guide installs and setup
- answer questions while work is in progress
- track long-running jobs
- help inspect status, config, and logs

This is useful for interactive operator workflows.

### 3. Use the CLI Directly

You can also skip chat entirely and run the commands yourself:

```bash
uv run armorer list
uv run armorer install openclaw
uv run armorer run openclaw
uv run armorer app configure openclaw
uv run armorer uninstall openclaw --force
```

This is the most direct option when you already know what action you want.

### Example Workflow

1.  **Launch**: Run `armorer`
2.  **Interview**: The AI Security Architect will determine a **Risk Profile**.
3.  **Install**: Armorer clones the repo and searches Docker Hub for the best official images.
4.  **Configure**: API keys are auto-filled from your **Credential Vault**.
5.  **Inject**: Add a skill from the **Armory** (e.g., `armorer inject openclaw brave-search`).
6.  **Run**: Launch the app with guided startup assistance.


## 🛠️ Development

- **Run Verification**: `python3 verify_armorer.py`
- **Source Code**: `src/armorer/`

## 🧠 Knowledge Base

Armorer ships with built-in domain knowledge that informs its autonomous debugging and deployment decisions. Knowledge files cover Docker best practices, troubleshooting patterns, security, networking, databases, Dockerfile patterns, ARM/multi-architecture support, healthchecks, and a structured error-to-fix dictionary.

### User-Contributed Knowledge
Drop custom `.md` files into `~/.armorer/knowledge/` to extend the knowledge base. These files are automatically loaded alongside the built-in topics.

### Learned Fixes
When Armorer successfully repairs a deployment, it saves the error pattern and fix to `~/.armorer/knowledge/learned_fixes.md` for future reference.

## 🔧 Agentic Debugging

Armorer's repair agent uses multiple tools autonomously:
-   **Shell & File I/O** — inspect containers, edit compose files, create missing configs
-   **Knowledge Base** — search and retrieve Docker best practices and error patterns
-   **Google Grounding Search** — research unfamiliar errors with cited web results
-   **Paginated Log Reader** — navigate error logs in batches instead of truncated snippets

## 📊 Langfuse Observability (Optional)

Trace every LLM call, tool invocation, and agent decision in [Langfuse](https://langfuse.com). Install the optional extras and configure via the CLI:

```bash
pip install armorer[langfuse]
armorer config  # → Configure Model/Provider/Langfuse
```

### 🦙 Ollama Support (Local LLMs)
Armorer supports local LLMs via Ollama. 
1. Run `armorer config`
2. Select **Change Model** -> **ollama**
3. Enter your model name (e.g., `llama3.2`) and local base URL.


See [docs/langfuse.md](docs/langfuse.md) for full setup details.
