# Architecture

Armorer is a TypeScript control plane for local agent runtimes.

## Workspace

- `packages/shared`
  - shared schemas and contract validation
- `packages/core`
  - storage, jobs, lifecycle, registry, config, app setup, runtime events, training traces, Guard boundary
- `packages/agent-flue`
  - Armorer agent harness
- `packages/cli`
  - command-line entrypoint
- `web/armorer-ui-selfhost`
  - Next.js self-hosted UI and API routes
- `catalog/playbooks`
  - install/run playbooks for supported agents

## Runtime State

Armorer stores operator state under `~/.armorer`:

- `registry.json`
- `.env`
- `armorer-vault.json` and `armorer-vault.key` for encrypted Armorer Vault secrets
- `vault.json` for legacy local metadata
- `jobs/*.json`
- `inbox/*.json`
- `outbox/*.json`
- `training_data/`

## Guard Boundary

Armorer-Guard is external. The TypeScript core calls it through a subprocess-compatible adapter and treats it as a runtime dependency rather than vendored source.

## UI Boundary

The self-hosted UI routes call TypeScript helpers directly. There is no local web API proxy layer.
