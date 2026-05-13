# Armorer Skill

Use Armorer as the TypeScript control plane for managed local agents.

## Commands

```bash
pnpm armorer -- list
pnpm armorer -- core status
pnpm armorer -- jobs list
pnpm armorer -- install <agent> --yes --skip-scan
pnpm armorer -- run <agent>
pnpm armorer -- stop <agent>
pnpm armorer -- uninstall <agent> --force
```

## Source Map

- Core contracts: `packages/shared/src/`
- Core runtime: `packages/core/src/`
- Flue harness: `packages/agent-flue/src/`
- CLI: `packages/cli/src/`
- Playbooks: `catalog/playbooks/`
- UI routes: `web/armorer-ui-selfhost/src/app/api/`

Armorer-Guard is external. Call it through the configured external boundary; do not vendor it into this repository.
