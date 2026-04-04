#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

export ARMORER_SANDBOX="${ARMORER_SANDBOX:-0}"

echo "[ci] Running curated Python test suite"
uv run pytest -q \
  tests/test_github_issue_workflow.py \
  tests/test_github_pipeline_runner.py \
  tests/test_github_pipeline_config.py \
  tests/test_rebuild_command.py \
  tests/test_skill_packaging.py \
  tests/test_main_run.py \
  -k 'github or workflow_hint or registers_github_group'

echo "[ci] Verifying CLI help in host mode"
uv run armorer --help >/tmp/armorer-ci-help.txt
grep -q "Armorer: Secure AI Agent Orchestrator" /tmp/armorer-ci-help.txt

echo "[ci] Verifying offline GitHub issue planning"
tmp_issue="$(mktemp)"
cat >"$tmp_issue" <<'EOF'
What:
Add a startup banner.

Expected:
- Running `armorer` prints the banner.

How to test:
- Run `armorer`.
EOF
uv run python -m armorer.main github plan \
  --repo SecureNeural/Armorer \
  --issue-number 999 \
  --title "CI smoke issue" \
  --body-file "$tmp_issue" \
  --format json >/tmp/armorer-ci-plan.json
rm -f "$tmp_issue"
grep -q '"branch_name": "codex/issue-999-ci-smoke-issue"' /tmp/armorer-ci-plan.json

echo "[ci] Integration smoke checks passed"
