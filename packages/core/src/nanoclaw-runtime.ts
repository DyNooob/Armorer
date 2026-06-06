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

export function nanoclawPinnedPnpmInstallCommand(): string {
  const resolvePinnedVersion = [
    "const fallback = '10.18.3';",
    "const raw = String(require('./package.json').packageManager || '');",
    "const match = /^pnpm@(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)(?:\\+.*)?$/.exec(raw);",
    "process.stdout.write(match ? match[1] : fallback);"
  ].join(" ");
  return [
    `_armorer_pnpm_version="$(node -e ${sh(resolvePinnedVersion)})"`,
    "_armorer_pnpm_current=\"$(pnpm --version 2>/dev/null || true)\"",
    "if [ \"$_armorer_pnpm_current\" != \"$_armorer_pnpm_version\" ]; then",
    "  if command -v corepack >/dev/null 2>&1; then",
    "    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack prepare \"pnpm@$_armorer_pnpm_version\" --activate || true",
    "  fi",
    "fi",
    "_armorer_pnpm_current=\"$(pnpm --version 2>/dev/null || true)\"",
    "if [ \"$_armorer_pnpm_current\" != \"$_armorer_pnpm_version\" ]; then npm install --global --force \"pnpm@$_armorer_pnpm_version\"; fi",
    "pnpm --version | grep -Fx \"$_armorer_pnpm_version\""
  ].join("\n");
}

export interface NanoclawManagedRuntimeScriptOptions {
  alias: string;
  hostStateDir: string;
  pidPath: string;
  statePath: string;
  logPath: string;
  command?: string;
  nativeModules?: string[];
  forceRestart?: boolean;
  readinessTimeoutMs?: number;
  restartMessage?: string;
  alreadyRunningMessage?: string;
  startedMessage?: string;
  exitedMessage?: string;
}

export function nanoclawManagedRuntimeScript(options: NanoclawManagedRuntimeScriptOptions): string {
  const socketEnv = nanoclawSocketEnv(options.alias);
  const rawCommand = options.command || "node dist/index.js";
  // Rewrite a bare `node <...>` command to use the Armorer-resolved Node binary
  // so PATH ordering cannot cause a native-module ABI mismatch at spawn time.
  const command = /^node\s/.test(rawCommand)
    ? rawCommand.replace(/^node\s/, '"${ARMORER_NANOCLAW_NODE_RESOLVED:-node}" ')
    : rawCommand;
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
    // Pin all inline Node calls inside this script to the same resolved binary
    // so the readiness probe and state helpers use the same ABI as the daemon.
    '_armorer_node="${ARMORER_NANOCLAW_NODE_RESOLVED:-node}"',
    "armorer_wait_nanoclaw_socket(){",
    '"$_armorer_node" --input-type=commonjs - "$pid" "$NANOCLAW_CLI_SOCKET_PATH" "$log_file" ' + sh(String(timeoutMs)) + " <<'NODE'",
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
    "  armorer_discover_nanoclaw_pids(){",
    "    \"$_armorer_node\" --input-type=commonjs - <<'NODE'",
    "const fs = require('node:fs');",
    "const { spawnSync } = require('node:child_process');",
    "const cwd = process.cwd();",
    "const seen = new Set();",
    "function emit(pid) {",
    "  const value = String(pid || '').trim();",
    "  if (!/^\\d+$/.test(value) || seen.has(value)) return;",
    "  seen.add(value);",
    "  console.log(value);",
    "}",
    "function sameCwdWithLsof(pid) {",
    "  const out = spawnSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8' });",
    "  if (out.status !== 0) return false;",
    "  return String(out.stdout || '').split(/\\r?\\n/).some((line) => line === `n${cwd}`);",
    "}",
    "try {",
    "  for (const pid of fs.readdirSync('/proc').filter((name) => /^\\d+$/.test(name))) {",
    "    try {",
    "      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\\0/g, ' ').trim();",
    "      const pcwd = fs.readlinkSync(`/proc/${pid}/cwd`);",
    "      const isRuntime = pcwd === cwd && /(^|\\s)(?:\\S*\\/)?node\\s+dist\\/index\\.js(?:\\s|$)/.test(cmd);",
    "      if (isRuntime) emit(pid);",
    "    } catch {}",
    "  }",
    "} catch {}",
    "const ps = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });",
    "if (ps.status === 0) {",
    "  for (const line of String(ps.stdout || '').split(/\\r?\\n/)) {",
    "    const match = line.match(/^\\s*(\\d+)\\s+(.+)$/);",
    "    if (!match) continue;",
    "    const [, pid, cmd] = match;",
    "    if (!/(^|\\s)(?:\\S*\\/)?node\\s+dist\\/index\\.js(?:\\s|$)/.test(cmd)) continue;",
    "    if (sameCwdWithLsof(pid)) emit(pid);",
    "  }",
    "}",
    "NODE",
    "  }",
    "  recorded_pids=''",
    "  [ -f \"$pid_file\" ] && recorded_pids=\"$recorded_pids $(cat \"$pid_file\" || true)\"",
    "  [ -f \"$state_file\" ] && recorded_pids=\"$recorded_pids $(\"$_armorer_node\" -e \"try{console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).pid||'')}catch{}\" \"$state_file\")\"",
    "  recorded_pids=\"$recorded_pids $(armorer_discover_nanoclaw_pids)\"",
    "  alive_pids=''",
    "  for candidate in $recorded_pids; do",
    "    if [ -n \"$candidate\" ] && kill -0 \"$candidate\" 2>/dev/null; then alive_pids=\"$alive_pids $candidate\"; fi",
    "  done",
    "  alive_pids=\"$(printf '%s\\n' $alive_pids | sort -n -u | tr '\\n' ' ' | sed 's/[[:space:]]*$//')\"",
    "  alive_count=0",
    "  [ -n \"$alive_pids\" ] && alive_count=\"$(printf '%s\\n' $alive_pids | wc -w | tr -d ' ')\"",
    options.forceRestart ? "" : "  if [ \"$alive_count\" = \"1\" ] && [ \"${ARMORER_NANOCLAW_FORCE_RESTART:-0}\" != \"1\" ]; then",
    options.forceRestart ? "" : "    pid=\"$alive_pids\"",
    options.forceRestart ? "" : "    printf '%s' \"$pid\" > \"$pid_file\"",
    options.forceRestart ? "" : `    "$_armorer_node" -e ${sh("const fs=require('fs'); const p=process.argv[1]; const row={pid:Number(process.argv[2]),log_path:process.argv[3],started_at:Date.now()/1000}; fs.mkdirSync(require('path').dirname(p),{recursive:true}); fs.writeFileSync(p, JSON.stringify(row,null,2)+'\\n');")} "$state_file" "$pid" "$log_file"`,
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
    `  pid="$("$_armorer_node" --input-type=module - "$log_file" ${sh(command)} <<'NODE'`,
    "import fs from 'node:fs';",
    "import { spawn } from 'node:child_process';",
    "const [logPath, command] = process.argv.slice(2);",
    "const fd = fs.openSync(logPath, 'a');",
    "const child = spawn(command, {",
    "  shell: true,",
    "  detached: true,",
    "  cwd: process.cwd(),",
    "  env: process.env,",
    "  stdio: ['ignore', fd, fd]",
    "});",
    "child.unref();",
    "console.log(child.pid || '');",
    "NODE",
    `  )"`,
    "  if [ -z \"$pid\" ]; then",
    `    printf '%s\\n' ${sh(exitedMessage)} >&2`,
    "    exit 3",
    "  fi",
    "  printf '%s' \"$pid\" > \"$pid_file\"",
    `  "$_armorer_node" -e ${sh("const fs=require('fs'); const p=process.argv[1]; const row={pid:Number(process.argv[2]),log_path:process.argv[3],started_at:Date.now()/1000}; fs.mkdirSync(require('path').dirname(p),{recursive:true}); fs.writeFileSync(p, JSON.stringify(row,null,2)+'\\n');")} "$state_file" "$pid" "$log_file"`,
    "  if ! kill -0 \"$pid\" 2>/dev/null; then",
    "    rm -f \"$pid_file\" \"$state_file\"",
    `    printf '%s\\n' ${sh(exitedMessage)} >&2`,
    "    exit 3",
    "  fi",
    "  armorer_wait_nanoclaw_socket",
    `  printf '%s\\n' ${sh(startedMessage)}`,
    "}",
    ...(options.nativeModules && options.nativeModules.length > 0
      ? [
          '_armorer_node_dir="$(dirname "$_armorer_node")"',
          "armorer_verify_native(){",
          '  local mod="$1"',
          '  "$_armorer_node" -e "require(\'$mod\')" 2>/dev/null && return 0',
          "  printf '[armorer-ts] Native module %s missing; rebuilding...\\n' \"$mod\" >&2",
          '  PATH="$_armorer_node_dir:$PATH" pnpm rebuild "$mod" 2>&1 || true',
          "}",
          ...options.nativeModules.map((mod) => `armorer_verify_native ${sh(mod)}`)
        ]
      : []),
    "armorer_start_nanoclaw_runtime"
  ].filter(Boolean).join("\n");
}

export function nanoclawShortSocketPatchScript(): string {
  return [
    '"${ARMORER_NANOCLAW_NODE_RESOLVED:-node}" --input-type=module <<\'NODE\'',
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "function replaceOnce(path, needle, replacement) {",
    "  if (!fs.existsSync(path)) return;",
    "  let text = fs.readFileSync(path, 'utf8');",
    "  if (text.includes(replacement)) return;",
    "  if (!text.includes(needle)) throw new Error(`Could not patch ${path}; missing expected socket expression.`);",
    "  fs.writeFileSync(path, text.replace(needle, replacement));",
    "}",
    "function patchWorkerWritableMounts(filePath) {",
    "  if (!fs.existsSync(filePath)) return;",
    "  let text = fs.readFileSync(filePath, 'utf8');",
    "  if (!text.includes('ARMORER_WORKER_WRITABLE_MOUNTS_PATCH')) {",
    "    const helper = String.raw`",
    "// ARMORER_WORKER_WRITABLE_MOUNTS_PATCH",
    "function armorerEnsureWorkerWritableMounts(mounts: VolumeMount[]): void {",
    "  const hostUid = typeof process.getuid === 'function' ? process.getuid() : -1;",
    "  if (hostUid !== 0) return;",
    "  const uid = Number(process.env.ARMORER_NANOCLAW_WORKER_UID || '1000');",
    "  const gid = Number(process.env.ARMORER_NANOCLAW_WORKER_GID || '1000');",
    "  if (!Number.isInteger(uid) || uid < 0 || !Number.isInteger(gid) || gid < 0) return;",
    "  const sessionRoot = path.resolve(DATA_DIR, 'v2-sessions');",
    "  const groupsRoot = path.resolve(GROUPS_DIR);",
    "  const writableRoots = Array.from(new Set(mounts",
    "    .filter((mount) => !mount.readonly)",
    "    .map((mount) => path.resolve(mount.hostPath))",
    "    .filter((hostPath) => armorerPathWithin(hostPath, sessionRoot) || armorerPathWithin(hostPath, groupsRoot))));",
    "  for (const root of writableRoots) armorerNormalizeWorkerPath(root, uid, gid);",
    "}",
    "",
    "function armorerPathWithin(candidate: string, root: string): boolean {",
    "  return candidate === root || candidate.startsWith(root + path.sep);",
    "}",
    "",
    "function armorerNormalizeWorkerPath(target: string, uid: number, gid: number): void {",
    "  try {",
    "    const stat = fs.lstatSync(target);",
    "    if (stat.isSymbolicLink()) return;",
    "    fs.chownSync(target, uid, gid);",
    "    fs.chmodSync(target, stat.isDirectory() ? 0o770 : 0o660);",
    "    if (!stat.isDirectory()) return;",
    "    for (const child of fs.readdirSync(target)) armorerNormalizeWorkerPath(path.join(target, child), uid, gid);",
    "  } catch (err) {",
    "    log.warn('Armorer could not normalize NanoClaw worker mount permissions', { target, err: err instanceof Error ? err.message : String(err) });",
    "  }",
    "}",
    "`;",
    "    const helperMarker = ['function canonicalHostMountPath', 'async function buildContainerArgs', 'function buildContainerArgs'].find((marker) => text.includes(marker));",
    "    if (!helperMarker) throw new Error(`Could not patch ${filePath}; missing container argument helper.`);",
    "    text = text.replace(helperMarker, `${helper}\\n\\n${helperMarker}`);",
    "  }",
    "  if (!text.includes('armorerEnsureWorkerWritableMounts(mounts);')) {",
    "    const returnNeedle = 'return mounts.map((mount) => ({ ...mount, hostPath: canonicalHostMountPath(mount.hostPath) }));';",
    "    const legacyReturnNeedle = 'return mounts;';",
    "    if (text.includes(returnNeedle)) text = text.replace(returnNeedle, `armorerEnsureWorkerWritableMounts(mounts);\\n\\n  ${returnNeedle}`);",
    "    else if (text.includes(legacyReturnNeedle)) text = text.replace(legacyReturnNeedle, `armorerEnsureWorkerWritableMounts(mounts);\\n\\n  ${legacyReturnNeedle}`);",
    "    else throw new Error(`Could not patch ${filePath}; missing buildMounts return.`);",
    "  }",
    "  fs.writeFileSync(filePath, text);",
    "}",
    "replaceOnce('src/channels/cli.ts', \"return path.join(DATA_DIR, 'cli.sock');\", \"return process.env.NANOCLAW_CLI_SOCKET_PATH || path.join(DATA_DIR, 'cli.sock');\");",
    "replaceOnce('scripts/chat.ts', \"return path.join(DATA_DIR, 'cli.sock');\", \"return process.env.NANOCLAW_CLI_SOCKET_PATH || path.join(DATA_DIR, 'cli.sock');\");",
    "replaceOnce('src/cli/socket-client.ts', \"export const DEFAULT_SOCKET_PATH = path.join(DATA_DIR, 'ncl.sock');\", \"export const DEFAULT_SOCKET_PATH = process.env.NANOCLAW_SOCKET_PATH || path.join(DATA_DIR, 'ncl.sock');\");",
    "patchWorkerWritableMounts('src/container-runner.ts');",
    "console.log('[armorer] Patched NanoClaw runtime source for Armorer socket paths and worker writable mounts.');",
    "NODE"
  ].join("\n");
}

export function nanoclawShortSocketPatchAndBuildScript(): string {
  return [
    "set -e",
    nanoclawShortSocketPatchScript(),
    '_armorer_nanoclaw_node="${ARMORER_NANOCLAW_NODE_RESOLVED:-node}"',
    "armorer_nanoclaw_socket_needs_build=\"$(\"$_armorer_nanoclaw_node\" --input-type=module <<'NODE'",
    "import fs from 'node:fs';",
    "const targets = [",
    "  { source: 'src/channels/cli.ts', dist: 'dist/channels/cli.js', token: 'NANOCLAW_CLI_SOCKET_PATH', replacement: \"return process.env.NANOCLAW_CLI_SOCKET_PATH || path.join(DATA_DIR, 'cli.sock');\", patterns: [/return\\s+path\\.join\\(DATA_DIR,\\s*['\\\"]cli\\.sock['\\\"]\\);/g] },",
    "  { source: 'scripts/chat.ts', dist: 'dist/scripts/chat.js', token: 'NANOCLAW_CLI_SOCKET_PATH', replacement: \"return process.env.NANOCLAW_CLI_SOCKET_PATH || path.join(DATA_DIR, 'cli.sock');\", patterns: [/return\\s+path\\.join\\(DATA_DIR,\\s*['\\\"]cli\\.sock['\\\"]\\);/g] },",
    "  { source: 'src/cli/socket-client.ts', dist: 'dist/cli/socket-client.js', token: 'NANOCLAW_SOCKET_PATH', replacement: \"export const DEFAULT_SOCKET_PATH = process.env.NANOCLAW_SOCKET_PATH || path.join(DATA_DIR, 'ncl.sock');\", patterns: [/export\\s+const\\s+DEFAULT_SOCKET_PATH\\s*=\\s*path\\.join\\(DATA_DIR,\\s*['\\\"]ncl\\.sock['\\\"]\\);/g] },",
    "  { source: 'src/container-runner.ts', dist: 'dist/container-runner.js', token: 'ARMORER_WORKER_WRITABLE_MOUNTS_PATCH', replacement: '', patterns: [] }",
    "];",
    "function exists(path) { return fs.existsSync(path); }",
    "function patchCompiled(target) {",
    "  if (!exists(target.dist)) return false;",
    "  const text = fs.readFileSync(target.dist, 'utf8');",
    "  if (text.includes(target.token)) return false;",
    "  let next = text;",
    "  for (const pattern of target.patterns) next = next.replace(pattern, target.replacement);",
    "  if (target.patterns.length === 0) return false;",
    "  if (next === text || !next.includes(target.token)) throw new Error(`Could not patch compiled NanoClaw socket file ${target.dist}; missing expected socket expression.`);",
    "  fs.writeFileSync(target.dist, next);",
    "  console.error(`[armorer] Patched compiled NanoClaw socket file ${target.dist}.`);",
    "  return true;",
    "}",
    "let sawSocketFile = false;",
    "let needsBuild = false;",
    "let patchedCompiled = false;",
    "for (const target of targets) {",
    "  const hasSource = exists(target.source);",
    "  const hasDist = exists(target.dist);",
    "  if (hasSource || hasDist) sawSocketFile = true;",
    "  const wasStale = hasSource && hasDist && fs.statSync(target.source).mtimeMs > fs.statSync(target.dist).mtimeMs;",
    "  if (hasDist) patchedCompiled = patchCompiled(target) || patchedCompiled;",
    "  if (hasSource && !hasDist) needsBuild = true;",
    "  if (wasStale) needsBuild = true;",
    "  if (hasDist && !fs.readFileSync(target.dist, 'utf8').includes(target.token)) needsBuild = true;",
    "}",
    "if (!sawSocketFile) console.error('[armorer] NanoClaw socket files not found; skipping short socket patch build verification.');",
    "console.log(needsBuild ? 'build' : patchedCompiled ? 'restart' : 'ok');",
    "NODE",
    ")\"",
    "if [ \"$armorer_nanoclaw_socket_needs_build\" = \"build\" ]; then",
    "  printf '%s\\n' '[armorer] Rebuilding NanoClaw so short socket patch is present in dist/.'",
    "  case \"$_armorer_nanoclaw_node\" in */*) PATH=\"$(dirname \"$_armorer_nanoclaw_node\"):$PATH\";; esac",
    "  pnpm run build",
    "  export ARMORER_NANOCLAW_FORCE_RESTART=1",
    "elif [ \"$armorer_nanoclaw_socket_needs_build\" = \"restart\" ]; then",
    "  export ARMORER_NANOCLAW_FORCE_RESTART=1",
    "fi",
    "\"$_armorer_nanoclaw_node\" --input-type=module <<'NODE'",
    "import fs from 'node:fs';",
    "const checks = [",
    "  { source: 'src/channels/cli.ts', dist: 'dist/channels/cli.js', token: 'NANOCLAW_CLI_SOCKET_PATH' },",
    "  { source: 'src/cli/socket-client.ts', dist: 'dist/cli/socket-client.js', token: 'NANOCLAW_SOCKET_PATH' },",
    "  { source: 'src/container-runner.ts', dist: 'dist/container-runner.js', token: 'ARMORER_WORKER_WRITABLE_MOUNTS_PATCH' }",
    "];",
    "let sawSocketSource = false;",
    "let sawCompiledSocket = false;",
    "for (const check of checks) {",
    "  const hasSource = fs.existsSync(check.source);",
    "  const hasDist = fs.existsSync(check.dist);",
    "  if (hasSource) sawSocketSource = true;",
    "  if (!hasDist) continue;",
    "  sawCompiledSocket = true;",
    "  const text = fs.readFileSync(check.dist, 'utf8');",
    "  if (!text.includes(check.token)) throw new Error(`NanoClaw compiled socket file ${check.dist} is not patched with ${check.token}.`);",
    "}",
    "if (sawSocketSource && !sawCompiledSocket) throw new Error('NanoClaw compiled socket files are missing after short socket patch build.');",
    "if (sawCompiledSocket) console.log('[armorer] Verified NanoClaw compiled socket files use Armorer short socket paths.');",
    "NODE"
  ].join("\n");
}

export function nanoclawNormalizeRuntimePermissionsScript(): string {
  return [
    '"${ARMORER_NANOCLAW_NODE_RESOLVED:-node}" --input-type=module <<\'NODE\'',
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const processUid = typeof process.getuid === 'function' ? process.getuid() : -1;",
    "const processGid = typeof process.getgid === 'function' ? process.getgid() : -1;",
    "const workerUid = Number(process.env.ARMORER_NANOCLAW_WORKER_UID || (processUid === 0 ? '1000' : String(processUid)));",
    "const workerGid = Number(process.env.ARMORER_NANOCLAW_WORKER_GID || (processUid === 0 ? '1000' : String(processGid)));",
    "const canChown = processUid === 0 && Number.isInteger(workerUid) && workerUid >= 0 && Number.isInteger(workerGid) && workerGid >= 0;",
    "const dirs = ['data', 'data/env', 'data/runtime', 'data/runtime/worker-logs', 'data/v2-sessions', 'groups'];",
    "for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });",
    "function normalize(target) {",
    "  try {",
    "    const stat = fs.lstatSync(target);",
    "    if (stat.isSymbolicLink()) return;",
    "    if (canChown) fs.chownSync(target, workerUid, workerGid);",
    "    fs.chmodSync(target, stat.isDirectory() ? 0o770 : 0o660);",
    "    if (!stat.isDirectory()) return;",
    "    for (const entry of fs.readdirSync(target)) normalize(path.join(target, entry));",
    "  } catch (err) {",
    "    console.error(`[armorer] Could not normalize NanoClaw runtime path ${target}: ${err instanceof Error ? err.message : String(err)}`);",
    "  }",
    "}",
    "for (const target of ['data', 'groups']) {",
    "  if (fs.existsSync(target)) normalize(target);",
    "}",
    "console.log(`[armorer] Normalized NanoClaw runtime permissions for worker ${Number.isFinite(workerUid) ? workerUid : 'current'}:${Number.isFinite(workerGid) ? workerGid : 'current'}.`);",
    "NODE"
  ].join("\n");
}

export function nanoclawMaterializeLocalSecretsScript(): string {
  return [
    '"${ARMORER_NANOCLAW_NODE_RESOLVED:-node}" --input-type=module <<\'NODE\'',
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
    '"${ARMORER_NANOCLAW_NODE_RESOLVED:-node}" --input-type=module <<\'NODE\'',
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
