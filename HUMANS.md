- # Armorer For Humans

  This is the short path for people installing Armorer without asking an agent to do it.

  ## Requirements

  - macOS or Linux
  - Windows via WSL2 Ubuntu
  - Node.js with Corepack
  - A Docker-compatible runtime. On macOS, Armorer uses the open-source Colima path.
  - Rust/Cargo for source development and native gateway builds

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
  pnpm dev -- --hostname 0.0.0.0 --port 3099
  ```

  Open the local UI if the browser does not open automatically:

  ```text
  http://127.0.0.1:3099
  ```

  Use the source CLI with `pnpm armorer --`:

  ```bash
  pnpm armorer -- list
  pnpm armorer -- core status
  pnpm armorer -- install nanoclaw --yes --skip-scan
  pnpm armorer -- jobs list
  ```

  ## Install NanoClaw

  Use the UI:

  1. Open `Discover`.
  2. Install NanoClaw.
  3. Continue through the guided setup wizard.
  4. Pick provider, model, channels, and identity details.
  5. Apply setup and finish pairing if Telegram is enabled.

  Or ask Armorer Agent from the Chat page to install and set up NanoClaw. Armorer
  will show long-running work in the live workstream instead of blocking the chat
  request.

  ## Development

  ```bash
  git clone https://github.com/ArmorerLabs/Armorer.git
  cd Armorer
  corepack enable
  pnpm install --frozen-lockfile
  pnpm build
  pnpm test
  pnpm typecheck
  pnpm --filter armorer-ui-selfhost build
  ```

  Run the local UI during development:

  ```bash
  pnpm dev -- --hostname 0.0.0.0 --port 3099
  ```

  Optional smoke checks:

  ```bash
  curl http://127.0.0.1:3099/api/status
  curl http://127.0.0.1:3099/api/agents/installed
  curl http://127.0.0.1:3099/api/settings
  curl http://127.0.0.1:3099/api/runtime-events
  ```

  ## More Docs

  - [Installation](https://chatgpt.com/c/docs/installation.md)
  - [Usage](https://chatgpt.com/c/docs/usage.md)
  - [Architecture](https://chatgpt.com/c/docs/architecture.md)
  - [Testing Strategy](https://chatgpt.com/c/docs/testing_strategy.md)
  - [Releasing](https://chatgpt.com/c/docs/releasing.md)
