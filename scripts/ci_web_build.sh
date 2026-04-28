#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR/web/armorer-ui-selfhost"

echo "[ci] Installing web dependencies"
npm ci

echo "[ci] Building self-hosted UI"
npm run build
