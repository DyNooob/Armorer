# Installation

Armorer is installed from source as a TypeScript workspace.

## Requirements

- macOS or Linux
- Node.js 22 or newer
- Corepack
- Git
- Docker-compatible runtime for managed app containers

## One Command

```bash
curl -fsSL https://armorerlabs.com/install | sh
```

The installer downloads Armorer, enables pnpm through Corepack, builds the workspace, builds the self-hosted UI, and starts the local UI.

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

Open:

```text
http://127.0.0.1:3000
```

## CLI

```bash
pnpm armorer -- core status
pnpm armorer -- list
pnpm armorer -- install openclaw --yes --skip-scan
pnpm armorer -- run openclaw
```
