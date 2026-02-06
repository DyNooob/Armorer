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

### Installation (Recommended)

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

### Development

If you are developing locally, you can use:
```bash
uv run armorer
```

### Usage

Once installed, you can simply run:

```bash
armorer
```

This will launch the interactive security interview.

### Example Workflow

1.  **Launch**: Run `armorer`
2.  **Interview**: The AI Security Architect will ask you about your use case (e.g., "I just want to chat" vs "I need it to refactor my entire codebase").
3.  **Assessment**: Armorer determines a **Risk Profile** (e.g., `SANDBOXED` or `SCOPED_WRITE`).
4.  **Install**: It generates a secure configuration (docker-compose) tailored to that profile.

## 🛠️ Development

- **Run Verification**: `python3 verify_armorer.py`
- **Source Code**: `src/armorer/`