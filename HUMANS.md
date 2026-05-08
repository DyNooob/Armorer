# Armorer For Humans

This is the short path for people installing Armorer without asking an agent to do it.

## Requirements

- macOS or Linux
- A Docker-compatible runtime. On macOS, Armorer can use Docker Desktop, OrbStack, Rancher Desktop, or the open-source Colima path.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/SecureNeural/Armorer/main/scripts/install.sh | sh
```

For a fully automated install:

```bash
curl -fsSL https://raw.githubusercontent.com/SecureNeural/Armorer/main/scripts/install.sh | sh -s -- --yes
```

The installer:

- installs or finds `uv`
- checks for a working Docker-compatible runtime
- on macOS, installs and starts Colima if no runtime is available
- downloads Armorer into `~/.armorer/source`
- starts Armorer Core and the local UI
- opens the browser

## Manual Install

```bash
git clone https://github.com/SecureNeural/Armorer.git
cd Armorer
uv run armorer setup --yes --open
```

Open the local UI if the browser does not open automatically:

```text
http://127.0.0.1:3000
```

## Install OpenClaw

```bash
armorer install openclaw --yes --skip-scan
armorer run openclaw
```

Or use the UI:

1. Open `Discover`.
2. Install OpenClaw.
3. Continue through the guided setup wizard.
4. Pick provider, model, skills, Telegram, and access mode.
5. Apply setup and finish pairing if Telegram is enabled.

## Development

```bash
git clone https://github.com/SecureNeural/Armorer.git
cd Armorer
uv run armorer --help
uv run pytest
```

## More Docs

- [Installation](docs/installation.md)
- [Usage](docs/usage.md)
- [Architecture](docs/architecture.md)
- [Testing Strategy](docs/testing_strategy.md)
- [Self-Hosted E2E](docs/e2e_self_hosted.md)
- [Releasing](docs/releasing.md)
