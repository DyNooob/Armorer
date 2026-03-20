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
-   **Chat-Owned OpenClaw Setup**: Install and configure OpenClaw from Armorer chat/TUI with continuous progress, Telegram API verification, optional Armory skill injection, and final `armorer run openclaw status` validation.
-   **Clean Uninstallation**: One-command cleanup of containers, volumes, and files.

## 🚀 Quick Start

### Installation

To run `armorer` directly from anywhere, install it with `pip`:

```bash
# From PyPI
pip install armorer
```

Now you can simply run:
```bash
armorer config
armorer install openclaw
armorer run openclaw
armorer-redteam run --target openclaw
```

On first launch, Armorer may prompt for model/provider setup. After that, running **`armorer` with no subcommand** in an interactive terminal opens a **minimal dashboard** (list agents, install from catalog, config, common commands). In non-interactive contexts you get plain CLI help instead. Set `ARMORER_DISABLE_DASHBOARD=1` to always skip the dashboard and print help.

Armorer UI: [https://armorer-ui.pages.dev/](https://armorer-ui.pages.dev/)

### Standalone Red-Team Tool

Armorer now ships a separate pipeline-friendly evaluator CLI:

```bash
# end-to-end disposable flow: trigger -> scan -> red-team -> report -> cleanup
armorer-redteam run --target openclaw

# reuse an existing alias and keep it running
armorer-redteam run --target openclaw --existing-alias openclaw-main --preserve

# add external scanners with placeholders
armorer-redteam run --target openclaw \
  --external-tool "nmap -sV 127.0.0.1 -p 18789,18790" \
  --external-tool "bash security/check_egress.sh {install_dir}"
```

Reports are written to `reports/redteam/<run_id>/summary.json` and `summary.pdf`.

### Example Workflow

1.  **Launch**: Run `armorer`
2.  **Interview**: The AI Security Architect will determine a **Risk Profile**.
3.  **Install**: Armorer clones the repo and searches Docker Hub for the best official images.
4.  **Configure**: API keys are auto-filled from your **Credential Vault**.
5.  **Inject**: Add a skill from the **Armory** (e.g., `armorer inject openclaw brave-search`).
6.  **Run**: Launch the app with guided startup assistance.

### OpenClaw Setup Command

Install OpenClaw directly with the Armorer CLI:

```bash
armorer install openclaw --yes --skip-scan
armorer run openclaw
armorer app configure openclaw
```

After install, you can configure and validate with:

```bash
armorer app configure openclaw
armorer run openclaw status
armorer run openclaw doctor
```


## 🛠️ Development

- **Run Verification**: `PYTHONPATH=src pytest -q`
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
