# Armorer Agent Guide

This repository is a TypeScript workspace. Operate Armorer through the TypeScript CLI and self-hosted UI.

## Goal

Use Armorer as the local control plane for installing, running, stopping, configuring, and inspecting managed applications.

Armorer-Guard remains an external dependency/binary that Armorer calls; do not add an in-repository Guard crate.

## Primary Surfaces

Use these in order of preference:

1. TypeScript Armorer CLI
2. TypeScript self-hosted UI API routes
3. Armorer-managed config files and registry
4. Direct shell commands only when Armorer does not expose the needed action cleanly

Examples:

```bash
pnpm armorer -- list
pnpm armorer -- install <agent> --yes --skip-scan
pnpm armorer -- run <agent>
pnpm armorer -- stop <agent>
pnpm armorer -- uninstall <agent> --force
pnpm armorer -- jobs list
pnpm armorer -- core status
pnpm armorer -- core clear-queue
pnpm armorer -- core clear-jobs
```

## Where Behavior Lives

Important source files:

- `packages/core/src/processor.ts`
  - core runtime contract
- `packages/core/src/lifecycle.ts`
  - install/run/stop/uninstall lifecycle behavior
- `packages/core/src/jobs.ts`
  - background jobs and job records
- `packages/core/src/registry.ts`
  - installed app metadata
- `packages/core/src/config.ts`
  - `.env` config plus Armorer Vault-backed secrets
- `packages/core/src/app-setup.ts`
  - OpenClaw/NanoClaw setup surfaces
- `packages/core/src/training.ts`
  - training trace export
- `packages/agent-flue/src/index.ts`
  - Armorer Flue harness
- `packages/cli/src/index.ts`
  - CLI entrypoint
- `catalog/playbooks/`
  - app install/run playbooks
- `web/armorer-ui-selfhost/src/app/api/`
  - UI API routes backed directly by TypeScript

## Standard Operating Pattern

For an app lifecycle task:

1. Inspect current state.
2. Decide whether the task is short-running or long-running.
3. Use an Armorer command/API.
4. Verify the outcome.
5. Only then report success.

## E2E Testing

For any request to test, validate, regress, smoke test, E2E test, UAT test, or
PR/branch-check Armorer, use the `armorer-e2e-uat` Codex skill and the
`armorer-testing` harness as the default validation path. This includes
changes involving the self-hosted UI, setup flows, providers, Telegram,
NanoClaw, OpenClaw, and Armorer-managed agent interactions.

Use black-box Playwright UAT from `armorer-testing` for user-facing behavior.
Unit tests can supplement that evidence, but do not treat them as a substitute
when the user asks to test Armorer behavior end to end.

For live provider or Telegram scenarios, prefer Bitwarden-backed secret
injection:

```bash
uv run --no-editable armorer-uat bitwarden doctor
uv run --no-editable armorer-uat bitwarden run -- \
  uv run --extra dev --extra telegram-user --no-editable armorer-uat run --suite smoke --dry-run
```

When testing this local Armorer checkout from the harness, pass this repository
with `--repository /Users/daniel/Projects/Armorer` and record the current
commit. If the checkout is dirty, state whether uncommitted changes are covered
by the run or whether the harness may only clone committed state.

## Long-Running Operations

Long-running operations use Armorer job tracking.

Source of truth for background jobs:

- `~/.armorer/jobs/*.json`

Useful fields:

- `status`
- `phase`
- `message`
- `recent_output`
- `heartbeat_at`

Do not trust stale `running` jobs blindly. Reconcile them through Armorer logic.

## Configuration

Prefer Armorer-owned config flows over app-native interactive setup.

Configuration is stored as:

- non-secrets in `~/.armorer/.env`
- secrets in Armorer Vault by default
- encrypted secret payloads in `~/.armorer/armorer-vault.json`
- local secret metadata in `~/.armorer/vault.json`
- app registry in `~/.armorer/registry.json`

Do not invent placeholder credentials. Ask for missing credentials when needed.

## Verification Rules

Never report success from intent alone. Verify with concrete evidence such as:

- app appears in `pnpm armorer -- list`
- config files updated as expected
- job status completed successfully
- container/service is running
- health endpoint responds

## Data Collection

Training traces are written outside git under:

- `~/.armorer/training_data/raw/`
- `~/.armorer/training_data/exports/sft.jsonl`
- `~/.armorer/training_data/exports/trajectories.jsonl`

Do not delete or overwrite these casually. They are part of the fine-tuning data pipeline.

## Constraints

- Keep operations generic; do not hardcode app-specific logic unless there is a dedicated adapter.
- Prefer reversible/config-aware changes over one-off shell hacks.
- If you add new long-running behavior, make it compatible with Armorer job tracking.
- If you add new runtime behavior, preserve training trace export.
