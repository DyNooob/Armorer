# Armorer Self-Hosted UI

The self-hosted UI lives at `web/armorer-ui-selfhost`.

## Pages

- `/` operational dashboard
- `/agents/supported`
- `/agents/installed`
- `/agents/installed/[alias]`
- `/agents/installed/[alias]/setup`
- `/alerts`
- `/jobs`
- `/jobs/[jobId]`
- `/runtime-events`
- `/settings`
- `/chat`

## API Contract

Routes under `web/armorer-ui-selfhost/src/app/api` call TypeScript helpers in `web/armorer-ui-selfhost/src/lib/armorer-core.ts`, which call `@armorer/core` and `@armorer/agent-flue` directly.

Important routes:

- `GET /api/status`
- `GET /api/bootstrap`
- `GET /api/alerts`
- `GET /api/runtime-events`
- `GET /api/agents/supported`
- `GET /api/agents/installed`
- `GET /api/jobs`
- `GET /api/jobs/{jobId}`
- `GET /api/agent-runs/{runId}`
- `GET /api/agent-runs/{runId}/events?after=N`
- `GET /api/agent-runs/{runId}/stream`
- `POST /api/actions/install`
- `POST /api/actions/run`
- `POST /api/actions/stop`
- `POST /api/actions/uninstall`
- `GET/POST /api/settings`
- `GET /api/settings/models`
- `GET/POST /api/settings/channels/pair`
- `GET/POST /api/settings/channels/sync`
- `GET/POST /api/openclaw/setup`
- `GET/POST /api/openclaw/chat`
- `GET/POST /api/nanoclaw/setup`
- `POST /api/nanoclaw/telegram-pair`
- `POST /api/nanoclaw/provider-addon`
- `POST /api/chat`
- `GET/POST /api/chat/history`
- `GET/POST /api/vault/model-credentials`
- `GET /api/vault/runtime`
- `GET/POST /api/vault/connections`

## Running Locally

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm build
pnpm dev -- --hostname 0.0.0.0 --port 3099
```

Production build:

```bash
pnpm --filter armorer-ui-selfhost build
PORT=3099 HOSTNAME=0.0.0.0 pnpm start
```
