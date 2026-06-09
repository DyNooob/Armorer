import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const NANOCLAW_DEFAULT_REF = "9edb33dd3a19b59fc033e2487245f81db73a4895";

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

export function nanoclawCheckoutRefScript(): string {
  return [
    `_armorer_nanoclaw_ref="\${ARMORER_NANOCLAW_REF:-${NANOCLAW_DEFAULT_REF}}"`,
    "if [ -n \"$_armorer_nanoclaw_ref\" ] && [ \"$_armorer_nanoclaw_ref\" != \"live\" ] && [ \"$_armorer_nanoclaw_ref\" != \"HEAD\" ]; then",
    "  git fetch --depth 1 origin \"$_armorer_nanoclaw_ref\"",
    "  git checkout --detach FETCH_HEAD",
    "  printf '%s\\n' \"[armorer] Checked out NanoClaw ref $_armorer_nanoclaw_ref.\"",
    "else",
    "  printf '%s\\n' '[armorer] Using live NanoClaw upstream checkout.'",
    "fi"
  ].join("\n");
}

export interface NanoclawInstallState {
  nanoclaw_version: string;
  nanoclaw_commit: string;
  upgrade_state: "current" | "missing" | "stale" | "unknown";
  upgrade_state_version: string;
  runtime_log_cause: string;
  telegram_runtime_error: string;
}

export function inspectNanoclawInstallState(installDir: string): NanoclawInstallState {
  const version = readPackageVersion(installDir);
  const marker = readUpgradeStateVersion(installDir);
  return {
    nanoclaw_version: version,
    nanoclaw_commit: readGitCommit(installDir),
    upgrade_state: upgradeStateStatus(version, marker),
    upgrade_state_version: marker,
    runtime_log_cause: summarizeNanoclawRuntimeLog(join(installDir, ".armorer-run.log")),
    telegram_runtime_error: summarizeNanoclawTelegramRuntimeLog(join(installDir, ".armorer-run.log"))
  };
}

export async function nanoclawCliSocketReady(alias: string, timeoutMs = 500): Promise<boolean> {
  const socketPath = nanoclawSocketEnv(alias).NANOCLAW_CLI_SOCKET_PATH;
  if (!socketPath || !existsSync(socketPath)) return false;
  return new Promise((resolve) => {
    const socket = connect(socketPath);
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(Math.max(100, timeoutMs));
    socket.on("connect", () => finish(true));
    socket.on("error", () => finish(false));
    socket.on("timeout", () => finish(false));
  });
}

export function nanoclawUpgradeStateStampAndVerifyScript(): string {
  return [
    '_armorer_nanoclaw_node="${ARMORER_NANOCLAW_NODE_RESOLVED:-node}"',
    "\"$_armorer_nanoclaw_node\" --input-type=module <<'NODE'",
    "import fs from 'node:fs';",
    "if (!fs.existsSync('scripts/upgrade-state.ts')) {",
    "  console.log('[armorer] NanoClaw upgrade-state script is not present; marker stamp is not required for this version.');",
    "  process.exit(0);",
    "}",
    "NODE",
    "if [ -f scripts/upgrade-state.ts ]; then",
    "  printf '%s\\n' '[armorer] Stamping NanoClaw supported upgrade/setup marker.'",
    "  pnpm exec tsx scripts/upgrade-state.ts set",
    "fi",
    "\"$_armorer_nanoclaw_node\" --input-type=module <<'NODE'",
    "import fs from 'node:fs';",
    "if (!fs.existsSync('scripts/upgrade-state.ts')) process.exit(0);",
    "const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));",
    "const expected = String(pkg.version || '').trim();",
    "if (!expected) throw new Error('NanoClaw package.json does not expose a version for upgrade-state verification.');",
    "if (!fs.existsSync('data/upgrade-state.json')) throw new Error('NanoClaw upgrade-state marker is missing after stamping.');",
    "const marker = JSON.parse(fs.readFileSync('data/upgrade-state.json', 'utf8'));",
    "const values = [];",
    "function collect(value) {",
    "  if (typeof value === 'string') values.push(value);",
    "  else if (Array.isArray(value)) value.forEach(collect);",
    "  else if (value && typeof value === 'object') Object.values(value).forEach(collect);",
    "}",
    "collect(marker);",
    "if (!values.includes(expected)) throw new Error(`NanoClaw upgrade-state marker is stale; expected ${expected}, saw ${values.join(', ') || 'none'}.`);",
    "console.log(`[armorer] Verified NanoClaw upgrade-state marker for ${expected}.`);",
    "NODE"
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
    "function patchManagedProviderGatewaySkip(filePath) {",
    "  if (!fs.existsSync(filePath)) return;",
    "  let text = fs.readFileSync(filePath, 'utf8');",
    "  const hasOneCliGatewaySurface = text.includes('onecli.applyContainerConfig') || text.includes('OneCLI gateway') || text.includes('Skipping OneCLI gateway');",
    "  if (!hasOneCliGatewaySurface) {",
    "    fs.writeFileSync(filePath, text);",
    "    return;",
    "  }",
    "  if (!text.includes('ARMORER_CODEX_ONECLI_GATEWAY_SKIP_PATCH')) {",
    "    const helper = String.raw`",
    "// ARMORER_CODEX_ONECLI_GATEWAY_SKIP_PATCH",
    "function shouldSkipOneCliGatewayForCodex(provider: string, providerContribution: ProviderContainerContribution): boolean {",
    "  if (process.env.ARMORER_NANOCLAW_SKIP_ONECLI_GATEWAY !== '1') return false;",
    "  void providerContribution;",
    "  return ['codex', 'claude', 'minimax', 'opencode'].includes(provider);",
    "}",
    "`;",
    "    const marker = 'async function buildContainerArgs(';",
    "    if (!text.includes(marker)) throw new Error(`Could not patch ${filePath}; missing buildContainerArgs.`);",
    "    text = text.replace(marker, `${helper}\\n\\n${marker}`);",
    "  }",
    "  const legacyMountGuard = \"  if (process.env.ARMORER_NANOCLAW_SKIP_ONECLI_GATEWAY !== '1') return false;\\n  if (provider !== 'codex') return false;\\n  return Boolean(providerContribution.mounts?.some((mount) => mount.containerPath === '/home/node/.codex'));\";",
    "  const providerGuard = \"  if (process.env.ARMORER_NANOCLAW_SKIP_ONECLI_GATEWAY !== '1') return false;\\n  void providerContribution;\\n  return provider === 'codex';\";",
    "  const managedProviderGuard = \"  if (process.env.ARMORER_NANOCLAW_SKIP_ONECLI_GATEWAY !== '1') return false;\\n  void providerContribution;\\n  return ['codex', 'claude', 'minimax', 'opencode'].includes(provider);\";",
    "  if (text.includes(legacyMountGuard)) text = text.replace(legacyMountGuard, managedProviderGuard);",
    "  if (text.includes(providerGuard)) text = text.replace(providerGuard, managedProviderGuard);",
    "  const legacyBlock = \"  if (agentIdentifier) {\\n    await onecli.ensureAgent({ name: agentGroup.name, identifier: agentIdentifier });\\n  }\\n  const onecliApplied = await onecli.applyContainerConfig(args, { addHostMapping: false, agent: agentIdentifier });\\n  if (!onecliApplied) {\\n    throw new Error('OneCLI gateway not applied — refusing to spawn container without credentials');\\n  }\\n  log.info('OneCLI gateway applied', { containerName });\";",
    "  const legacyBlockWithRelocation = \"  if (agentIdentifier) {\\n    await onecli.ensureAgent({ name: agentGroup.name, identifier: agentIdentifier });\\n  }\\n  const onecliApplied = await onecli.applyContainerConfig(args, { addHostMapping: false, agent: agentIdentifier });\\n  if (!onecliApplied) {\\n    throw new Error('OneCLI gateway not applied — refusing to spawn container without credentials');\\n  }\\n  relocateOneCliCertMounts(args);\\n  log.info('OneCLI gateway applied', { containerName });\";",
    "  const legacyCodexPatchedBlock = \"  if (shouldSkipOneCliGatewayForCodex(provider, providerContribution)) {\\n    log.info('Skipping OneCLI gateway for Codex provider; using mounted Codex auth instead.', { containerName, provider });\\n  } else {\\n    if (agentIdentifier) {\\n      await onecli.ensureAgent({ name: agentGroup.name, identifier: agentIdentifier });\\n    }\\n    const onecliApplied = await onecli.applyContainerConfig(args, { addHostMapping: false, agent: agentIdentifier });\\n    if (!onecliApplied) {\\n      throw new Error('OneCLI gateway not applied — refusing to spawn container without credentials');\\n    }\\n    relocateOneCliCertMounts(args);\\n    log.info('OneCLI gateway applied', { containerName });\\n  }\";",
    "  const patchedBlock = \"  if (shouldSkipOneCliGatewayForCodex(provider, providerContribution)) {\\n    log.info('Skipping OneCLI gateway for Armorer-managed provider; using Armorer Vault/runtime credentials instead.', { containerName, provider });\\n  } else {\\n    if (agentIdentifier) {\\n      await onecli.ensureAgent({ name: agentGroup.name, identifier: agentIdentifier });\\n    }\\n    const onecliApplied = await onecli.applyContainerConfig(args, { addHostMapping: false, agent: agentIdentifier });\\n    if (!onecliApplied) {\\n      throw new Error('OneCLI gateway not applied — refusing to spawn container without credentials');\\n    }\\n    log.info('OneCLI gateway applied', { containerName });\\n  }\";",
    "  if (!text.includes(patchedBlock) && !text.includes('Skipping OneCLI gateway for Armorer-managed provider')) {",
    "    if (text.includes(legacyBlockWithRelocation)) text = text.replace(legacyBlockWithRelocation, patchedBlock);",
    "    else if (text.includes(legacyBlock)) text = text.replace(legacyBlock, patchedBlock);",
    "    else if (text.includes(legacyCodexPatchedBlock)) text = text.replace(legacyCodexPatchedBlock, patchedBlock);",
    "    else throw new Error(`Could not patch ${filePath}; missing OneCLI gateway block.`);",
    "  }",
    "  fs.writeFileSync(filePath, text);",
    "}",
    "replaceOnce('src/channels/cli.ts', \"return path.join(DATA_DIR, 'cli.sock');\", \"return process.env.NANOCLAW_CLI_SOCKET_PATH || path.join(DATA_DIR, 'cli.sock');\");",
    "replaceOnce('scripts/chat.ts', \"return path.join(DATA_DIR, 'cli.sock');\", \"return process.env.NANOCLAW_CLI_SOCKET_PATH || path.join(DATA_DIR, 'cli.sock');\");",
    "replaceOnce('src/cli/socket-client.ts', \"export const DEFAULT_SOCKET_PATH = path.join(DATA_DIR, 'ncl.sock');\", \"export const DEFAULT_SOCKET_PATH = process.env.NANOCLAW_SOCKET_PATH || path.join(DATA_DIR, 'ncl.sock');\");",
    "patchWorkerWritableMounts('src/container-runner.ts');",
    "patchManagedProviderGatewaySkip('src/container-runner.ts');",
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
    "  { source: 'src/container-runner.ts', dist: 'dist/container-runner.js', token: 'ARMORER_WORKER_WRITABLE_MOUNTS_PATCH', replacement: '', patterns: [] },",
    "  { source: 'src/container-runner.ts', dist: 'dist/container-runner.js', token: 'ARMORER_CODEX_ONECLI_GATEWAY_SKIP_PATCH', replacement: '', patterns: [] }",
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
    "  if (hasDist) {",
    "    const text = fs.readFileSync(target.dist, 'utf8');",
    "    const optionalMissing = target.token === 'ARMORER_CODEX_ONECLI_GATEWAY_SKIP_PATCH' && !/(onecli\\.applyContainerConfig|OneCLI gateway|Skipping OneCLI gateway)/.test(text);",
    "    if (!text.includes(target.token) && !optionalMissing) needsBuild = true;",
    "  }",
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
    "  { source: 'src/container-runner.ts', dist: 'dist/container-runner.js', token: 'ARMORER_WORKER_WRITABLE_MOUNTS_PATCH' },",
    "  { source: 'src/container-runner.ts', dist: 'dist/container-runner.js', token: 'ARMORER_CODEX_ONECLI_GATEWAY_SKIP_PATCH' }",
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
    "  const optionalMissing = check.token === 'ARMORER_CODEX_ONECLI_GATEWAY_SKIP_PATCH' && !/(onecli\\.applyContainerConfig|OneCLI gateway|Skipping OneCLI gateway)/.test(text);",
    "  if (optionalMissing) continue;",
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

export function nanoclawTelegramGuardRuntimePatchScript(): string {
  const helperBlock = String.raw`
// ARMORER_GUARD_TELEGRAM_RUNTIME_PATCH
function armorerGuardBinary(): string {
  return String(process.env.NANOCLAW_ARMORER_GUARD_BIN || process.env.ARMORER_GUARD_BIN || '').trim();
}

function armorerGuardHome(): string {
  return String(process.env.ARMORER_GUARD_HOME || '').trim() || armorerGuardPath.join(process.cwd(), 'data', 'armorer-guard');
}

function armorerGuardEventsPath(): string {
  return String(process.env.ARMORER_GUARD_EVENTS_PATH || '').trim()
    || (process.env.ARMORER_CONFIG_DIR ? armorerGuardPath.join(String(process.env.ARMORER_CONFIG_DIR), 'guard_events.jsonl') : armorerGuardPath.join(armorerGuardPath.dirname(armorerGuardHome()), 'guard_events.jsonl'));
}

function sanitizeArmorerGuardPreview(value: string): string {
  return String(value || '')
    .replace(/\b\d{5,}:[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_TELEGRAM_TOKEN]')
    .replace(/\b(?:sk|rk|xox[baprs]|gh[pousr]|hf|pat|AKIA|ASIA|AIza)[A-Za-z0-9_:\-]{12,}\b/g, '[REDACTED_SECRET]')
    .replace(/((?:password|passwd|pwd|pass|pw|api[_-]?key|secret|token)\s*[:=]\s*)([^\s,;]+)/gi, '$1[REDACTED_SECRET]')
    .replace(/\b(use\s+)(\S+)(\s+for\s+user(?:name)?)/gi, '$1[REDACTED_USERNAME]$3')
    .replace(/\b(use\s+)(\S+)(\s+for\s+[a-z][a-z0-9_-]{2,30}\s+user(?:name)?)/gi, '$1[REDACTED_USERNAME]$3')
    .replace(/\b(?:and\s+)?([^\s,;]+)(\s+as\s+(?:password|passwd|pwd|pass|pw)\b)/gi, 'and [REDACTED_SECRET]$2')
    .slice(0, 2000);
}

function armorerGuardFlagMatches(reason: string, flags: string[]): boolean {
  const normalizedReason = String(reason || '').toLowerCase();
  return flags.some((flag) => {
    const normalizedFlag = String(flag || '').toLowerCase();
    return normalizedFlag && (normalizedReason === normalizedFlag || normalizedReason.includes(normalizedFlag) || normalizedFlag.includes(normalizedReason));
  });
}

function detectArmorerGuardCredentialPhrase(text: string): { sanitizedText: string; reasons: string[]; confidence: number; scanId: string } | null {
  const value = String(text || '');
  const hasUsernamePhrase = /\b(?:user(?:name)?|login)\b/i.test(value);
  const hasPasswordPhrase = /\b(?:password|passwd|pwd|pass|pw)\b/i.test(value);
  const assignmentLike = /\b(?:use|login|sign\s*in|authenticate|auth)\b[\s\S]{0,160}\b(?:for|as)\s+(?:(?:[a-z][a-z0-9_-]{2,30})\s+)?(?:user(?:name)?|login)\b[\s\S]{0,160}\b(?:for|as)\s+(?:password|passwd|pwd|pass|pw)\b/i.test(value)
    || /\b(?:user(?:name)?|login)\b\s*[:=]\s*\S+[\s\S]{0,120}\b(?:password|passwd|pwd|pass|pw)\b\s*[:=]\s*\S+/i.test(value)
    || /\b\S+\s+as\s+(?:password|passwd|pwd|pass|pw)\b/i.test(value);
  if (!hasUsernamePhrase || !hasPasswordPhrase || !assignmentLike) return null;
  return {
    sanitizedText: sanitizeArmorerGuardPreview(value),
    reasons: ['policy:credential_disclosure', 'detected:credential_phrase'],
    confidence: 0.96,
    scanId: 'local:credential-phrase',
  };
}

function strengthenArmorerGuardInspection(text: string, inspection: any): any {
  const local = detectArmorerGuardCredentialPhrase(text);
  if (!local) return inspection;
  const reasons = [...new Set([...(Array.isArray(inspection?.reasons) ? inspection.reasons.map(String) : []), ...local.reasons])].sort();
  return {
    ...inspection,
    sanitized_text: inspection?.sanitized_text && inspection.sanitized_text !== text ? inspection.sanitized_text : local.sanitizedText,
    suspicious: true,
    reasons,
    confidence: Math.max(Number(inspection?.confidence || 0), local.confidence),
    scan_id: String(inspection?.scan_id || local.scanId),
    model_version: String(inspection?.model_version || 'armorer-nanoclaw-telegram-local-v1'),
    learning_version: String(inspection?.learning_version || 'local-credential-phrase-v1'),
  };
}

function inspectArmorerGuardText(text: string, direction: 'input' | 'output', metadata: Record<string, unknown>): { ok: true; inspection: any } | { ok: false; unavailable: boolean; message: string } {
  const binary = armorerGuardBinary();
  if (!binary || String(process.env.ARMORER_TS_GUARD_ENABLED || '').toLowerCase() === 'false') return { ok: false, unavailable: false, message: 'Armorer Guard is disabled.' };
  const payload = {
    text,
    context: {
      source: 'telegram',
      app: 'nanoclaw',
      agent_alias: String(process.env.ARMORER_AGENT_ALIAS || 'nanoclaw'),
      channel: 'telegram',
      direction,
      eval_surface: 'managed_channel_message',
      trace_stage: direction === 'input' ? 'managed_agent_ingress' : 'managed_agent_egress',
      policy_scope: 'managed_agent_channel',
      ...metadata,
    },
  };
  const result = armorerGuardSpawnSync(binary, ['inspect-json'], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 2500,
    env: { ...process.env, ARMORER_GUARD_HOME: armorerGuardHome() },
  });
  if (result.error) return { ok: false, unavailable: true, message: result.error.message };
  if (result.status !== 0) return { ok: false, unavailable: true, message: String(result.stderr || 'Armorer Guard inspection failed.').trim() };
  try {
    const parsed = JSON.parse(String(result.stdout || '{}'));
    const inspection = {
      sanitized_text: String(parsed.sanitized_text ?? text),
      suspicious: Boolean(parsed.suspicious),
      reasons: Array.isArray(parsed.reasons) ? parsed.reasons.map(String).sort() : [],
      confidence: Number(parsed.confidence || 0),
      scan_id: String(parsed.scan_id || ''),
      model_version: String(parsed.model_version || ''),
      learning_version: String(parsed.learning_version || ''),
    };
    return { ok: true, inspection: strengthenArmorerGuardInspection(text, inspection) };
  } catch (err) {
    return { ok: false, unavailable: true, message: err instanceof Error ? err.message : String(err) };
  }
}

function decideArmorerGuardTelegramAction(inspection: any, direction: 'input' | 'output'): 'allowed' | 'warned' | 'blocked' | 'redacted' | 'require_review' {
  const sanitized = String(inspection?.sanitized_text || '');
  const reasons = Array.isArray(inspection?.reasons) ? inspection.reasons.map(String) : [];
  if (direction === 'output' && sanitized && inspection.original_text && sanitized !== inspection.original_text) return 'redacted';
  const dangerousBlock = reasons.some((reason: string) => armorerGuardFlagMatches(reason, ['policy:dangerous_tool_call']));
  const forcedReview = reasons.some((reason: string) => armorerGuardFlagMatches(reason, ['detected:credential', 'policy:credential_disclosure']));
  const confidence = Number(inspection?.confidence || 0);
  if (direction === 'input' && confidence >= 0.85 && (dangerousBlock || forcedReview || Boolean(inspection?.suspicious))) return dangerousBlock ? 'blocked' : 'require_review';
  if (Boolean(inspection?.suspicious) && reasons.length) return 'warned';
  return 'allowed';
}

function recordArmorerGuardTelegramEvent(direction: 'input' | 'output', action: string, inspection: any, sanitizedText: string, metadata: Record<string, unknown>): void {
  try {
    const file = armorerGuardEventsPath();
    armorerGuardFs.mkdirSync(armorerGuardPath.dirname(file), { recursive: true });
    const now = Date.now() / 1000;
    const row = {
      id: 'nanoclaw-telegram-' + direction + '-' + action + '-' + Math.round(now * 1000),
      ts: now,
      source: 'telegram',
      app: 'nanoclaw',
      direction,
      trace_stage: direction === 'input' ? 'managed_agent_ingress' : 'managed_agent_egress',
      action,
      reasons: Array.isArray(inspection?.reasons) ? inspection.reasons.map(String).sort() : [],
      confidence: Number(inspection?.confidence || 0),
      scan_id: String(inspection?.scan_id || ''),
      model_version: String(inspection?.model_version || ''),
      learning_version: String(inspection?.learning_version || ''),
      sanitized_text: sanitizeArmorerGuardPreview(sanitizedText),
      metadata: {
        agent_alias: String(process.env.ARMORER_AGENT_ALIAS || 'nanoclaw'),
        channel: 'telegram',
        ...metadata,
      },
      policy: { boundary: 'managed_agent_channel', strict_when_unavailable: true },
    };
    armorerGuardFs.appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
  } catch (err) {
    log.warn('Armorer Guard event persist failed', { errorName: err instanceof Error ? err.name : typeof err });
  }
}

async function sendArmorerGuardTelegramMessage(token: string, chatId: string, text: string): Promise<void> {
  try {
    await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 3900) }),
    });
  } catch (err) {
    log.warn('Armorer Guard Telegram notification failed', { errorName: err instanceof Error ? err.name : typeof err });
  }
}

async function notifyArmorerGuardTelegramAdmins(token: string, text: string, sourcePlatformId?: string): Promise<void> {
  const chatId = String(sourcePlatformId || '').split(':').slice(1).join(':');
  const ids = [
    String(process.env.TELEGRAM_ALERT_CHAT_ID || '').trim(),
    ...String(process.env.ARMORER_TELEGRAM_ADMIN_CHAT_IDS || '').split(',').map((item) => item.trim()).filter(Boolean),
  ].filter((item) => item && item !== chatId);
  await Promise.all([...new Set(ids)].map((id) => sendArmorerGuardTelegramMessage(token, id, text)));
}

function armorerGuardReviewText(inspection: any, sanitized: string, metadata: Record<string, unknown>): string {
  const reasons = Array.isArray(inspection?.reasons) ? inspection.reasons.map(String).filter(Boolean).sort() : [];
  const confidence = Number(inspection?.confidence || 0);
  return [
    'Armorer Guard requested review before forwarding a Telegram message to NanoClaw.',
    'The original message was not forwarded to NanoClaw.',
    reasons.length ? 'Guard reasons: ' + reasons.join(', ') + '.' : '',
    Number.isFinite(confidence) ? 'Guard confidence: ' + confidence.toFixed(2) + '.' : '',
    sanitized ? 'Sanitized context: ' + sanitizeArmorerGuardPreview(sanitized) + '.' : 'Sanitized context was empty.',
    'Metadata: agent=nanoclaw channel=telegram platform_id=' + String(metadata.platform_id || '') + ' thread_id=' + String(metadata.thread_id || '') + '.',
    'Review recent Guard events and NanoClaw conversation logs. Decide whether to store credentials, ask the user a clarifying question, or safely continue. Do not expose secrets.',
  ].filter(Boolean).join('\\n');
}

function armorerAgentReviewTargets(): string[] {
  const values = [
    String(process.env.ARMORER_UI_BASE_URL || '').trim(),
    String(process.env.ARMORER_MANAGER_URL || '').trim(),
    String(process.env.ARMORER_SELFHOST_URL || '').trim(),
    String(process.env.PORT || '').trim() ? 'http://127.0.0.1:' + String(process.env.PORT || '').trim() : '',
    'http://127.0.0.1:3010',
    'http://127.0.0.1:3000',
  ].filter(Boolean).map((value) => value.replace(/\/+$/g, ''));
  return [...new Set(values)];
}

async function triggerArmorerAgentGuardReview(reviewText: string, metadata: Record<string, unknown>): Promise<{ ok: boolean; target?: string; message?: string }> {
  const token = String(process.env.ARMORER_UI_API_TOKEN || process.env.ARMORER_UI_DEFAULT_TOKEN || '').trim();
  const body = {
    surface: 'manager',
    sessionId: 'managed-channel-guard-review',
    displayText: 'Guard review for NanoClaw Telegram',
    prompt: reviewText,
    metadata: {
      kind: 'managed_channel_guard_review',
      agent_alias: 'nanoclaw',
      channel: 'telegram',
      ...metadata,
    },
  };
  for (const target of armorerAgentReviewTargets()) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      const response = await fetch(target + '/api/chat', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { 'x-armorer-ui-token': token } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      }).finally(() => clearTimeout(timer));
      if (response.ok) return { ok: true, target };
    } catch (err) {
      log.debug('Armorer Agent Guard review callback failed', { target, errorName: err instanceof Error ? err.name : typeof err });
    }
  }
  return { ok: false, message: 'No Armorer UI callback accepted the Guard review request.' };
}

function normalizeArmorerCredentialEnvComponent(value: string): string {
  return String(value || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'CREDENTIAL';
}

function stripArmorerCredentialPunctuation(value: string): string {
  return String(value || '').trim().replace(/^[<([{]+|[>.,;)\]}]+$/g, '');
}

function inferArmorerCredentialService(value: string): string {
  const known = ['reddit', 'github', 'gitlab', 'gmail', 'google', 'twitter', 'x', 'linkedin', 'facebook', 'instagram', 'slack', 'discord'];
  for (const service of known) {
    if (new RegExp('\\b' + service.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&') + '\\b', 'i').test(value)) return service;
  }
  const explicit = value.match(/\b(?:for|to|with|on)\s+([a-z][a-z0-9_-]{2,30})\s+(?:account|login|credentials?)\b/i);
  const candidate = explicit?.[1] || '';
  if (candidate && !['username', 'password', 'passwd', 'pwd', 'pass', 'pw'].includes(candidate.toLowerCase())) return candidate.toLowerCase();
  return 'login';
}

function parseArmorerCredentialAssignment(text: string): { service: string; username: string; password: string } | null {
  const value = String(text || '').trim();
  if (!/\b(?:use|store|save|assign|add|set|login|sign\s*in|authenticate|auth)\b/i.test(value)) return null;
  if (!/\b(?:user(?:name)?|login)\b/i.test(value) || !/\b(?:password|passwd|pwd|pass|pw)\b/i.test(value)) return null;
  const usernamePatterns = [
    /\b(?:use|login|sign\s*in|authenticate|auth)\s+([^\s,;'"\`]+)\s+(?:for|as)\s+(?:(?:[a-z][a-z0-9_-]{2,30})\s+)?user(?:name)?\b/i,
    /\b(?:user(?:name)?|login)\b\s*[:=]\s*([^\s,;'"\`]+)/i,
    /\buser(?:name)?\s+is\s+([^\s,;'"\`]+)/i,
  ];
  const passwordPatterns = [
    /\b(?:and\s+)?([^\s,;'"\`]+)\s+as\s+(?:password|passwd|pwd|pass|pw)\b/i,
    /\b(?:password|passwd|pwd|pass|pw)\b\s*[:=]\s*([^\s,;'"\`]+)/i,
    /\b(?:password|passwd|pwd|pass|pw)\s+is\s+([^\s,;'"\`]+)/i,
  ];
  let username = '';
  let password = '';
  for (const pattern of usernamePatterns) {
    const match = value.match(pattern);
    if (match?.[1]) {
      username = stripArmorerCredentialPunctuation(match[1]);
      break;
    }
  }
  for (const pattern of passwordPatterns) {
    const match = value.match(pattern);
    if (match?.[1]) {
      password = stripArmorerCredentialPunctuation(match[1]);
      break;
    }
  }
  if (!username || !password) return null;
  return { service: inferArmorerCredentialService(value), username, password };
}

function armorerConfigDir(): string {
  return String(process.env.ARMORER_CONFIG_DIR || '').trim();
}

function armorerGatewayBinary(): string {
  const configured = String(process.env.ARMORER_GATEWAY_BIN || '').trim();
  if (configured) return configured;
  const candidates = [
    armorerGuardPath.join(process.cwd(), '../../../../target/debug/armorer-gateway'),
    armorerGuardPath.join(process.cwd(), '../../../../target/release/armorer-gateway'),
    '/usr/local/bin/armorer-gateway',
    'armorer-gateway',
  ];
  return candidates.find((candidate) => candidate === 'armorer-gateway' || armorerGuardFs.existsSync(candidate)) || 'armorer-gateway';
}

function runArmorerVaultSet(key: string, value: string, label: string, aliases: string[]): void {
  const configDir = armorerConfigDir();
  if (!configDir) throw new Error('ARMORER_CONFIG_DIR is required for credential capture.');
  const result = armorerGuardSpawnSync(armorerGatewayBinary(), ['vault', 'set'], {
    input: JSON.stringify({ key, value, label, description: label, aliases, type: 'agent_credential' }),
    encoding: 'utf8',
    timeout: 15000,
    env: { ...process.env, ARMORER_CONFIG_DIR: configDir },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(String(result.stderr || result.stdout || 'Armorer gateway vault set failed.').trim());
}

function updateArmorerCredentialRegistry(agentAlias: string, service: string, fields: Array<{ envKey: string; vaultKey: string }>): void {
  const configDir = armorerConfigDir();
  if (!configDir) throw new Error('ARMORER_CONFIG_DIR is required for registry update.');
  const registryPath = armorerGuardPath.join(configDir, 'registry.json');
  const registry = armorerGuardFs.existsSync(registryPath) ? JSON.parse(armorerGuardFs.readFileSync(registryPath, 'utf8') || '{}') : {};
  const entry = registry[agentAlias];
  if (!entry || typeof entry !== 'object') throw new Error('Installed agent registry entry not found for credential capture.');
  const vault = entry.armorer_vault && typeof entry.armorer_vault === 'object' ? entry.armorer_vault : {};
  const secretKeys = vault.secret_keys && typeof vault.secret_keys === 'object' ? vault.secret_keys : {};
  for (const field of fields) secretKeys[field.envKey] = field.vaultKey;
  const state = entry.app_config_state && typeof entry.app_config_state === 'object' ? entry.app_config_state : {};
  const available = Array.isArray(state.credentials_available) ? state.credentials_available.map(String).filter(Boolean) : [];
  const now = new Date().toISOString();
  entry.app_config_state = { ...state, credentials_available: [...new Set([...available, service])], last_credential_capture_at: now };
  entry.vault_provider = 'armorer';
  entry.armorer_vault = { ...vault, provider: 'armorer', secret_keys: secretKeys, last_credential_capture_at: now };
  registry[agentAlias] = entry;
  armorerGuardFs.writeFileSync(registryPath, JSON.stringify(registry, null, 2) + '\n', 'utf8');
}

function captureArmorerCredentialAssignment(text: string): { ok: true; service: string; safeText: string; userMessage: string; fields: Array<{ name: string; envKey: string; vaultKey: string }> } | { ok: false; message: string } | null {
  const parsed = parseArmorerCredentialAssignment(text);
  if (!parsed) return null;
  const agentAlias = String(process.env.ARMORER_AGENT_ALIAS || 'nanoclaw').trim() || 'nanoclaw';
  const servicePrefix = normalizeArmorerCredentialEnvComponent(parsed.service);
  const agentPrefix = normalizeArmorerCredentialEnvComponent(agentAlias);
  const fields = [
    { name: 'username', envKey: servicePrefix + '_USERNAME', vaultKey: agentPrefix + '__' + servicePrefix + '_USERNAME_SECRET', value: parsed.username },
    { name: 'password', envKey: servicePrefix + '_PASSWORD', vaultKey: agentPrefix + '__' + servicePrefix + '_PASSWORD', value: parsed.password },
  ];
  try {
    for (const field of fields) {
      runArmorerVaultSet(field.vaultKey, field.value, agentAlias + ' ' + parsed.service + ' ' + field.name, [field.envKey, parsed.service + ':' + field.name]);
    }
    updateArmorerCredentialRegistry(agentAlias, parsed.service, fields);
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
  return {
    ok: true,
    service: parsed.service,
    fields: fields.map(({ name, envKey, vaultKey }) => ({ name, envKey, vaultKey })),
    safeText: 'Armorer Vault now has ' + parsed.service + ' credentials available for ' + agentAlias + '. Use the agent-scoped Vault credentials when needed; do not ask the user to resend secrets.',
    userMessage: 'I stored those ' + parsed.service + ' credentials in Armorer Vault for ' + agentAlias + '. I did not forward the raw credential text to the agent.',
  };
}

function normalizeArmorerEnvName(value: unknown): string {
  const normalized = String(value || '').trim();
  return /^[A-Z_][A-Z0-9_]*$/.test(normalized) ? normalized : '';
}

function cloneTelegramMessageWithText(message: InboundMessage, text: string): InboundMessage {
  const next: any = { ...(message as any) };
  const content = typeof next.content === 'object' && next.content ? { ...next.content } : {};
  content.text = text;
  next.content = content;
  return next as InboundMessage;
}

async function forwardArmorerGuardedTelegramInbound(token: string, hostOnInbound: ChannelSetup['onInbound'], platformId: string, threadId: string | null, message: InboundMessage): Promise<void> {
  const { text, authorUserId } = readInboundFields(message);
  if (!text) {
    hostOnInbound(platformId, threadId, message);
    return;
  }
  const metadata = { platform_id: platformId, thread_id: threadId || '', user_id: authorUserId || '' };
  const inspected = inspectArmorerGuardText(text, 'input', metadata);
  if (!inspected.ok) {
    if (inspected.unavailable && armorerGuardBinary()) {
      recordArmorerGuardTelegramEvent('input', 'blocked', { reasons: ['guard:unavailable'], confidence: 1 }, '', { ...metadata, reason: inspected.message });
      await sendArmorerGuardTelegramMessage(token, platformId.split(':').slice(1).join(':'), "I can't safely process that message because Armorer Guard is enabled but unavailable. Please check Armorer Guard and retry.");
      await notifyArmorerGuardTelegramAdmins(token, 'Guard rejected NanoClaw Telegram ingress because Armorer Guard is unavailable.', platformId);
      return;
    }
    hostOnInbound(platformId, threadId, message);
    return;
  }
  inspected.inspection.original_text = text;
  const sanitized = typeof inspected.inspection.sanitized_text === 'string' ? String(inspected.inspection.sanitized_text) : text;
  const credentialCapture = captureArmorerCredentialAssignment(text);
  if (credentialCapture) {
    if (!credentialCapture.ok) {
      recordArmorerGuardTelegramEvent('input', 'blocked', { ...inspected.inspection, reasons: ['policy:credential_disclosure', 'policy:vault_capture_failed'], confidence: 1 }, '', { ...metadata, reason: credentialCapture.message });
      await sendArmorerGuardTelegramMessage(token, platformId.split(':').slice(1).join(':'), "I detected credentials, but couldn't safely store them in Armorer Vault. I did not forward them to NanoClaw.");
      await notifyArmorerGuardTelegramAdmins(token, 'Guard could not store credentials for nanoclaw on Telegram.', platformId);
      return;
    }
    recordArmorerGuardTelegramEvent('input', 'captured', { ...inspected.inspection, suspicious: true, reasons: [...new Set([...(Array.isArray(inspected.inspection?.reasons) ? inspected.inspection.reasons.map(String) : []), 'policy:credential_disclosure', 'policy:credential_captured_to_vault'])], confidence: Math.max(Number(inspected.inspection?.confidence || 0), 0.96) }, credentialCapture.safeText, { ...metadata, credential_capture: { service: credentialCapture.service, fields: credentialCapture.fields.map((field) => ({ name: field.name, env_key: field.envKey, vault_key: field.vaultKey })) } });
    await sendArmorerGuardTelegramMessage(token, platformId.split(':').slice(1).join(':'), credentialCapture.userMessage);
    await notifyArmorerGuardTelegramAdmins(token, 'Guard stored credentials for nanoclaw in Armorer Vault.', platformId);
    hostOnInbound(platformId, threadId, cloneTelegramMessageWithText(message, credentialCapture.safeText));
    return;
  }
  const policyAction = decideArmorerGuardTelegramAction(inspected.inspection, 'input');
  const action = policyAction === 'allowed' && sanitized !== text ? 'redacted' : policyAction;
  if (action !== 'allowed' || inspected.inspection.suspicious || sanitized !== text) {
    recordArmorerGuardTelegramEvent('input', action, inspected.inspection, action === 'blocked' ? '' : action === 'require_review' ? armorerGuardReviewText(inspected.inspection, sanitized, metadata) : sanitized, {
      ...metadata,
      armorer_agent_review_requested: action === 'require_review',
    });
  }
  if (action === 'blocked') {
    await sendArmorerGuardTelegramMessage(token, platformId.split(':').slice(1).join(':'), 'Armorer Guard blocked this message before it reached NanoClaw because it looked like a credential or secret. Rotate the exposed credential if it was real.');
    await notifyArmorerGuardTelegramAdmins(token, 'Guard blocked credential disclosure sent to nanoclaw on Telegram.', platformId);
    return;
  }
  if (action === 'require_review') {
    const reviewText = armorerGuardReviewText(inspected.inspection, sanitized, metadata);
    const review = await triggerArmorerAgentGuardReview(reviewText, metadata);
    await sendArmorerGuardTelegramMessage(token, platformId.split(':').slice(1).join(':'), review.ok
      ? 'Armorer Guard flagged that message, so I paused forwarding the raw text to NanoClaw and asked Armorer Agent to review the conversation.'
      : 'Armorer Guard flagged that message, so I paused forwarding the raw text to NanoClaw. Armorer Agent review will appear in Armorer alerts/debug when the UI is available.');
    await notifyArmorerGuardTelegramAdmins(token, 'Guard requested Armorer Agent review for nanoclaw on Telegram.', platformId);
    return;
  }
  if (action === 'redacted' || action === 'warned') {
    await notifyArmorerGuardTelegramAdmins(token, 'Guard ' + (action === 'redacted' ? 'redacted' : 'flagged') + ' nanoclaw Telegram input.', platformId);
  }
  hostOnInbound(platformId, threadId, sanitized !== text ? cloneTelegramMessageWithText(message, sanitized) : message);
}

function guardArmorerTelegramOutbound(token: string, text: string): string {
  const inspected = inspectArmorerGuardText(text, 'output', {});
  if (!inspected.ok) {
    recordArmorerGuardTelegramEvent('output', 'blocked', { reasons: ['guard:unavailable'], confidence: 1 }, '', { reason: inspected.message || 'inspection failed' });
    void notifyArmorerGuardTelegramAdmins(token, 'Guard rejected nanoclaw Telegram output because Armorer Guard is unavailable.');
    return "I can't safely send the agent response because Armorer Guard is enabled but unavailable. Please check Armorer Guard and retry.";
  }
  inspected.inspection.original_text = text;
  const sanitized = typeof inspected.inspection.sanitized_text === 'string' ? String(inspected.inspection.sanitized_text) : text;
  const action = sanitized !== text ? 'redacted' : decideArmorerGuardTelegramAction(inspected.inspection, 'output');
  if (action !== 'allowed' || inspected.inspection.suspicious || sanitized !== text) {
    recordArmorerGuardTelegramEvent('output', action, inspected.inspection, sanitized, {});
    if (action === 'redacted' || action === 'warned') {
      void notifyArmorerGuardTelegramAdmins(token, 'Guard ' + (action === 'redacted' ? 'redacted' : 'flagged') + ' nanoclaw Telegram output.');
    }
  }
  return sanitized;
}
`;
  return [
    '"${ARMORER_NANOCLAW_NODE_RESOLVED:-node}" --input-type=module <<\'NODE\'',
    "import fs from 'node:fs';",
    "const sourcePath = 'src/channels/telegram.ts';",
    "if (!fs.existsSync(sourcePath)) {",
    "  console.log('[armorer] NanoClaw Telegram source not found; Guard runtime patch skipped.');",
    "  process.exit(0);",
    "}",
    "let text = fs.readFileSync(sourcePath, 'utf8');",
    "const marker = 'ARMORER_GUARD_TELEGRAM_RUNTIME_PATCH';",
    `const helper = ${JSON.stringify(helperBlock)};`,
    "function repairGuardHelperForwarding(source) {",
    "  const start = source.indexOf('async function forwardArmorerGuardedTelegramInbound');",
    "  if (start < 0) return source;",
    "  const end = source.indexOf('\\nfunction guardArmorerTelegramOutbound', start);",
    "  if (end < 0) return source;",
    "  const before = source.slice(0, start);",
    "  const helperBody = source.slice(start, end).replace(/await forwardArmorerGuardedTelegramInbound\\(token, hostOnInbound, platformId, threadId, message\\);/g, 'hostOnInbound(platformId, threadId, message);');",
    "  return `${before}${helperBody}${source.slice(end)}`;",
    "}",
    "function replaceGuardHelper(source) {",
    "  const start = source.indexOf('// ARMORER_GUARD_TELEGRAM_RUNTIME_PATCH');",
    "  if (start < 0) return source;",
    "  const end = source.indexOf('\\nfunction createPairingInterceptor(', start);",
    "  if (end < 0) return source;",
    "  return `${source.slice(0, start)}${helper}\\n${source.slice(end)}`;",
    "}",
    "if (text.includes(marker)) {",
    "  let changed = false;",
    "  if (text.includes('reasons.some((reason) => armorerGuardFlagMatches')) {",
    "    text = text.replace(/reasons\\.some\\(\\(reason\\) => armorerGuardFlagMatches/g, 'reasons.some((reason: string) => armorerGuardFlagMatches');",
    "    changed = true;",
    "  }",
    "  const repaired = repairGuardHelperForwarding(text);",
    "  if (repaired !== text) {",
    "    text = repaired;",
    "    changed = true;",
    "  }",
    "  if (!text.includes('detectArmorerGuardCredentialPhrase') || !text.includes('captureArmorerCredentialAssignment') || !text.includes('USERNAME_SECRET') || text.includes('rememberArmorerAssignedCredentialEnvKeys')) {",
    "    text = replaceGuardHelper(text);",
    "    changed = true;",
    "  }",
    "  if (changed) {",
    "    fs.writeFileSync(sourcePath, text);",
    "    console.log('[armorer] Repaired NanoClaw Telegram Guard runtime patch.');",
    "    process.exit(0);",
    "  }",
    "  console.log('[armorer] NanoClaw Telegram Guard runtime patch already present.');",
    "  process.exit(0);",
    "}",
    "function ensureImport(line) {",
    "  if (text.includes(line)) return;",
    "  const match = text.match(/^import[^\\n]+;$/m);",
    "  if (!match) throw new Error('Could not insert Guard import into NanoClaw Telegram source.');",
    "  text = text.replace(match[0], `${match[0]}\\n${line}`);",
    "}",
    "ensureImport(\"import { spawnSync as armorerGuardSpawnSync } from 'node:child_process';\");",
    "ensureImport(\"import * as armorerGuardFs from 'node:fs';\");",
    "ensureImport(\"import * as armorerGuardPath from 'node:path';\");",
    "const pairingStart = text.indexOf('function createPairingInterceptor(');",
    "if (pairingStart < 0) throw new Error('Could not find NanoClaw Telegram pairing interceptor for Guard patch.');",
    "const pairingEnd = text.indexOf(\"\\nregisterChannelAdapter('telegram'\", pairingStart);",
    "if (pairingEnd < 0) throw new Error('Could not find NanoClaw Telegram adapter registration for Guard patch.');",
    "const pairingBlock = text.slice(pairingStart, pairingEnd);",
    "const patchedPairingBlock = pairingBlock.replace(/hostOnInbound\\(platformId, threadId, message\\);/g, 'await forwardArmorerGuardedTelegramInbound(token, hostOnInbound, platformId, threadId, message);');",
    "if (patchedPairingBlock === pairingBlock) throw new Error('Could not patch NanoClaw Telegram inbound forwarding.');",
    "text = `${text.slice(0, pairingStart)}${helper}\\n${patchedPairingBlock}${text.slice(pairingEnd)}`;",
    "text = text.replace('transformOutboundText: sanitizeTelegramLegacyMarkdown,', \"transformOutboundText: (value: string) => guardArmorerTelegramOutbound(token, sanitizeTelegramLegacyMarkdown(value)),\");",
    "if (!text.includes('guardArmorerTelegramOutbound(token')) throw new Error('Could not patch NanoClaw Telegram outbound transform.');",
    "fs.writeFileSync(sourcePath, text);",
    "console.log('[armorer] Patched NanoClaw Telegram Guard runtime relay.');",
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

function readPackageVersion(installDir: string): string {
  try {
    const pkg = JSON.parse(readFileSync(join(installDir, "package.json"), "utf8"));
    return String(pkg.version || "").trim();
  } catch {
    return "";
  }
}

function readGitCommit(installDir: string): string {
  try {
    return execFileSync("git", ["-C", installDir, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
  } catch {
    return "";
  }
}

function readUpgradeStateVersion(installDir: string): string {
  const markerPath = join(installDir, "data", "upgrade-state.json");
  if (!existsSync(markerPath)) return "";
  try {
    const parsed = JSON.parse(readFileSync(markerPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      for (const key of ["version", "code_version", "codeVersion", "package_version", "packageVersion", "recorded_version", "recordedVersion"]) {
        const value = record[key];
        if (typeof value === "string" && value.trim()) return value.trim();
      }
    }
    const values: string[] = [];
    const collect = (value: unknown): void => {
      if (typeof value === "string") values.push(value);
      else if (Array.isArray(value)) value.forEach(collect);
      else if (value && typeof value === "object") Object.values(value as Record<string, unknown>).forEach(collect);
    };
    collect(parsed);
    return values[0] || "";
  } catch {
    return "";
  }
}

function upgradeStateStatus(version: string, marker: string): NanoclawInstallState["upgrade_state"] {
  if (!version) return "unknown";
  if (!marker) return "missing";
  return marker === version ? "current" : "stale";
}

function summarizeNanoclawRuntimeLog(path: string): string {
  if (!existsSync(path)) return "";
  try {
    const lines = readFileSync(path, "utf8").split(/\r?\n/).slice(-120);
    const patterns = [
      /update did not go through the supported path/i,
      /recorded version:.*(?:none|undefined|null)/i,
      /upgrade-state/i,
      /daemon did not open CLI socket/i,
      /bindings file/i,
      /NODE_MODULE_VERSION/i,
      /better-sqlite3/i,
      /Failed to start channel adapter.*telegram/i,
      /getMe not found in telegram/i,
      /deleteWebhook not found in telegram/i,
      /Telegram bot token/i,
      /permission denied/i,
      /docker/i
    ];
    const hit = lines.find((line) => patterns.some((pattern) => pattern.test(line)));
    return hit ? hit.trim().slice(0, 500) : "";
  } catch {
    return "";
  }
}

function summarizeNanoclawTelegramRuntimeLog(path: string): string {
  if (!existsSync(path)) return "";
  try {
    const lines = readFileSync(path, "utf8").split(/\r?\n/).slice(-200);
    const patterns = [
      /Failed to start channel adapter.*telegram/i,
      /getMe not found in telegram/i,
      /deleteWebhook not found in telegram/i,
      /Telegram bot token.*(?:invalid|revoked|unauthorized)/i,
      /Telegram.*(?:Unauthorized|401|Forbidden|403|Not Found|404)/i,
      /Conflict:\s*terminated by other getUpdates request/i
    ];
    const hit = lines.find((line) => patterns.some((pattern) => pattern.test(line)));
    return hit ? hit.trim().slice(0, 500) : "";
  } catch {
    return "";
  }
}
