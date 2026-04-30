# Armorer E2E Harness

This directory contains the official expanding E2E harness for Armorer.

## What it does

`run_armorer_stack.py` creates a disposable environment and then:

1. removes the previous disposable run root and artifacts
2. removes leftover E2E Docker resources for the selected alias
3. prunes unused Docker data by default
4. verifies Docker has at least 20GB of configured disk/free space
5. prepares a fresh workspace
6. installs Armorer either from source (`uv sync`) or as an external user from PyPI (`pip install "armorer[guard]"`)
7. starts Armorer Core and the host UI API in that isolated environment
8. configures the primary Armorer model provider
9. optionally configures Armorer Telegram if dedicated test secrets are present
10. installs OpenClaw through Armorer's own install action
11. applies OpenClaw setup through Armorer's setup API
12. sends a real OpenClaw chat turn through the API and verifies a response

## Why it runs Armorer in host mode

Armorer's own `armorer-core` and `armorer-ui` container names are currently global.
That makes a same-machine "shadow stack" risky if the machine already has a live
Armorer deployment.

For this first pass, the harness sets:

- `ARMORER_SANDBOX=0`
- isolated `HOME`
- isolated `ARMORER_CONFIG_DIR`
- disposable workspace

That keeps Armorer's control plane isolated while still using Docker for managed
agents such as OpenClaw.

By default the harness uses `--install-mode source` and `--source-mode copy`,
which is what we want for local Mac/Pi iteration because it includes
uncommitted edits. Use `--source-mode clone` when you want strict git-ref
reproduction.

Use `--install-mode package` when you want the external-user path. That mode
does not install from the checked-out source. It creates a fresh virtual
environment and installs:

```bash
pip install "armorer[guard]"
```

## Clean Start And Docker Space

Every run starts from scratch for the harness-owned paths:

- `--run-root`
- `--artifacts-dir`
- the Docker Compose project matching `--openclaw-alias`
- the run-specific OpenClaw image tag
- unused Docker images, containers, networks, and builder cache, unless
  `--skip-docker-system-prune` is set

The harness also enforces a Docker storage floor with
`--docker-min-disk-gb`, which defaults to `20`. On macOS Docker Desktop, this
checks Docker Desktop's configured disk size. On Linux runners, it checks free
space under Docker's root directory.

On macOS, if `--run-root` points under `/tmp`, the harness relocates the run
under `~/ArmorerE2E`. Docker Desktop can fail to bind-mount paths from `/tmp`
or hidden cache directories even when those paths exist on the host.

## Secrets

Required for Gemini-based runs:

- `GEMINI_API_KEY`

Optional:

- `E2E_ARMORER_TELEGRAM_BOT_TOKEN`
- `E2E_ARMORER_TELEGRAM_ADMIN_CHAT_ID`
- `E2E_ARMORER_TELEGRAM_ADMIN_USER_ID`
- `E2E_OPENCLAW_TELEGRAM_BOT_TOKEN`
- `E2E_OPENCLAW_EXTRA_SECRETS_JSON`

## Current boundary

This harness gives us a deterministic "install from scratch, configure, install
OpenClaw, verify response" gate.

Real inbound Telegram user-message testing is intentionally left as a second
phase, because it needs:

- a public webhook target or Tailscale-reachable runner
- a dedicated Telegram test user session, not just bot tokens

The workflow already leaves room for those secrets and stages later.

This harness should be treated as the foundation for Armorer's official testing
method across different environments and configurations, not as a disposable
side script.
