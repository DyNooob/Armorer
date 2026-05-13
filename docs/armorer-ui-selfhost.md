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
- `GET /api/alerts`
- `GET /api/runtime-events`
- `GET /api/agents/supported`
- `GET /api/agents/installed`
- `GET /api/jobs`
- `GET /api/jobs/{jobId}`
- `POST /api/actions/install`
- `POST /api/actions/run`
- `POST /api/actions/stop`
- `POST /api/actions/uninstall`
- `GET/POST /api/settings`
- `GET/POST /api/openclaw/setup`
- `GET/POST /api/nanoclaw/setup`
- `POST /api/chat`

## Running Locally

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm build
pnpm --filter armorer-ui-selfhost dev
```

Production build:

```bash
pnpm --filter armorer-ui-selfhost build
PORT=3000 pnpm start
```
