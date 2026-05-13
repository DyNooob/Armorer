#!/usr/bin/env bash
set -euo pipefail

bot_login="${1:-armorer-bot}"
display_name="${ARMORER_GIT_AUTHOR_NAME:-Armorer}"

if ! command -v gh >/dev/null 2>&1; then
  echo "GitHub CLI is required. Install gh and authenticate before running this script." >&2
  exit 1
fi

if ! command -v git >/dev/null 2>&1; then
  echo "git is required." >&2
  exit 1
fi

if ! git rev-parse --show-toplevel >/dev/null 2>&1; then
  echo "Run this from inside the Armorer git repository." >&2
  exit 1
fi

repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"

if ! bot_json="$(gh api "users/${bot_login}" 2>/dev/null)"; then
  cat >&2 <<EOF
GitHub user '${bot_login}' was not found.

Create the machine-user account first, set its display name to '${display_name}',
invite it to ArmorerLabs/Armorer, then rerun:

  scripts/git/configure-armorer-identity.sh ${bot_login}
EOF
  exit 2
fi

bot_id="$(printf '%s' "$bot_json" | node -e 'let data=""; process.stdin.on("data", c => data += c); process.stdin.on("end", () => { const parsed = JSON.parse(data); process.stdout.write(String(parsed.id || "")); });')"
resolved_login="$(printf '%s' "$bot_json" | node -e 'let data=""; process.stdin.on("data", c => data += c); process.stdin.on("end", () => { const parsed = JSON.parse(data); process.stdout.write(String(parsed.login || "")); });')"
if [[ -z "$bot_id" || -z "$resolved_login" ]]; then
  echo "GitHub did not return a valid user for '${bot_login}'." >&2
  exit 2
fi
bot_email="${bot_id}+${resolved_login}@users.noreply.github.com"

git config user.name "$display_name"
git config user.email "$bot_email"

cat <<EOF
Configured local git identity for this repository:

  user.name  = $(git config user.name)
  user.email = $(git config user.email)

Future commits from this clone will be authored as '${display_name}' and should
link to '${resolved_login}' on GitHub once that account owns the noreply email.
EOF
