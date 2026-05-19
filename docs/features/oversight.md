# Oversight And Runtime Visibility

Armorer observes lifecycle jobs, runtime events, chat sessions, and Armorer
Agent runs from local state under `~/.armorer`.

## Source Of Truth

- jobs: `~/.armorer/jobs/*.json`
- installed agents: `~/.armorer/registry.json`
- runtime events: `~/.armorer/runtime_events.jsonl` and related event stores
- training traces: `~/.armorer/training_data/`
- Armorer Agent runs and events: `~/.armorer/armorer.db`

## Armorer Agent Runs

Manager chat requests can start durable Flue-backed Armorer Agent runs. The UI
tracks those runs through:

- `GET /api/agent-runs/{runId}`
- `GET /api/agent-runs/{runId}/events?after=N`
- `GET /api/agent-runs/{runId}/stream`

Events include assistant text, collapsed thinking, tool starts/results, linked
jobs, job progress, diagnosis, repair attempts, verification checks, status
changes, and final responses.

## Jobs

Use the source CLI or Jobs page:

```bash
pnpm armorer -- jobs list
pnpm armorer -- core status
pnpm armorer -- core clear-queue
pnpm armorer -- core clear-jobs
```

Useful job fields:

- `status`
- `phase`
- `message`
- `recent_output`
- `heartbeat_at`

Stale `running` jobs should be reconciled through Armorer job state before
declaring success or failure.
