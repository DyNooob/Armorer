#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

ARMORER_BIN="${ARMORER_BIN:-uv run armorer}"
AGENT_ALIAS="${AGENT_ALIAS:-openclaw}"
PROVIDER="${PROVIDER:-openrouter}"
MODEL="${MODEL:-qwen/qwen3.6-plus:free}"
LOG_DIR="${LOG_DIR:-$REPO_ROOT/.artifacts/verify-openclaw-e2e}"
SYNC_ENV="${SYNC_ENV:-0}"
INSTALL_IF_MISSING="${INSTALL_IF_MISSING:-1}"
CONFIGURE_OPENCLAW="${CONFIGURE_OPENCLAW:-0}"
SKIP_BIND="${SKIP_BIND:-1}"
SKIP_DOCTOR="${SKIP_DOCTOR:-0}"
STRICT_DOCTOR="${STRICT_DOCTOR:-0}"
FEATURE_VERIFY_CMD="${FEATURE_VERIFY_CMD:-}"

mkdir -p "$LOG_DIR"

LAST_LOG=""

run_and_capture() {
  local step="$1"
  shift
  local logfile="$LOG_DIR/${step}.log"
  LAST_LOG="$logfile"
  echo
  echo "==> $step"
  echo "+ $*"
  {
    printf '$ %s\n' "$*"
    "$@"
  } 2>&1 | tee "$logfile"
}

require_cmd() {
  local name="$1"
  if ! command -v "$name" >/dev/null 2>&1; then
    echo "Missing required command: $name" >&2
    exit 1
  fi
}

armorer_cmd() {
  # Intentionally split on spaces because ARMORER_BIN is a simple command prefix.
  # shellcheck disable=SC2206
  local parts=( $ARMORER_BIN )
  "${parts[@]}" "$@"
}

agent_installed() {
  local logfile="$LOG_DIR/list-precheck.log"
  LAST_LOG="$logfile"
  {
    printf '$ %s\n' "$ARMORER_BIN list"
    armorer_cmd list
  } 2>&1 | tee "$logfile"
  grep -Eq "(^|[[:space:]])${AGENT_ALIAS}([[:space:]]|$)" "$logfile"
}

doctor_has_findings() {
  local logfile="$1"
  grep -Eq '(^|[[:space:]])ERROR:|(^|[[:space:]])WARN(ING)?:' "$logfile"
}

require_cmd git
require_cmd docker
require_cmd uv

if [[ "$SYNC_ENV" == "1" ]]; then
  run_and_capture "uv-sync" uv sync
fi

run_and_capture "core-status" bash -lc "cd \"$REPO_ROOT\" && $ARMORER_BIN core status"

if ! agent_installed; then
  if [[ "$INSTALL_IF_MISSING" != "1" ]]; then
    echo "Agent '$AGENT_ALIAS' is not installed and INSTALL_IF_MISSING=0." >&2
    exit 1
  fi
  run_and_capture "install-agent" bash -lc "cd \"$REPO_ROOT\" && $ARMORER_BIN install \"$AGENT_ALIAS\" --yes --skip-scan"
fi

run_and_capture "list-agents" bash -lc "cd \"$REPO_ROOT\" && $ARMORER_BIN list"

if [[ "$CONFIGURE_OPENCLAW" == "1" ]]; then
  configure_cmd=(bash -lc "cd \"$REPO_ROOT\" && $ARMORER_BIN app configure \"$AGENT_ALIAS\" --provider \"$PROVIDER\" --model \"$MODEL\"")
  if [[ "$SKIP_BIND" == "1" ]]; then
    configure_cmd=(bash -lc "cd \"$REPO_ROOT\" && $ARMORER_BIN app configure \"$AGENT_ALIAS\" --provider \"$PROVIDER\" --model \"$MODEL\" --skip-bind")
  fi
  run_and_capture "configure-openclaw" "${configure_cmd[@]}"
fi

run_and_capture "run-status" bash -lc "cd \"$REPO_ROOT\" && $ARMORER_BIN run \"$AGENT_ALIAS\" status"

if [[ "$SKIP_DOCTOR" != "1" ]]; then
  run_and_capture "run-doctor" bash -lc "cd \"$REPO_ROOT\" && $ARMORER_BIN run \"$AGENT_ALIAS\" doctor"
  if [[ "$STRICT_DOCTOR" == "1" ]] && doctor_has_findings "$LAST_LOG"; then
    echo "Doctor reported warnings or errors in strict mode. See $LAST_LOG" >&2
    exit 1
  fi
fi

if [[ -n "$FEATURE_VERIFY_CMD" ]]; then
  run_and_capture "feature-verify" bash -lc "cd \"$REPO_ROOT\" && $FEATURE_VERIFY_CMD"
fi

echo
echo "Verification complete."
echo "Logs written to: $LOG_DIR"
