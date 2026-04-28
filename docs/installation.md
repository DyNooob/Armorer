# Installation

Armorer is a standard Python application that can be installed globally (recommended) or locally.

## Prerequisites

- **Python 3.12+**
- **Docker** (Required for running agents)
- **uv** (Recommended package manager)

## Windows Installation

Armorer's default runtime is Docker-first and works best from a Linux environment. On Windows, use WSL2 Ubuntu with Docker Desktop WSL integration enabled.

### 1. Install WSL2 Ubuntu

Run this from PowerShell:

```powershell
wsl --install -d Ubuntu-24.04
wsl --set-default-version 2
wsl --set-default Ubuntu-24.04
```

If Ubuntu is already installed, verify that it is using WSL2:

```powershell
wsl --list --verbose
```

### 2. Enable Docker Desktop WSL integration

Install and start Docker Desktop, then open:

```text
Settings -> Resources -> WSL Integration
```

Enable:

- **Enable integration with my default WSL distro**
- **Ubuntu-24.04**

Apply and restart Docker Desktop.

### 3. Verify Docker from Ubuntu

Open Ubuntu:

```powershell
wsl -d Ubuntu-24.04
```

Then run:

```bash
docker version
docker run --rm hello-world
```

If Docker reports a credential-helper error inside WSL, remove the Desktop credential helper from the WSL Docker config:

```bash
mkdir -p ~/.docker
printf '{"auths":{}}\n' > ~/.docker/config.json
docker pull python:3.12
```

### 4. Install Armorer inside Ubuntu

For the published CLI:

```bash
curl -LsSf https://astral.sh/uv/install.sh | sh
source ~/.local/bin/env
uv tool install armorer
armorer --help
```

For local development from source:

```bash
curl -LsSf https://astral.sh/uv/install.sh | sh
source ~/.local/bin/env

git clone https://github.com/SecureNeural/Armorer.git
cd Armorer
uv sync
uv run armorer list
uv run armorer rebuild all
```

`uv run armorer rebuild all` is the final verification step. It confirms that Armorer can build its sandbox and UI images through Docker Desktop from inside WSL.

### Native Windows fallback

Running Armorer directly from PowerShell is supported only as a fallback today. Set host mode if you need to run without the Linux sandbox:

```powershell
[Environment]::SetEnvironmentVariable("ARMORER_SANDBOX", "0", "User")
[Environment]::SetEnvironmentVariable("PYTHONUTF8", "1", "User")
```

Native Windows Docker uses named pipes, while Armorer's secure sandbox expects the Linux Docker socket shape. WSL2 avoids that mismatch and is the recommended Windows setup.

## Global Installation (Recommended)

Installing Armorer as a tool makes it available from any directory while keeping its dependencies isolated.

```bash
uv tool install .
```

Verify the installation:
```bash
armorer --help
```

## Local Development

If you are contributing to Armorer, you can run it from the source directory.

1.  Clone the repository:
    ```bash
    git clone https://github.com/secureneural/armorer.git
    cd armorer
    ```

2.  Sync dependencies:
    ```bash
    uv sync
    ```

3.  Run via `uv`:
    ```bash
    uv run armorer --help
    ```
## Configuration

Armorer supports multiple LLM providers. After installation, run:

```bash
armorer config
```

### Supported Providers
- **OpenAI** (default)
- **Anthropic**
- **Google Gemini**
- **AWS Bedrock**
- **OpenRouter**
- **Ollama** (Local Models)

### Ollama Setup
To use a local model via Ollama:
1. Ensure Ollama is running (`ollama serve`).
2. Run `armorer config` -> **Change Model** -> **ollama**.
3. Specify your model (e.g., `llama3.2`).
4. (Optional) Customize the Base URL (default: `http://localhost:11434/v1/`).
