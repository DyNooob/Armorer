# Armorer For Humans

This is the short path for people installing Armorer without asking an agent to do it.

## Requirements

- macOS or Linux
- A Docker-compatible runtime. On macOS, Armorer uses the open-source Colima path.

## Install

```bash
curl -fsSL https://armorerlabs.com/install | sh
```

For a fully automated install:

```bash
curl -fsSL https://armorerlabs.com/install | sh -s -- --yes
```

The installer:

- installs or finds Node.js/Corepack
- checks for a working Docker-compatible runtime
- on macOS, installs and starts Colima if no runtime is available
- downloads Armorer into `~/.armorer/source`
- builds the TypeScript workspace and starts the local UI
- opens the browser

## Manual Install

```bash
git clone https://github.com/ArmorerLabs/Armorer.git
cd Armorer
corepack enable
pnpm install --frozen-lockfile
pnpm build
pnpm --filter armorer-ui-selfhost build
pnpm start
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
git clone https://github.com/ArmorerLabs/Armorer.git
cd Armorer
corepack enable
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm typecheck
```

## More Docs

- [Installation](docs/installation.md)
- [Usage](docs/usage.md)
- [Architecture](docs/architecture.md)
- [Testing Strategy](docs/testing_strategy.md)
- [Releasing](docs/releasing.md)
