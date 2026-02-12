# AutoGPT (Platform) Knowledge Base

AutoGPT (specifically the platform version) has a complex Docker setup involving multiple networks, nested `extends`, and dependencies on Supabase.

## Prerequisites
- Node.js & NPM
- Docker & Docker Compose
- PNPM (for frontend development)
- Poetry (for backend development)

## Deployment

### Quick Setup (Recommended for Local-Host)
```bash
# macOS/Linux
curl -fsSL https://setup.agpt.co/install.sh -o install.sh && bash install.sh
```

### Manual Setup
1. **Clone & Navigate:**
   ```bash
   git clone https://github.com/Significant-Gravitas/AutoGPT.git
   cd AutoGPT/autogpt_platform
   ```

2. **Initialize Environment:**
   Run the platform's initialization if available, or manually copy defaults:
   ```bash
   cp .env.default .env
   cp backend/.env.default backend/.env
   cp frontend/.env.default frontend/.env
   touch db/docker/.env
   ```

3. **Apply Compatibility Fixes:**
   If `docker compose config` fails, apply the troubleshooting fixes (see below) to:
   - `autogpt_platform/docker-compose.platform.yml`
   - `autogpt_platform/db/docker/docker-compose.yml`

4. **Start Stack:**
   ```bash
   docker compose up -d --build
   ```

### Makefile Reference (Within `autogpt_platform`)
Use these commands for common tasks instead of calling Docker directly when possible:

| Command | Action |
| --- | --- |
| `make start-core` | Start Supabase, Redis, RabbitMQ (background) |
| `make stop-core` | Stop the core services |
| `make logs-core` | Tail core service logs |
| `make format` | Format & lint backend (Python) and frontend (TS) |
| `make migrate` | Run backend database migrations |
| `make run-backend` | Run FastAPI server (requires local environment) |
| `make run-frontend` | Run Next.js dev server (requires local environment) |

## Configuration & Health

### Ports
- **Frontend UI**: 3000
- **REST API Server**: 8006
- **Websocket Server**: 8001
- **Supabase (Kong)**: 8000

### Encryption Keys
To generate a new encryption key for `ENCRYPTION_KEY` in `.env`:
```bash
# Via Poetry
cd backend && poetry run cli gen-encrypt-key
# OR via Python
python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
```

### Windows/WSL2 Warning
When installing on Windows, **WSL 2** is mandatory. Using Hyper-V often causes `supabase-db` to remain unhealthy. Ensure "Use the WSL 2 based engine" is checked in Docker Desktop settings.

## Troubleshooting

### 1. Docker Compose Compatibility (`env_file` syntax)
**Error:** `expected type 'string', got unconvertible type 'map[string]interface {}'`
AutoGPT uses map-style `env_file` syntax (supported in v2.24+) which fails on older versions.

**Fix:** Convert maps to plain string lists:
```yaml
# Replace map syntax with string:
- path: .env
  required: false
# ...with:
- .env
```

### 2. Missing Environment Files
When using string-list syntax for `env_file` on older versions, **all files are mandatory**. Ensure these exist (even if empty):
- `.env`
- `backend/.env`
- `frontend/.env`
- `db/docker/.env`

### 3. Startup Order & Dependencies
- `migrate` service MUST complete successfully before `rest_server` or `executor` can run.
- `db` MUST be healthy before `migrate` starts. Check logs via `docker compose logs -f migrate`.
