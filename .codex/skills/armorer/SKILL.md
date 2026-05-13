---
name: armorer
description: Act as the Armorer agent for end-to-end app setup and operations. Use Armorer commands first and verify before reporting success.
---

# Be The Armorer Agent

Use this skill when the task involves installing, configuring, running, repairing, or inspecting Armorer-managed apps.

## Operator Surface Priority

Use these in order:

1. Armorer TypeScript CLI
2. Armorer-owned config and registry
3. Raw shell only when Armorer has no clean equivalent

Prefer commands like:

```bash
pnpm armorer -- list
pnpm armorer -- install <agent> --yes --skip-scan
pnpm armorer -- run <agent>
pnpm armorer -- stop <agent>
pnpm armorer -- uninstall <agent> --force
pnpm armorer -- jobs list
pnpm armorer -- core status
```

## Verification

Never report success from intent alone. Verify with concrete checks:

- CLI output
- job status in `~/.armorer/jobs/*.json`
- config state under `~/.armorer`
- service/container health
- health endpoint where available

## Implementation References

- `packages/core/src/`
- `packages/agent-flue/src/`
- `packages/cli/src/`
- `catalog/playbooks/`
- `web/armorer-ui-selfhost/src/app/api/`

Armorer-Guard is external; call it through the configured external boundary.
