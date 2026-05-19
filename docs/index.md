# Armorer Docs

Armorer is a local-first control plane for installing, configuring, running,
and inspecting AI agents from one UI.

## Start Here

- [Installation](installation.md)
- [Usage](usage.md)
- [Self-hosted UI](armorer-ui-selfhost.md)
- [Testing Strategy](testing_strategy.md)
- [Releasing](releasing.md)
- [Architecture](architecture.md)

## Source Quick Start

```bash
git clone https://github.com/ArmorerLabs/Armorer.git
cd Armorer
corepack enable
pnpm install --frozen-lockfile
pnpm build
pnpm dev -- --hostname 0.0.0.0 --port 3099
```

Open `http://127.0.0.1:3099`.

Use the source CLI through the workspace wrapper:

```bash
pnpm armorer -- list
pnpm armorer -- install nanoclaw --yes --skip-scan
pnpm armorer -- jobs list
```

## Current Product Surface

- TypeScript core and CLI
- Next.js self-hosted UI
- Armorer Vault credential storage
- durable Armorer Agent runs with live workstream events
- job-tracked lifecycle operations
- guided NanoClaw setup for provider, model, credentials, channels, and Telegram
  pairing
- black-box Playwright UAT through `armorer-testing`
