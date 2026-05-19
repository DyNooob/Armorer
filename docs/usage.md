# Usage Guide

Armorer has two operator surfaces:

- the release appliance launcher, installed as `armorer`
- the source workspace CLI, run as `pnpm armorer -- ...`

This guide uses source commands because they are what contributors run from the
repository. Appliance launcher commands such as `armorer status`, `armorer
doctor`, and `armorer logs --follow` are documented in
[Installation](installation.md).

## Start The Source UI

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm build
pnpm dev -- --hostname 0.0.0.0 --port 3099
```

Open `http://127.0.0.1:3099`.

## Source CLI

```bash
pnpm armorer -- list
pnpm armorer -- agents list
pnpm armorer -- agents get nanoclaw
pnpm armorer -- jobs list
pnpm armorer -- core status
pnpm armorer -- core clear-queue
pnpm armorer -- core clear-jobs
```

Lifecycle commands:

```bash
pnpm armorer -- install nanoclaw --yes --skip-scan
pnpm armorer -- run nanoclaw
pnpm armorer -- stop nanoclaw
pnpm armorer -- uninstall nanoclaw --force
```

## Armorer Agent Chat

Use the Chat page in the self-hosted UI for guided work. Long-running tasks
return quickly from `/api/chat` and continue as durable Armorer Agent runs.

The UI subscribes to:

- `GET /api/agent-runs/{runId}/stream` for live Server-Sent Events
- `GET /api/agent-runs/{runId}/events?after=N` for reconnect and polling
- `GET /api/agent-runs/{runId}` for run state

Intermediate thinking, tool calls, job links, repair attempts, verification
checks, and final messages are stored in `~/.armorer/armorer.db` and rendered in
the chat workstream.

## Install And Set Up NanoClaw

The recommended path is the rendered UI:

1. Open `Discover`.
2. Install NanoClaw.
3. Continue to the setup wizard.
4. Choose provider and model.
5. Reuse a compatible credential from Armorer Vault or enter a new credential.
6. Choose channels. Select no channels for local-only testing, or Telegram when
   you have a bot token and want pairing.
7. Review and apply setup.
8. Verify from Chat or `pnpm armorer -- jobs list`.

You can also ask Armorer Agent in Chat to install NanoClaw. It should guide the
provider, model, credential, channel, and Telegram pairing steps rather than
declaring success from job start alone.

## Credentials

Model credentials are managed through Armorer Vault:

- UI: `Vault`, `Settings`, and setup wizards
- API: `/api/vault/model-credentials`, `/api/vault/runtime`, and related Vault
  routes
- Local state: encrypted payloads under `~/.armorer/armorer-vault.json`

Do not put real provider keys in repository files. For UAT, use environment
variables, `.uat/secrets.local.env` in `armorer-testing`, or Bitwarden Secrets
Manager.

## Jobs And Recovery

Long-running installs, setup, run, stop, and uninstall operations are tracked as
Armorer jobs.

```bash
pnpm armorer -- jobs list
```

Job JSON files live under `~/.armorer/jobs/*.json`. Useful fields include
`status`, `phase`, `message`, `recent_output`, and `heartbeat_at`.

Do not trust a stale `running` job blindly. Reconcile through Armorer job state
or the UI Jobs page, then retry, repair, or ask the operator for input.
