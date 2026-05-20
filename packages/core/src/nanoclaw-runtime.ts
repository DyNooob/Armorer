import { tmpdir } from "node:os";
import { join } from "node:path";

function safeAlias(value: string): string {
  return String(value || "nanoclaw").replace(/[^a-zA-Z0-9_.-]+/g, "-");
}

export function nanoclawSocketDir(alias: string): string {
  return join(tmpdir(), `armorer-nanoclaw-${safeAlias(alias)}`);
}

export function nanoclawSocketEnv(alias: string): Record<string, string> {
  const socketDir = nanoclawSocketDir(alias);
  return {
    NANOCLAW_CLI_SOCKET_PATH: join(socketDir, "cli.sock"),
    NANOCLAW_SOCKET_PATH: join(socketDir, "ncl.sock")
  };
}

export function nanoclawShortSocketPatchScript(): string {
  return [
    "node --input-type=module <<'NODE'",
    "import fs from 'node:fs';",
    "function replaceOnce(path, needle, replacement) {",
    "  if (!fs.existsSync(path)) return;",
    "  let text = fs.readFileSync(path, 'utf8');",
    "  if (text.includes(replacement)) return;",
    "  if (!text.includes(needle)) throw new Error(`Could not patch ${path}; missing expected socket expression.`);",
    "  fs.writeFileSync(path, text.replace(needle, replacement));",
    "}",
    "replaceOnce('src/channels/cli.ts', \"return path.join(DATA_DIR, 'cli.sock');\", \"return process.env.NANOCLAW_CLI_SOCKET_PATH || path.join(DATA_DIR, 'cli.sock');\");",
    "replaceOnce('scripts/chat.ts', \"return path.join(DATA_DIR, 'cli.sock');\", \"return process.env.NANOCLAW_CLI_SOCKET_PATH || path.join(DATA_DIR, 'cli.sock');\");",
    "replaceOnce('src/cli/socket-client.ts', \"export const DEFAULT_SOCKET_PATH = path.join(DATA_DIR, 'ncl.sock');\", \"export const DEFAULT_SOCKET_PATH = process.env.NANOCLAW_SOCKET_PATH || path.join(DATA_DIR, 'ncl.sock');\");",
    "console.log('[armorer] Patched NanoClaw socket paths to support short Armorer runtime sockets.');",
    "NODE"
  ].join("\n");
}

export function nanoclawMaterializeLocalSecretsScript(): string {
  return [
    "node --input-type=module <<'NODE'",
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const token = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();",
    "if (!token) process.exit(0);",
    "if (/[\\r\\n]/.test(token)) throw new Error('TELEGRAM_BOT_TOKEN must be a single-line token.');",
    "function upsertEnv(file) {",
    "  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\\r?\\n/) : [];",
    "  const next = [];",
    "  let wrote = false;",
    "  for (const line of lines) {",
    "    if (!line) continue;",
    "    const key = line.split('=', 1)[0]?.trim();",
    "    if (key === 'TELEGRAM_BOT_TOKEN') {",
    "      if (!wrote) next.push(`TELEGRAM_BOT_TOKEN=${token}`);",
    "      wrote = true;",
    "      continue;",
    "    }",
    "    next.push(line);",
    "  }",
    "  if (!wrote) next.push(`TELEGRAM_BOT_TOKEN=${token}`);",
    "  fs.mkdirSync(path.dirname(file), { recursive: true });",
    "  fs.writeFileSync(file, `${next.join('\\n')}\\n`);",
    "}",
    "upsertEnv('.env');",
    "upsertEnv('data/env/env');",
    "console.log('[armorer] Materialized NanoClaw Telegram token for startup.');",
    "NODE"
  ].join("\n");
}

export function nanoclawScrubLocalSecretsScript(): string {
  return [
    "node --input-type=module <<'NODE'",
    "import fs from 'node:fs';",
    "const secretKeys = new Set(['TELEGRAM_BOT_TOKEN', 'SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET', 'DISCORD_BOT_TOKEN', 'DISCORD_APPLICATION_ID', 'DISCORD_PUBLIC_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'MINIMAX_API_KEY']);",
    "for (const file of ['.env', 'data/env/env']) {",
    "  if (!fs.existsSync(file)) continue;",
    "  const next = fs.readFileSync(file, 'utf8').split(/\\r?\\n/).filter((line) => {",
    "    const key = line.split('=', 1)[0]?.trim();",
    "    return !secretKeys.has(key);",
    "  }).filter(Boolean).join('\\n');",
    "  fs.writeFileSync(file, `${next}${next ? '\\n' : ''}`);",
    "}",
    "console.log('[armorer] Scrubbed local NanoClaw secret files; runtime secrets stay in Armorer Vault.');",
    "NODE"
  ].join("\n");
}
