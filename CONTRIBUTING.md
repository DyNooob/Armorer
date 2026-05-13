# Contributing

Armorer is a TypeScript workspace.

## Setup

```bash
corepack enable
pnpm install --frozen-lockfile
```

## Validate Changes

```bash
pnpm build
pnpm test
pnpm typecheck
pnpm --filter armorer-ui-selfhost build
```

## Run Locally

```bash
pnpm start
```

CLI examples:

```bash
pnpm armorer -- core status
pnpm armorer -- list
pnpm armorer -- jobs list
```

## Pull Requests

Include:

- summary of the change
- commands run
- user-visible behavior changed
- remaining risks or follow-ups
