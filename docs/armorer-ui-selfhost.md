# Armorer Self-Hosted UI

This document defines the implemented IA/components/API contract for the in-repo web UI at `web/armorer-ui-selfhost`.

## Pages

- `/` Operational dashboard
  - runtime, LLM, core/gateway, alerts summary cards
  - quick actions links
  - active job progress card (resumes from `localStorage` key `armorer.activeJobId`)
- `/agents/supported`
  - known catalog entries
  - one-click install button
  - optional alias input
- `/agents/installed`
  - installed aliases list
  - run/status/doctor/uninstall action buttons
- `/alerts`
  - proactive/alerting settings summary
  - recent alert cache counters
- `/jobs`
  - recent jobs list
- `/jobs/[jobId]`
  - live job detail card
- `/settings`
  - auth header guidance and local preferences placeholders

## Components

- `TopNav` navigation shell
- `StatusCard` reusable metric card
- `JobProgressCard`
  - polls `/api/jobs/:jobId` every ~1.5s
  - renders phase/message and output tail
  - **Stop watching** cancels polling only

## CSS parity with ../armorer-ui

The UI reuses the exact design primitives from `../armorer-ui`:

- copied `globals.css` tokens (`--bg-primary`, `--accent`, etc.)
- copied Tailwind config shape and mono font family extension
- same dark layout conventions (`bg-zinc-950`, `border-zinc-800`, etc.)

## Backend API contract

Exposed by `src/armorer/web/api.py`:

- `GET /api/status`
- `GET /api/alerts`
- `GET /api/agents/supported`
- `GET /api/agents/installed`
- `GET /api/jobs`
- `GET /api/jobs/{job_id}`
- `POST /api/actions/install`
- `POST /api/actions/run`
- `POST /api/actions/uninstall`

### Action auth (required always)

- header: `X-ARMORER-UI-TOKEN`
- server env: `ARMORER_UI_API_TOKEN`
- UI bootstrap uses the same `ARMORER_UI_API_TOKEN` value; `ARMORER_UI_DEFAULT_TOKEN` is only a compatibility fallback for older launches.

## Long-running UX behavior

- action endpoints return `job_id`
- UI polls `GET /api/jobs/{job_id}` for phase/status updates
- stop-watching hides/stops polling only (job continues in backend)
- resume supported by `localStorage` job id restore

## Running locally

1. Start API:

```bash
armorer ui-api --host 127.0.0.1 --port 8788
```

2. Start UI:

```bash
cd web/armorer-ui-selfhost
npm install
ARMORER_API_BASE=http://127.0.0.1:8788 npm run dev
```
