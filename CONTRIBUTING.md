# Contributing

Thanks for helping build Armorer. This repo is a control plane, so a change can
look small in code and still affect install, setup, Docker, Telegram, OpenClaw,
or security behavior. Treat verification as part of the work, not as a separate
afterthought.

## Development Setup

For local development:

```bash
git clone https://github.com/SecureNeural/Armorer.git
cd Armorer
uv sync
uv run armorer --help
```

Docker must be running for managed agent tests and runtime checks.

On Windows, use WSL2 Ubuntu with Docker Desktop WSL integration. Do not use
native PowerShell as the main Armorer development environment unless you are
explicitly testing native Windows fallback behavior.

## Before Pushing

## Commit Attribution

Commits intended for the main Armorer history should use the Armorer machine
user identity instead of a personal identity.

After the `armorer-bot` GitHub account exists and has access to this repository,
configure this clone with:

```bash
scripts/git/configure-armorer-identity.sh armorer-bot
```

This sets the local Git author to `Armorer` and the bot account's GitHub noreply
email. Add `Co-authored-by:` trailers when Cristian, Daniel, or an agent did
meaningful work that should remain visible in the audit trail.

See [docs/github_machine_user.md](docs/github_machine_user.md).

Run the focused tests for the area you changed. For broad changes, run:

```bash
uv run pytest
```

If you changed the self-hosted UI, also run:

```bash
npm --prefix web/armorer-ui-selfhost run build
```

If you changed install, runtime lifecycle, settings/setup, OpenClaw, Telegram,
credentials, or security behavior, also run the official local E2E harness.

## Official E2E Harness

The canonical whole-product harness is:

```text
scripts/e2e/run_armorer_stack.py
```

It creates a disposable environment and verifies that Armorer can:

- install from source
- start Armorer Core and the UI API
- configure a real model provider
- install OpenClaw through Armorer
- apply OpenClaw setup through Armorer
- verify OpenClaw can answer a real prompt

Run it locally before pushing changes that could affect user setup:

```bash
export GEMINI_API_KEY=...

python3 scripts/e2e/run_armorer_stack.py \
  --source-repo . \
  --source-mode copy \
  --run-root /tmp/armorer-e2e-local \
  --artifacts-dir /tmp/armorer-e2e-local-artifacts \
  --provider gemini \
  --model gemini-3.1-flash-lite-preview \
  --openclaw-skill healthcheck \
  --openclaw-skill xurl
```

The harness uses isolated `HOME`, isolated `ARMORER_CONFIG_DIR`, a disposable
workspace, a disposable OpenClaw alias, and a run-specific OpenClaw image tag.
It should not touch your normal `~/.armorer` state.

Each run starts from scratch for the harness-owned workspace and artifacts. It
also removes leftover E2E Docker resources for the selected OpenClaw alias,
prunes unused Docker images, containers, networks, and builder cache by default,
and verifies Docker has at least 20GB of configured disk/free space before the
expensive install path begins.

Use `--skip-docker-system-prune` only when you intentionally want to preserve
unused Docker data while debugging.

Artifacts are written to:

```text
/tmp/armorer-e2e-local-artifacts
```

Start with:

```text
/tmp/armorer-e2e-local-artifacts/summary.json
```

and then inspect the files under:

```text
/tmp/armorer-e2e-local-artifacts/logs/
```

On macOS, `/tmp` paths are automatically relocated to a unique directory under
`~/ArmorerE2E` to avoid Docker Desktop stale mount caching.

## Optional E2E Secrets

The default Gemini path requires:

```bash
export GEMINI_API_KEY=...
```

Optional Telegram and agent-secret checks can use:

```bash
export E2E_ARMORER_TELEGRAM_BOT_TOKEN=...
export E2E_ARMORER_TELEGRAM_ADMIN_CHAT_ID=...
export E2E_ARMORER_TELEGRAM_ADMIN_USER_ID=...
export E2E_OPENCLAW_TELEGRAM_BOT_TOKEN=...
export E2E_OPENCLAW_EXTRA_SECRETS_JSON='{"GH_TOKEN":"..."}'
```

Do not commit real secrets. Do not put real secrets in docs, tests, fixtures, or
logs.

## GitHub Actions E2E

The automated self-hosted workflow is:

```text
.github/workflows/e2e-selfhosted.yml
```

It is designed for trusted self-hosted runners, not public GitHub-hosted Linux.
For Windows machines, register the runner inside WSL2 Ubuntu with labels like:

```text
self-hosted,linux,armorer-e2e,wsl2
```

See:

- [docs/testing_strategy.md](docs/testing_strategy.md)
- [docs/e2e_self_hosted.md](docs/e2e_self_hosted.md)
- [docs/windows_wsl_runner.md](docs/windows_wsl_runner.md)

## Testing Strategy

Armorer's official testing direction is:

1. fast unit and focused integration tests
2. local pre-push E2E with `scripts/e2e/run_armorer_stack.py`
3. self-hosted PR E2E with GitHub Actions
4. cross-configuration and release-gate expansion

The E2E harness is expected to grow over time. It should cover more user
configurations, more providers, Windows via WSL2, macOS, Linux, Raspberry Pi,
Telegram, Tailscale, OpenClaw setup variants, and credential interception.

Do not replace it with one-off scripts for new scenarios. Extend the official
harness or add clearly documented scenario modules around it.

## Agent Guidance

Agents working in this repo should follow [AGENTS.md](AGENTS.md).

In particular:

- use Armorer CLI and Armorer-owned setup flows before ad hoc shell commands
- verify runtime state before reporting success
- do not silently choose user-specific settings during setup
- do not treat host-side tool installation as enough for Dockerized apps
- run the official E2E harness for changes that affect installation, setup,
  OpenClaw, Telegram, credentials, runtime lifecycle, or security behavior

If a change cannot pass the official E2E path yet, state that explicitly in the
PR or handoff notes and include the failing artifact path or GitHub Actions
artifact.
