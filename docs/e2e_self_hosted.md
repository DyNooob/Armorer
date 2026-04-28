# Self-Hosted E2E

Armorer now ships with the first official whole-product E2E harness aimed at the
release gate we keep needing during product work:

- install Armorer from scratch
- configure the primary model provider
- install OpenClaw through Armorer
- apply OpenClaw setup
- verify a real OpenClaw response
- optionally wire Telegram credentials when dedicated test secrets are present

## Workflow

The GitHub Actions entrypoint is:

```text
.github/workflows/e2e-selfhosted.yml
```

This workflow is designed for a self-hosted runner, not GitHub-hosted Linux.

For Windows, the intended target is a GitHub self-hosted runner installed inside
WSL2 Ubuntu. See [windows_wsl_runner.md](windows_wsl_runner.md).

## Harness

The disposable harness lives at:

```text
scripts/e2e/run_armorer_stack.py
```

It copies or clones the current repository into a temporary workspace, runs `uv sync`,
starts Armorer in an isolated host-mode control plane, and drives setup through
the Armorer UI API.

This harness is intended to expand into Armorer's official cross-configuration
test method, not stay a one-off smoke test.

Every run starts clean. The harness removes its previous run root and artifacts,
cleans leftover Docker resources for the selected E2E OpenClaw alias, prunes
unused Docker images, containers, networks, and builder cache by default, and
verifies Docker has at least 20GB of configured disk/free space before
installing OpenClaw.

On macOS, `/tmp` run roots are automatically relocated under `~/ArmorerE2E` so
Docker Desktop can bind-mount OpenClaw workspace volumes reliably.

For local iteration, use `--source-mode copy` so the disposable workspace
includes uncommitted edits too. For strict ref reproduction, use
`--source-mode clone`.

## Why host mode for Armorer itself

For the first pass we deliberately run Armorer itself with:

- `ARMORER_SANDBOX=0`
- isolated `HOME`
- isolated `ARMORER_CONFIG_DIR`

That keeps the control plane disposable without colliding with any live
`armorer-core` or `armorer-ui` containers already running on the machine. Docker
is still used for managed agents such as OpenClaw.

## Secrets

Required for the default Gemini path:

- `E2E_GEMINI_API_KEY`

Optional:

- `E2E_ARMORER_TELEGRAM_BOT_TOKEN`
- `E2E_ARMORER_TELEGRAM_ADMIN_CHAT_ID`
- `E2E_ARMORER_TELEGRAM_ADMIN_USER_ID`
- `E2E_OPENCLAW_TELEGRAM_BOT_TOKEN`
- `E2E_OPENCLAW_EXTRA_SECRETS_JSON`

## Current boundary

This gives us a strong deterministic install/setup gate.

It does **not** yet cover true inbound Telegram user-message validation. That
second phase needs:

- a public or Tailscale-reachable webhook target
- a dedicated Telegram test-user session, not just bot tokens
- explicit assertions around inbound replies and credential interception

The harness and workflow are structured so we can add that phase next without
throwing away this foundation.

For the broader roadmap and how this becomes the official pre-push and
pre-release gate, see [testing_strategy.md](testing_strategy.md).
