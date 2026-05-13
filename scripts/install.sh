#!/usr/bin/env sh
set -eu

REPO_URL="${ARMORER_REPO_URL:-https://github.com/ArmorerLabs/Armorer.git}"
BRANCH="${ARMORER_BRANCH:-main}"
INSTALL_DIR="${ARMORER_INSTALL_DIR:-$HOME/.armorer/source}"
YES="0"
OPEN_UI="1"
PORT="${ARMORER_UI_PORT:-3000}"

log() {
  printf '%s\n' "$*"
}

fail() {
  printf 'Armorer install failed: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'USAGE'
Install Armorer and open the local UI.

Usage:
  curl -fsSL https://armorerlabs.com/install | sh
  curl -fsSL https://armorerlabs.com/install | sh -s -- --yes

Options:
  --yes          Use safe defaults and avoid prompts.
  --no-open      Do not open the browser after setup.
  --repo URL     Git repository to install from.
  --branch NAME  Git branch to install from.
  --dir PATH     Managed source checkout directory.
  --port PORT    Local UI port. Defaults to 3000.
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --yes|-y)
      YES="1"
      ;;
    --no-open)
      OPEN_UI="0"
      ;;
    --repo)
      shift
      [ "$#" -gt 0 ] || fail "--repo needs a URL"
      REPO_URL="$1"
      ;;
    --branch)
      shift
      [ "$#" -gt 0 ] || fail "--branch needs a name"
      BRANCH="$1"
      ;;
    --dir)
      shift
      [ "$#" -gt 0 ] || fail "--dir needs a path"
      INSTALL_DIR="$1"
      ;;
    --port)
      shift
      [ "$#" -gt 0 ] || fail "--port needs a value"
      PORT="$1"
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      fail "unknown option: $1"
      ;;
  esac
  shift
done

case "$(uname -s)" in
  Darwin)
    OS="darwin"
    ;;
  Linux)
    OS="linux"
    ;;
  *)
    fail "unsupported OS: $(uname -s). Use the DMG or Windows installer when available."
    ;;
esac

# Prefer Homebrew's modern Docker CLI on Apple Silicon. Older Docker Desktop
# clients in /usr/local/bin can fail against current Colima engines.
if [ "$OS" = "darwin" ]; then
  PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
else
  PATH="$HOME/.local/bin:$PATH"
fi
export PATH

confirm() {
  prompt="$1"
  if [ "$YES" = "1" ]; then
    return 0
  fi
  printf '%s [y/N] ' "$prompt"
  read ans || ans=""
  case "$ans" in
    y|Y|yes|YES)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

have() {
  command -v "$1" >/dev/null 2>&1
}

ensure_homebrew() {
  if have brew; then
    return 0
  fi
  [ "$OS" = "darwin" ] || return 1
  confirm "Homebrew is required to install the open-source container runtime. Install Homebrew now?" || fail "Homebrew is required on macOS when dependencies are missing."
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
  PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
  export PATH
  have brew || fail "Homebrew install did not put brew on PATH"
}

docker_works() {
  docker version >/dev/null 2>&1 && docker compose version >/dev/null 2>&1
}

colima_docker_works() {
  have colima || return 1
  colima status >/dev/null 2>&1 || return 1
  docker context use colima >/dev/null 2>&1 || return 1
  docker_works
}

ensure_macos_runtime() {
  if colima_docker_works; then
    return 0
  fi

  ensure_homebrew
  log "Installing Armorer's macOS container runtime: Colima..."
  brew install colima docker docker-compose

  if ! colima status >/dev/null 2>&1; then
    log "Starting Colima..."
    colima start --cpu "${ARMORER_COLIMA_CPU:-4}" --memory "${ARMORER_COLIMA_MEMORY:-8}" --disk "${ARMORER_COLIMA_DISK:-40}"
  fi

  docker context use colima >/dev/null 2>&1 || true
  colima_docker_works || fail "Docker is still unavailable after starting Colima"
}

ensure_node() {
  if have node && have corepack; then
    return 0
  fi
  if [ "$OS" = "darwin" ]; then
    ensure_homebrew
    log "Installing Node.js for the local Armorer UI..."
    brew install node
    have node && have corepack || fail "Node.js install did not put node/corepack on PATH"
    return 0
  fi
  fail "Node.js 22+ with corepack is required. Install Node.js, then rerun this installer."
}

ensure_onecli() {
  if have onecli && onecli --help >/dev/null 2>&1; then
    return 0
  fi

  log "Installing OneCLI for Armorer credential storage..."
  curl -fsSL https://onecli.sh/cli/install | sh
  PATH="$HOME/.local/bin:$HOME/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"
  export PATH

  if have onecli && onecli --help >/dev/null 2>&1; then
    return 0
  fi

  cat >&2 <<'ONECLI_INSTALL_FAILED'
OneCLI did not appear on PATH after installation.

Armorer uses OneCLI as its default credential backend. Install OneCLI manually,
make sure `onecli --help` works, then rerun the Armorer installer.
ONECLI_INSTALL_FAILED
  exit 1
}

ensure_linux_runtime() {
  if docker_works; then
    return 0
  fi
  cat >&2 <<'LINUX_DOCKER'
Docker is not available.

Install Docker Engine and Compose for your Linux distribution, then run:

  docker run --rm hello-world

After that, rerun the Armorer installer.
LINUX_DOCKER
  exit 1
}

ensure_git() {
  if have git; then
    return 0
  fi
  if [ "$OS" = "darwin" ]; then
    ensure_homebrew
    brew install git
  else
    fail "git is required. Install git with your package manager, then rerun this installer."
  fi
}

sync_source() {
  mkdir -p "$(dirname "$INSTALL_DIR")"
  if [ -d "$INSTALL_DIR/.git" ]; then
    log "Updating Armorer source in $INSTALL_DIR..."
    git -C "$INSTALL_DIR" fetch --depth 1 origin "$BRANCH"
    git -C "$INSTALL_DIR" checkout "$BRANCH"
    git -C "$INSTALL_DIR" reset --hard "origin/$BRANCH"
  elif [ -e "$INSTALL_DIR" ]; then
    fail "$INSTALL_DIR exists but is not a git checkout"
  else
    log "Downloading Armorer..."
    git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
  fi
}

main() {
  log "Installing Armorer..."
  ensure_git
  if [ "$OS" = "darwin" ]; then
    ensure_macos_runtime
  else
    ensure_linux_runtime
  fi
  ensure_node
  ensure_onecli
  sync_source

  cd "$INSTALL_DIR"
  log "Installing TypeScript dependencies..."
  corepack enable
  corepack pnpm install --frozen-lockfile
  corepack pnpm build
  corepack pnpm --filter armorer-ui-selfhost build

  log "Starting Armorer UI on http://127.0.0.1:$PORT ..."
  mkdir -p "$HOME/.armorer"
  if [ -f "$HOME/.armorer/ui.pid" ]; then
    old_pid="$(cat "$HOME/.armorer/ui.pid" 2>/dev/null || true)"
    if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
      kill "$old_pid" 2>/dev/null || true
    fi
  fi
  (PORT="$PORT" corepack pnpm start > "$HOME/.armorer/ui.log" 2>&1 & echo "$!" > "$HOME/.armorer/ui.pid")
  if [ "$OPEN_UI" = "1" ]; then
    if [ "$OS" = "darwin" ]; then
      open "http://127.0.0.1:$PORT" >/dev/null 2>&1 || true
    else
      xdg-open "http://127.0.0.1:$PORT" >/dev/null 2>&1 || true
    fi
  fi
  log "Armorer is ready at http://127.0.0.1:$PORT"
}

main "$@"
