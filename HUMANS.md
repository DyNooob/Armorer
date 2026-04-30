# Armorer For Humans

This is the short path for people installing Armorer without asking an agent to do it.

## Requirements

- Python 3.10+
- Docker Desktop or Docker Engine
- `pipx` recommended for isolated CLI installs

## Install

```bash
pipx install "armorer[guard]"
```

Or:

```bash
pip install "armorer[guard]"
```

If Guard is not available for your platform, use:

```bash
pipx install armorer
```

## Configure

```bash
armorer config
armorer rebuild all --clean --prune
```

Open the local UI:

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
