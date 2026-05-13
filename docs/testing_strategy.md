# Testing Strategy

Armorer is verified through the TypeScript workspace and the self-hosted UI build.

## Standard Checks

```bash
pnpm build
pnpm test
pnpm typecheck
pnpm --filter armorer-ui-selfhost build
```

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
PORT=3017 pnpm start
```

Then check representative routes:

```bash
curl http://127.0.0.1:3017/api/status
curl http://127.0.0.1:3017/api/agents/installed
curl http://127.0.0.1:3017/api/settings
curl http://127.0.0.1:3017/api/runtime-events
```
