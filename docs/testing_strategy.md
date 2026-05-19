# Testing Strategy

Armorer is verified through the TypeScript workspace, the self-hosted UI build,
and black-box Playwright UAT from the `armorer-testing` harness.

## Standard Checks

```bash
pnpm build
pnpm test
pnpm typecheck
pnpm --filter armorer-ui-selfhost build
```

## Black-Box UAT

Use `armorer-testing` for release and branch validation. From the harness
checkout:

```bash
uv run --extra dev --extra telegram-user --no-editable pytest
uv run --no-editable armorer-uat doctor
uv run --extra dev --extra telegram-user --no-editable armorer-uat run \
  --repository /path/to/Armorer \
  --suite agent \
  --scenario nanoclaw-minimax \
  --dry-run
```

For live provider or Telegram scenarios, prefer Bitwarden Secrets Manager:

```bash
uv run --no-editable armorer-uat bitwarden doctor
uv run --no-editable armorer-uat bitwarden run -- \
  uv run --extra dev --extra telegram-user --no-editable armorer-uat run --suite smoke
```

If testing an already-running source UI, start Armorer first:

```bash
pnpm dev -- --hostname 0.0.0.0 --port 3099
```

Then run a harness scenario against it:

```bash
uv run --extra dev --extra telegram-user --no-editable armorer-uat run \
  --base-url http://127.0.0.1:3099 \
  --suite agent \
  --scenario nanoclaw-minimax
```

Record the Armorer commit, dirty state, scenario name, run id, and artifact
directory for every UAT result.

## Core Coverage

- `packages/shared/tests`
  - file contracts and schemas
- `packages/core/tests`
  - storage, jobs, lifecycle, config, runtime contracts, training traces, external Guard boundary
- `packages/agent-flue/tests`
  - Armorer Flue harness behavior and CLI boundary

## Smoke Testing

Start the UI:

```bash
pnpm dev -- --hostname 0.0.0.0 --port 3099
```

Then check representative routes:

```bash
curl http://127.0.0.1:3099/api/status
curl http://127.0.0.1:3099/api/agents/installed
curl http://127.0.0.1:3099/api/settings
curl http://127.0.0.1:3099/api/runtime-events
curl 'http://127.0.0.1:3099/api/agent-runs/__probe__/events?after=0'
```
