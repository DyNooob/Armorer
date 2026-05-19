# Skills And Agent Capabilities

Armorer keeps agent setup inside Armorer-owned flows instead of asking users to
edit app-native configuration by hand.

Current setup surfaces live in:

- `packages/core/src/app-setup.ts`
- `web/armorer-ui-selfhost/src/components/agent-setup-workspace.tsx`
- `web/armorer-ui-selfhost/src/components/nanoclaw-setup-workspace.tsx`
- `web/armorer-ui-selfhost/src/components/openclaw-setup-workspace.tsx`

## Current Source Commands

The current TypeScript CLI does not expose standalone `skills` or `inject`
commands. Use supported setup wizards, app setup APIs, and lifecycle commands:

```bash
pnpm armorer -- list
pnpm armorer -- install nanoclaw --yes --skip-scan
pnpm armorer -- run nanoclaw
pnpm armorer -- jobs list
```

## Release Note

If a future release reintroduces a dedicated skill injection CLI, update this
page with the exact command output from `pnpm armorer -- --help` and add UAT
coverage in `armorer-testing`.
