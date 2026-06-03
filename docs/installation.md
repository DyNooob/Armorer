# Installation

Armorer installs as a versioned local appliance. Normal users do not need Python, Node.js, pnpm, Rust, or a source checkout.

## Requirements

- macOS or Linux
- Docker-compatible runtime for managed app containers
- Network access to GitHub Releases and GHCR
- Writable `~/.armorer`

On macOS, the installer can set up Colima with Homebrew when Docker is not already available. On Linux, install Docker Engine and the Docker Compose plugin first.

## One Command

```bash
curl -fsSL https://armorerlabs.com/install | sh
```

The installer downloads the native `armorer` launcher, pulls `ghcr.io/armorerlabs/armorer/appliance:stable`, creates persistent local storage under `~/.armorer`, starts the appliance container, and opens the local UI.

## CLI

```bash
armorer start
armorer status
armorer doctor
armorer logs --follow
armorer update
armorer stop
armorer open
```

Useful install options:

```bash
curl -fsSL https://armorerlabs.com/install | sh -s -- --version v0.1.20
curl -fsSL https://armorerlabs.com/install | sh -s -- --port 3018
curl -fsSL https://armorerlabs.com/install | sh -s -- --no-start
```

If multiple Docker-compatible runtimes are installed and Armorer chooses the
wrong socket, set the socket explicitly:

```bash
ARMORER_DOCKER_SOCKET="$HOME/.colima/default/docker.sock" armorer start
```

`armorer start` waits for `http://127.0.0.1:<port>/api/healthz` before reporting
success. `armorer doctor` shows the chosen Docker socket, detected alternate
sockets, nested Docker health, the image digest, and the appliance health body.

## Development From Source

Source installs are for contributors and local development only:

```bash
curl -fsSL https://armorerlabs.com/install | sh -s -- --dev
```

That path clones the repository, enables Corepack, installs pnpm dependencies, builds the TypeScript workspace, builds the self-hosted UI, and starts the dev-style local server.

Manual source setup:

```bash
git clone https://github.com/ArmorerLabs/Armorer.git
cd Armorer
corepack enable
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm typecheck
pnpm --filter armorer-ui-selfhost build
pnpm dev -- --hostname 0.0.0.0 --port 3099
```

Open `http://127.0.0.1:3099`.

The source CLI is run through the workspace wrapper:

```bash
pnpm armorer -- list
pnpm armorer -- core status
pnpm armorer -- install nanoclaw --yes --skip-scan
pnpm armorer -- jobs list
```
