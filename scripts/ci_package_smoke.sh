#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

export ARMORER_SANDBOX="${ARMORER_SANDBOX:-0}"

rm -rf dist
echo "[ci] Building source and wheel distributions"
uv build

wheel_path="$(find dist -maxdepth 1 -name 'armorer-*.whl' | head -n 1)"
if [[ -z "${wheel_path}" ]]; then
  echo "[ci] No wheel artifact was produced" >&2
  exit 1
fi

venv_dir="$(mktemp -d)"
python -m venv "$venv_dir"
"$venv_dir/bin/pip" install "$wheel_path" >/tmp/armorer-package-install.log
"$venv_dir/bin/armorer" --help >/tmp/armorer-package-help.txt
grep -q "Armorer: Secure AI Agent Orchestrator" /tmp/armorer-package-help.txt
rm -rf "$venv_dir"

echo "[ci] Package smoke checks passed"
