# Dockerfile Patterns

## Multi-Stage Builds
- Use multi-stage builds to keep final images small:
  ```
  FROM node:18 AS builder
  WORKDIR /app
  COPY package*.json ./
  RUN npm ci
  COPY . .
  RUN npm run build

  FROM node:18-alpine
  WORKDIR /app
  COPY --from=builder /app/dist ./dist
  COPY --from=builder /app/node_modules ./node_modules
  CMD ["node", "dist/index.js"]
  ```
- Build stage installs dev dependencies and compiles; final stage only copies the output

## Cache Optimisation
- Copy dependency files (`package.json`, `requirements.txt`, `go.mod`) BEFORE copying source code
- Docker caches each layer — if dependencies don't change, `npm install` is skipped
- Order: base → dependencies → source → build

## Common Base Images
| Language | Production | Development |
|----------|-----------|-------------|
| Node.js  | `node:18-alpine` | `node:18` |
| Python   | `python:3.12-slim` | `python:3.12` |
| Go       | `golang:1.22-alpine` | `golang:1.22` |
| Rust     | `rust:1-alpine` (build) → `alpine:3` (run) | `rust:1` |
| Java     | `eclipse-temurin:21-jre-alpine` | `eclipse-temurin:21-jdk` |

## Build Arguments
- Use `ARG` for build-time variables (e.g. versions, flags):
  ```
  ARG NODE_ENV=production
  ENV NODE_ENV=$NODE_ENV
  ```
- In `docker-compose.yml`:
  ```yaml
  build:
    context: .
    args:
      NODE_ENV: production
  ```

## Common Antipatterns
- **Running as root**: Add `USER node` or `USER 1000` in the Dockerfile
- **Using `latest` tag**: Always pin versions (`node:18.19`, not `node:latest`)
- **ADD instead of COPY**: Use `COPY` unless you need URL download or tar extraction
- **No .dockerignore**: Always create `.dockerignore` to exclude `node_modules/`, `.git/`, `.env`, etc.
- **Single-layer RUN**: Chain related commands with `&&` to reduce layers:
  ```
  RUN apt-get update && apt-get install -y curl && rm -rf /var/lib/apt/lists/*
  ```

## build: Directive in docker-compose.yml
- `build: .` — uses `Dockerfile` in the current directory
- `build: ./path/to/dir` — uses `Dockerfile` in that directory
- Explicit form:
  ```yaml
  build:
    context: .
    dockerfile: Dockerfile.prod
    args:
      VERSION: "1.2.3"
  ```
- `context:` points to the build context directory (for COPY commands), NOT the Dockerfile itself
