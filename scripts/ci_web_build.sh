#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR/web/armorer-ui-selfhost"

echo "[ci] Installing workspace dependencies"
cd "$ROOT_DIR"
corepack enable
pnpm install --frozen-lockfile

echo "[ci] Building self-hosted UI"
pnpm --filter armorer-ui-selfhost build
