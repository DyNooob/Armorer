import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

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

export interface NanoclawManagedRuntimeScriptOptions {
  alias: string;
  hostStateDir: string;
  pidPath: string;
  statePath: string;
  logPath: string;
  command?: string;
  forceRestart?: boolean;
  readinessTimeoutMs?: number;
  restartMessage?: string;
  alreadyRunningMessage?: string;
  startedMessage?: string;
  exitedMessage?: string;
}

export function nanoclawManagedRuntimeScript(options: NanoclawManagedRuntimeScriptOptions): string {
  const socketEnv = nanoclawSocketEnv(options.alias);
  const command = options.command || "node dist/index.js";
  const timeoutMs = Number.isFinite(options.readinessTimeoutMs) ? Math.max(1000, Number(options.readinessTimeoutMs)) : 15000;
  const restartMessage = options.restartMessage || `[armorer-ts] Found existing ${options.alias} host process; restarting cleanly.`;
  const alreadyRunningMessage = options.alreadyRunningMessage || `[armorer-ts] ${options.alias} is already running as host process.`;
  const startedMessage = options.startedMessage || `[armorer-ts] Started ${options.alias} as host process.`;
  const exitedMessage = options.exitedMessage || `[armorer-ts] ${options.alias} exited during startup; see ${options.logPath}.`;
  return [
    `mkdir -p ${sh(options.hostStateDir)}`,
    `mkdir -p ${sh(dirname(socketEnv.NANOCLAW_CLI_SOCKET_PATH || ""))}`,
    `mkdir -p ${sh(dirname(socketEnv.NANOCLAW_SOCKET_PATH || ""))}`,
    `export NANOCLAW_CLI_SOCKET_PATH=${sh(socketEnv.NANOCLAW_CLI_SOCKET_PATH || "")}`,
    `export NANOCLAW_SOCKET_PATH=${sh(socketEnv.NANOCLAW_SOCKET_PATH || "")}`,
    "armorer_wait_nanoclaw_socket(){",
    "node --input-type=commonjs - \"$pid\" \"$NANOCLAW_CLI_SOCKET_PATH\" \"$log_file\" " + sh(String(timeoutMs)) + " <<'NODE'",
    "const fs = require('node:fs');",
    "const net = require('node:net');",
    "const [pidRaw, socketPath, logPath, timeoutRaw] = process.argv.slice(2);",
    "const pid = Number(pidRaw);",
    "const timeoutMs = Number(timeoutRaw || 15000);",
    "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));",
    "function alive() {",
    "  if (!Number.isFinite(pid) || pid <= 0) return false;",
    "  try { process.kill(pid, 0); return true; } catch { return false; }",
    "}",
    "function canConnect() {",
    "  return new Promise((resolve) => {",
    "    const socket = net.connect(socketPath);",
    "    let settled = false;",
    "    function finish(ok) {",
    "      if (settled) return;",
    "      settled = true;",
    "      socket.destroy();",
    "      resolve(ok);",
    "    }",
    "    socket.setTimeout(300);",
    "    socket.on('connect', () => finish(true));",
    "    socket.on('error', () => finish(false));",
    "    socket.on('timeout', () => finish(false));",
    "  });",
    "}",
    "async function main() {",
    "const deadline = Date.now() + timeoutMs;",
    "while (Date.now() < deadline) {",
    "  if (!alive()) {",
    "    console.error(`[armorer] NanoClaw runtime exited before the CLI socket was ready. Check ${logPath}.`);",
    "    process.exit(3);",
    "  }",
    "  if (fs.existsSync(socketPath) && await canConnect()) process.exit(0);",
    "  await sleep(250);",
    "}",
    "  console.error(`[armorer] NanoClaw daemon did not open CLI socket at ${socketPath}; see ${logPath}.`);",
    "  process.exit(4);",
    "}",
    "main().catch((err) => {",
    "  console.error(err);",
    "  process.exit(1);",
    "});",
    "NODE",
    "}",
    "armorer_start_nanoclaw_runtime(){",
    `  pid_file=${sh(options.pidPath)}`,
    `  state_file=${sh(options.statePath)}`,
    `  log_file=${sh(options.logPath)}`,
    "  recorded_pids=''",
    "  [ -f \"$pid_file\" ] && recorded_pids=\"$recorded_pids $(cat \"$pid_file\" || true)\"",
    "  [ -f \"$state_file\" ] && recorded_pids=\"$recorded_pids $(node -e \"try{console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).pid||'')}catch{}\" \"$state_file\")\"",
    "  alive_pids=''",
    "  for candidate in $recorded_pids; do",
    "    if [ -n \"$candidate\" ] && kill -0 \"$candidate\" 2>/dev/null; then alive_pids=\"$alive_pids $candidate\"; fi",
    "  done",
    "  alive_pids=\"$(printf '%s\\n' $alive_pids | sort -n -u | tr '\\n' ' ' | sed 's/[[:space:]]*$//')\"",
    "  alive_count=0",
    "  [ -n \"$alive_pids\" ] && alive_count=\"$(printf '%s\\n' $alive_pids | wc -w | tr -d ' ')\"",
    options.forceRestart ? "" : "  if [ \"$alive_count\" = \"1\" ]; then",
    options.forceRestart ? "" : "    pid=\"$alive_pids\"",
    options.forceRestart ? "" : "    printf '%s' \"$pid\" > \"$pid_file\"",
    options.forceRestart ? "" : `    node -e ${sh("const fs=require('fs'); const p=process.argv[1]; const row={pid:Number(process.argv[2]),log_path:process.argv[3],started_at:Date.now()/1000}; fs.mkdirSync(require('path').dirname(p),{recursive:true}); fs.writeFileSync(p, JSON.stringify(row,null,2)+'\\n');")} "$state_file" "$pid" "$log_file"`,
    options.forceRestart ? "" : `    printf '%s\\n' ${sh(alreadyRunningMessage)}`,
    options.forceRestart ? "" : "    armorer_wait_nanoclaw_socket",
    options.forceRestart ? "" : "    return 0",
    options.forceRestart ? "" : "  fi",
    "  if [ \"$alive_count\" -gt \"0\" ]; then",
    `    printf '%s\\n' ${sh(restartMessage)}`,
    "    for pid in $alive_pids; do kill \"$pid\" || true; done",
    "    sleep 2",
    "  fi",
    "  rm -f \"$pid_file\" \"$state_file\"",
    "  rm -f data/circuit-breaker.json data/cli.sock data/ncl.sock \"$NANOCLAW_CLI_SOCKET_PATH\" \"$NANOCLAW_SOCKET_PATH\"",
    `  nohup bash -c ${sh(`exec ${command}`)} >> "$log_file" 2>&1 &`,
    "  pid=$!",
    "  printf '%s' \"$pid\" > \"$pid_file\"",
    `  node -e ${sh("const fs=require('fs'); const p=process.argv[1]; const row={pid:Number(process.argv[2]),log_path:process.argv[3],started_at:Date.now()/1000}; fs.mkdirSync(require('path').dirname(p),{recursive:true}); fs.writeFileSync(p, JSON.stringify(row,null,2)+'\\n');")} "$state_file" "$pid" "$log_file"`,
    "  if ! kill -0 \"$pid\" 2>/dev/null; then",
    "    rm -f \"$pid_file\" \"$state_file\"",
    `    printf '%s\\n' ${sh(exitedMessage)} >&2`,
    "    exit 3",
    "  fi",
    "  armorer_wait_nanoclaw_socket",
    `  printf '%s\\n' ${sh(startedMessage)}`,
    "}",
    "armorer_start_nanoclaw_runtime"
  ].filter(Boolean).join("\n");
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

function sh(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}
