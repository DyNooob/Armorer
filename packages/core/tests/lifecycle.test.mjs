import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { ArmorerConfigStore, ArmorerCoreStorage, listInstalledAgents, readRegistry, resolveInstallRoot, startLifecycleJob } from "../dist/index.js";
import { nanoclawCheckoutRefScript, nanoclawPinnedPnpmInstallCommand, nanoclawShortSocketPatchAndBuildScript } from "../dist/nanoclaw-runtime.js";

const execFileAsync = promisify(execFile);
process.env.ARMORER_OBSERVABILITY_AUTOSTART = "0";

test("install root honors appliance and explicit environment overrides", async () => {
  const previous = process.env.ARMORER_INSTALL_ROOT;
  try {
    process.env.ARMORER_INSTALL_ROOT = "/tmp/armorer-mounted-installed";
    assert.equal(resolveInstallRoot("/app/web/armorer-ui-selfhost"), "/tmp/armorer-mounted-installed");
  } finally {
    if (previous === undefined) delete process.env.ARMORER_INSTALL_ROOT;
    else process.env.ARMORER_INSTALL_ROOT = previous;
  }
});

test("installs from a playbook through the TypeScript lifecycle", async () => {
  const fixture = await makeLifecycleFixture("install");
  const result = await startLifecycleJob({
    action: "install",
    agent: "demo",
    alias: "demo-one",
    storage: fixture.storage,
    projectRoot: fixture.projectRoot
  });

  assert.equal(result.ok, true);
  const registry = await readRegistry(fixture.configDir);
  assert.equal(registry["demo-one"].agent_id, "demo");
  assert.equal(registry["demo-one"].install_type, "host-process");
  assert.match(await readFile(join(fixture.installRoot, "demo-one", "setup.txt"), "utf8"), /setup ran/);
});

test("reinstall preserves configured registry channels and Armorer Vault metadata", async () => {
  const fixture = await makeLifecycleFixture("reinstall-preserve");
  const first = await startLifecycleJob({
    action: "install",
    agent: "demo",
    alias: "demo-preserve",
    storage: fixture.storage,
    projectRoot: fixture.projectRoot
  });
  assert.equal(first.ok, true);

  const registryPath = join(fixture.configDir, "registry.json");
  const registry = JSON.parse(await readFile(registryPath, "utf8"));
  registry["demo-preserve"].channels_enabled = ["telegram"];
  registry["demo-preserve"].skills_enabled = ["memory"];
  registry["demo-preserve"].app_config_state = {
    enabled_channels: ["telegram"],
    credential_gateway: "armorer_vault"
  };
  registry["demo-preserve"].vault_provider = "armorer";
  registry["demo-preserve"].armorer_vault = {
    provider: "armorer",
    secret_keys: { TELEGRAM_BOT_TOKEN: "DEMO_PRESERVE__TELEGRAM_BOT_TOKEN" }
  };
  await writeFile(registryPath, JSON.stringify(registry));

  const second = await startLifecycleJob({
    action: "install",
    agent: "demo",
    alias: "demo-preserve",
    storage: fixture.storage,
    projectRoot: fixture.projectRoot
  });
  assert.equal(second.ok, true);

  const after = await readRegistry(fixture.configDir);
  assert.deepEqual(after["demo-preserve"].channels_enabled, ["telegram"]);
  assert.deepEqual(after["demo-preserve"].skills_enabled, ["memory"]);
  assert.deepEqual(after["demo-preserve"].app_config_state.enabled_channels, ["telegram"]);
  assert.equal(after["demo-preserve"].app_config_state.credential_gateway, "armorer_vault");
  assert.equal(after["demo-preserve"].vault_provider, "armorer");
  assert.equal(after["demo-preserve"].armorer_vault.secret_keys.TELEGRAM_BOT_TOKEN, "DEMO_PRESERVE__TELEGRAM_BOT_TOKEN");
});

test("lifecycle jobs persist observability parent context", async () => {
  const fixture = await makeLifecycleFixture("parent");
  const result = await startLifecycleJob({
    action: "install",
    agent: "demo",
    alias: "demo-parent",
    storage: fixture.storage,
    projectRoot: fixture.projectRoot,
    observabilityParent: {
      parentTraceId: "trace-parent-1",
      parentSpanId: "span-parent-1",
      initiator: "armorer-agent",
      initiatorSessionId: "session-parent-1"
    }
  });

  assert.equal(result.ok, true);
  const job = JSON.parse(await readFile(join(fixture.configDir, "jobs", `${result.job_id}.json`), "utf8"));
  assert.deepEqual(job.observability_parent, {
    parent_trace_id: "trace-parent-1",
    parent_span_id: "span-parent-1",
    initiator: "armorer-agent",
    initiator_session_id: "session-parent-1"
  });
});

test("runs, stops, and uninstalls a host-process app through TypeScript", async () => {
  const fixture = await makeLifecycleFixture("host");
  await startLifecycleJob({
    action: "install",
    agent: "demo",
    alias: "demo-two",
    storage: fixture.storage,
    projectRoot: fixture.projectRoot
  });

  const run = await startLifecycleJob({
    action: "run",
    agent: "demo-two",
    storage: fixture.storage,
    projectRoot: fixture.projectRoot
  });
  assert.equal(run.ok, true);

  const registry = await readRegistry(fixture.configDir);
  const pidPath = join(registry["demo-two"].install_path, ".armorer-run.pid");
  const pid = Number((await readFile(pidPath, "utf8")).trim());
  assert.ok(pid > 0);

  const stop = await startLifecycleJob({
    action: "stop",
    agent: "demo-two",
    storage: fixture.storage,
    projectRoot: fixture.projectRoot
  });
  assert.equal(stop.ok, true);

  const uninstall = await startLifecycleJob({
    action: "uninstall",
    agent: "demo-two",
    storage: fixture.storage,
    projectRoot: fixture.projectRoot,
    force: true
  });
  assert.equal(uninstall.ok, true);
  const after = await readRegistry(fixture.configDir);
  assert.equal(after["demo-two"], undefined);
});

test("creates NanoClaw short socket directories before background start", async () => {
  const fixture = await makeLifecycleFixture("nanoclaw-socket-dir");
  await startLifecycleJob({
    action: "install",
    agent: "demo",
    alias: "nanoclaw-socket-dir",
    storage: fixture.storage,
    projectRoot: fixture.projectRoot
  });
  const registryPath = join(fixture.configDir, "registry.json");
  const registry = JSON.parse(await readFile(registryPath, "utf8"));
  registry["nanoclaw-socket-dir"].agent_id = "nanoclaw";
  registry["nanoclaw-socket-dir"].run_commands = [{
    label: "Start NanoClaw",
    service: "host",
    command: nanoclawSocketServerCommand("fs.writeFileSync('socket-dir-exists.txt', String(fs.existsSync(path.dirname(sock))));"),
    category: "run"
  }];
  await writeFile(registryPath, JSON.stringify(registry));

  const run = await startLifecycleJob({
    action: "run",
    agent: "nanoclaw-socket-dir",
    storage: fixture.storage,
    projectRoot: fixture.projectRoot
  });
  assert.equal(run.ok, true);
  assert.equal(await readFile(join(fixture.installRoot, "nanoclaw-socket-dir", "socket-dir-exists.txt"), "utf8"), "true");

  const stop = await startLifecycleJob({
    action: "stop",
    agent: "nanoclaw-socket-dir",
    storage: fixture.storage,
    projectRoot: fixture.projectRoot
  });
  assert.equal(stop.ok, true);
  const stopJob = await fixture.storage.readJob(stop.job_id);
  const stopCommand = JSON.stringify(stopJob.command);
  assert.match(stopCommand, /dist\\*\/index/);
  assert.equal(stopCommand.includes("/proc"), true);
});

test("NanoClaw status requires CLI socket readiness, not only a live PID", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-status-socket-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    await mkdir(configDir, { recursive: true });
    await mkdir(installDir, { recursive: true });
    await writeFile(join(installDir, "package.json"), JSON.stringify({ version: "2.1.0" }));
    await writeFile(join(installDir, ".armorer-run.log"), "NanoClaw stopped: update did not go through the supported path\nrecorded version: none\n");
    await writeFile(join(installDir, ".armorer-run.pid"), String(process.pid));
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        nanoclaw: {
          name: "nanoclaw",
          install_path: installDir,
          agent_id: "nanoclaw",
          install_type: "host-process"
        }
      })
    );

    const agents = await listInstalledAgents(configDir);
    assert.equal(agents[0].status.state, "not_running");
    assert.equal(agents[0].status.socket_ready, false);
    assert.match(agents[0].status.runtime_log_cause, /supported path/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw install and run scripts include pinned checkout and upgrade marker verification", () => {
  assert.match(nanoclawCheckoutRefScript(), /ARMORER_NANOCLAW_REF/);
  assert.match(nanoclawCheckoutRefScript(), /git checkout --detach FETCH_HEAD/);
});

test("NanoClaw short socket helper rebuilds stale compiled socket files", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-socket-build-"));
  try {
    await mkdir(join(root, "src", "channels"), { recursive: true });
    await mkdir(join(root, "src", "cli"), { recursive: true });
    await mkdir(join(root, "dist", "channels"), { recursive: true });
    await mkdir(join(root, "dist", "cli"), { recursive: true });
    await writeFile(join(root, "package.json"), JSON.stringify({ packageManager: "pnpm@10.18.3", scripts: { build: "node build.mjs" } }));
    await writeFile(
      join(root, "build.mjs"),
      [
        "import fs from 'node:fs';",
        "fs.mkdirSync('dist/channels', { recursive: true });",
        "fs.mkdirSync('dist/cli', { recursive: true });",
        "fs.mkdirSync('dist', { recursive: true });",
        "fs.writeFileSync('dist/channels/cli.js', fs.readFileSync('src/channels/cli.ts', 'utf8'));",
        "fs.writeFileSync('dist/cli/socket-client.js', fs.readFileSync('src/cli/socket-client.ts', 'utf8'));",
        "fs.writeFileSync('dist/container-runner.js', fs.readFileSync('src/container-runner.ts', 'utf8'));",
        "fs.writeFileSync('build-ran.txt', '1');"
      ].join("\n")
    );
    await writeFile(join(root, "dist", "channels", "cli.js"), "return path.join(DATA_DIR, 'cli.sock');\n");
    await writeFile(join(root, "dist", "cli", "socket-client.js"), "export const DEFAULT_SOCKET_PATH = path.join(DATA_DIR, 'ncl.sock');\n");
    await writeFile(
      join(root, "src", "channels", "cli.ts"),
      "import path from 'node:path';\nconst DATA_DIR = 'data';\nexport function socketPath() { return path.join(DATA_DIR, 'cli.sock'); }\n"
    );
    await writeFile(
      join(root, "src", "cli", "socket-client.ts"),
      "import path from 'node:path';\nconst DATA_DIR = 'data';\nexport const DEFAULT_SOCKET_PATH = path.join(DATA_DIR, 'ncl.sock');\n"
    );
    await writeFile(
      join(root, "src", "container-runner.ts"),
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "const DATA_DIR = 'data';",
        "const GROUPS_DIR = 'groups';",
        "const log = { warn() {} };",
        "type VolumeMount = { hostPath: string; readonly?: boolean };",
        "function buildMounts(): VolumeMount[] {",
        "  const mounts: VolumeMount[] = [{ hostPath: path.join(DATA_DIR, 'v2-sessions', 'group', 'session'), readonly: false }];",
        "  return mounts;",
        "}",
        "async function buildContainerArgs(): Promise<string[]> {",
        "  return [];",
        "}",
        "void buildMounts;"
      ].join("\n")
    );
    await writeFile(join(root, "dist", "container-runner.js"), "function buildMounts(){return mounts;}\n");
    const old = new Date(Date.now() - 60_000);
    await utimes(join(root, "dist", "channels", "cli.js"), old, old);
    await utimes(join(root, "dist", "cli", "socket-client.js"), old, old);
    await utimes(join(root, "dist", "container-runner.js"), old, old);

    await execFileAsync("bash", ["-lc", nanoclawShortSocketPatchAndBuildScript()], {
      cwd: root,
      env: {
        ...process.env,
        ARMORER_NANOCLAW_NODE_RESOLVED: process.execPath,
        COREPACK_ENABLE_DOWNLOAD_PROMPT: "0"
      },
      timeout: 30000
    });

    assert.equal(await readFile(join(root, "build-ran.txt"), "utf8"), "1");
    assert.match(await readFile(join(root, "dist", "channels", "cli.js"), "utf8"), /NANOCLAW_CLI_SOCKET_PATH/);
    assert.match(await readFile(join(root, "dist", "cli", "socket-client.js"), "utf8"), /NANOCLAW_SOCKET_PATH/);
    assert.match(await readFile(join(root, "dist", "container-runner.js"), "utf8"), /ARMORER_WORKER_WRITABLE_MOUNTS_PATCH/);
    assert.match(await readFile(join(root, "dist", "container-runner.js"), "utf8"), /armorerEnsureWorkerWritableMounts\(mounts\);/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw pinned pnpm bootstrap is idempotent when the requested pnpm is already active", async () => {
  const fixture = await makePnpmBootstrapFixture("10.18.3");
  try {
    await runPnpmBootstrapFixture(fixture.root);

    assert.equal(await readFile(join(fixture.root, "pnpm-version"), "utf8"), "10.18.3");
    await assert.rejects(readFile(join(fixture.root, "corepack.log"), "utf8"), /ENOENT/);
    await assert.rejects(readFile(join(fixture.root, "npm.log"), "utf8"), /ENOENT/);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("NanoClaw pinned pnpm bootstrap activates the package-manager version with Corepack first", async () => {
  const fixture = await makePnpmBootstrapFixture("10.0.0");
  try {
    await runPnpmBootstrapFixture(fixture.root);

    assert.equal(await readFile(join(fixture.root, "pnpm-version"), "utf8"), "10.18.3");
    assert.match(await readFile(join(fixture.root, "corepack.log"), "utf8"), /prepare pnpm@10\.18\.3 --activate/);
    await assert.rejects(readFile(join(fixture.root, "npm.log"), "utf8"), /ENOENT/);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("NanoClaw pinned pnpm bootstrap falls back to forced npm global install for existing shims", async () => {
  const fixture = await makePnpmBootstrapFixture("10.0.0", { corepackFails: true });
  try {
    await runPnpmBootstrapFixture(fixture.root);

    assert.equal(await readFile(join(fixture.root, "pnpm-version"), "utf8"), "10.18.3");
    assert.match(await readFile(join(fixture.root, "corepack.log"), "utf8"), /prepare pnpm@10\.18\.3 --activate/);
    assert.match(await readFile(join(fixture.root, "npm.log"), "utf8"), /install --global --force pnpm@10\.18\.3/);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("host-process status does not report running when install path is gone", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-lifecycle-missing-path-"));
  const configDir = join(root, "config");
  const installDir = join(root, "missing-app");
  await mkdir(join(configDir, "host_processes"), { recursive: true });
  try {
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        gone: {
          name: "gone",
          install_path: installDir,
          agent_id: "nanoclaw",
          install_type: "host-process"
        }
      })
    );
    await writeFile(join(configDir, "host_processes", "gone.json"), JSON.stringify({ pid: process.pid, log_path: join(installDir, ".armorer-run.log") }));

    const agents = await listInstalledAgents(configDir);
    assert.equal(agents[0].status.state, "not_running");
    assert.match(agents[0].status.summary, /install path missing/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("custom host-process commands preserve arguments with spaces", async () => {
  const fixture = await makeLifecycleFixture("custom-command");
  await startLifecycleJob({
    action: "install",
    agent: "demo",
    alias: "demo-command",
    storage: fixture.storage,
    projectRoot: fixture.projectRoot
  });

  const script = "require('fs').writeFileSync('custom-command.txt', process.argv[1])";
  const run = await startLifecycleJob({
    action: "run",
    agent: "demo-command",
    command: ["node", "-e", script, "hello spaced world"],
    mode: "foreground",
    waitForCompletion: true,
    storage: fixture.storage,
    projectRoot: fixture.projectRoot
  });
  assert.equal(run.ok, true);
  assert.equal(await readFile(join(fixture.installRoot, "demo-command", "custom-command.txt"), "utf8"), "hello spaced world");
});

test("NanoClaw aliases get isolated socket paths, pid state, and scrubbed Telegram startup files", async () => {
  const fixture = await makeNanoclawRuntimeFixture("scoped", ["nano-one", "nano-two"]);
  try {
    const first = await startLifecycleJob({
      action: "run",
      agent: "nano-one",
      storage: fixture.storage,
      waitForCompletion: true
    });
    const second = await startLifecycleJob({
      action: "run",
      agent: "nano-two",
      storage: fixture.storage,
      waitForCompletion: true
    });

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    const firstJob = await fixture.storage.readJob(first.job_id);
    const secondJob = await fixture.storage.readJob(second.job_id);
    assert.match(firstJob.command, /armorer-nanoclaw-nano-one\/cli\.sock/);
    assert.doesNotMatch(firstJob.command, /armorer-nanoclaw-nano-two\/cli\.sock/);
    assert.match(secondJob.command, /armorer-nanoclaw-nano-two\/cli\.sock/);
    assert.doesNotMatch(secondJob.command, /armorer-nanoclaw-nano-one\/cli\.sock/);
    assert.match(firstJob.result.stdout_tail, /Materialized NanoClaw Telegram token for startup/);
    assert.match(firstJob.result.stdout_tail, /Scrubbed local NanoClaw secret files/);
    assert.match(firstJob.command, /ARMORER_WORKER_WRITABLE_MOUNTS_PATCH/);
    assert.match(firstJob.command, /Normalized NanoClaw runtime permissions/);
    assert.doesNotMatch(firstJob.command, /telegramTokenForNanoOne/);

    const firstPid = Number((await readFile(join(fixture.installDirs["nano-one"], ".armorer-run.pid"), "utf8")).trim());
    const secondPid = Number((await readFile(join(fixture.installDirs["nano-two"], ".armorer-run.pid"), "utf8")).trim());
    assert.ok(firstPid > 0);
    assert.ok(secondPid > 0);
    assert.notEqual(firstPid, secondPid);
    const firstState = JSON.parse(await readFile(join(fixture.configDir, "host_processes", "nano-one.json"), "utf8"));
    const secondState = JSON.parse(await readFile(join(fixture.configDir, "host_processes", "nano-two.json"), "utf8"));
    assert.equal(firstState.pid, firstPid);
    assert.equal(secondState.pid, secondPid);
    assert.doesNotMatch(await readFile(join(fixture.installDirs["nano-one"], ".env"), "utf8"), /TELEGRAM_BOT_TOKEN/);
    assert.doesNotMatch(await readFile(join(fixture.installDirs["nano-one"], "data", "env", "env"), "utf8"), /TELEGRAM_BOT_TOKEN/);
  } finally {
    await stopNanoclawFixture(fixture);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("running the same NanoClaw alias twice reuses the existing daemon", async () => {
  const fixture = await makeNanoclawRuntimeFixture("dedupe", ["nano-one"]);
  try {
    const first = await startLifecycleJob({
      action: "run",
      agent: "nano-one",
      storage: fixture.storage,
      waitForCompletion: true
    });
    assert.equal(first.ok, true);
    const firstPid = Number((await readFile(join(fixture.installDirs["nano-one"], ".armorer-run.pid"), "utf8")).trim());

    const second = await startLifecycleJob({
      action: "run",
      agent: "nano-one",
      storage: fixture.storage,
      waitForCompletion: true
    });
    assert.equal(second.ok, true);
    const secondPid = Number((await readFile(join(fixture.installDirs["nano-one"], ".armorer-run.pid"), "utf8")).trim());
    const secondJob = await fixture.storage.readJob(second.job_id);

    assert.equal(secondPid, firstPid);
    assert.match(secondJob.result.stdout_tail, /nano-one is already running as host process/);
  } finally {
    await stopNanoclawFixture(fixture);
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("NanoClaw custom commands receive the alias-scoped socket and gateway environment", async () => {
  const fixture = await makeNanoclawRuntimeFixture("custom-socket", ["nano-one"], { withTelegram: false });
  try {
    const script = "require('fs').writeFileSync('socket-env.json', JSON.stringify({socket:process.env.NANOCLAW_CLI_SOCKET_PATH||'', gateway:process.env.NANOCLAW_CREDENTIAL_GATEWAY||'', armorerGateway:process.env.ARMORER_NANOCLAW_CREDENTIAL_GATEWAY||'', skip:process.env.ARMORER_NANOCLAW_SKIP_ONECLI_GATEWAY||'', logLevel:process.env.LOG_LEVEL||'', debugWorker:process.env.ARMORER_NANOCLAW_DEBUG_WORKER||'', keepWorker:process.env.ARMORER_NANOCLAW_KEEP_WORKER||''}))";
    const run = await startLifecycleJob({
      action: "run",
      agent: "nano-one",
      command: ["node", "-e", script],
      mode: "foreground",
      waitForCompletion: true,
      storage: fixture.storage
    });

    assert.equal(run.ok, true);
    const observed = JSON.parse(await readFile(join(fixture.installDirs["nano-one"], "socket-env.json"), "utf8"));
    assert.match(observed.socket, /armorer-nanoclaw-nano-one\/cli\.sock$/);
    assert.equal(observed.gateway, "armorer_vault");
    assert.equal(observed.armorerGateway, "armorer_vault");
    assert.equal(observed.skip, "1");
    assert.equal(observed.logLevel, "debug");
    assert.equal(observed.debugWorker, "1");
    assert.equal(observed.keepWorker, "1");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("redacts credential-shaped NanoClaw chat command arguments before execution", async () => {
  const fixture = await makeLifecycleFixture("nanoclaw-command-redaction");
  await startLifecycleJob({
    action: "install",
    agent: "demo",
    alias: "nanoclaw-redact",
    storage: fixture.storage,
    projectRoot: fixture.projectRoot
  });
  const registryPath = join(fixture.configDir, "registry.json");
  const registry = JSON.parse(await readFile(registryPath, "utf8"));
  registry["nanoclaw-redact"].agent_id = "nanoclaw";
  await writeFile(registryPath, JSON.stringify(registry));

  const script = "require('fs').writeFileSync('redacted-command.txt', process.argv.slice(1).join(' '))";
  const run = await startLifecycleJob({
    action: "run",
    agent: "nanoclaw-redact",
    command: ["node", "-e", script, "chat", "echo sk-test-abcdefghijklmnopqrstuvwxyz123456"],
    mode: "foreground",
    waitForCompletion: true,
    storage: fixture.storage,
    projectRoot: fixture.projectRoot
  });
  assert.equal(run.ok, true);
  const observed = await readFile(join(fixture.installRoot, "nanoclaw-redact", "redacted-command.txt"), "utf8");
  assert.match(observed, /echo \[REDACTED_OPENAI_KEY\]/);
  assert.doesNotMatch(observed, /sk-test-abcdefghijklmnopqrstuvwxyz123456/);
});

async function makeLifecycleFixture(name) {
  const root = await mkdtemp(join(tmpdir(), `armorer-lifecycle-${name}-`));
  const projectRoot = join(root, "project");
  const configDir = join(root, "config");
  const installRoot = join(projectRoot, "installed");
  const repo = join(root, "demo-repo");
  const playbookDir = join(projectRoot, "catalog", "playbooks");
  await mkdir(playbookDir, { recursive: true });
  await mkdir(repo, { recursive: true });
  await writeFile(join(repo, "README.md"), "demo\n");
  await execFileAsync("git", ["init"], { cwd: repo });
  await execFileAsync("git", ["add", "README.md"], { cwd: repo });
  await execFileAsync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "init"], {
    cwd: repo
  });
  await writeFile(
    join(playbookDir, "demo.yaml"),
    [
      "id: demo",
      `repo_url: ${repo}`,
      "runtime_kind: host_process",
      "compose_subdir: .",
      "monitoring_mode: hybrid",
      "setup:",
      "  commands:",
      "    - label: Write setup marker",
      "      command: printf 'setup ran\\n' > setup.txt",
      "      cwd: .",
      "run:",
      "  startup_services: []",
      "  commands:",
      "    - label: Start demo",
      "      service: host",
      "      command: node -e \"setInterval(() => {}, 1000)\"",
      "      category: run"
    ].join("\n")
  );
  return {
    projectRoot,
    configDir,
    installRoot,
    storage: new ArmorerCoreStorage({ configDir, staleJobAfterSeconds: 9999 })
  };
}

async function makeNanoclawRuntimeFixture(name, aliases, options = {}) {
  const root = await mkdtemp(join(tmpdir(), `armorer-nanoclaw-lifecycle-${name}-`));
  const configDir = join(root, "config");
  const storage = new ArmorerCoreStorage({ configDir, staleJobAfterSeconds: 9999 });
  const store = new ArmorerConfigStore({ configDir });
  const registry = {};
  const installDirs = {};
  await mkdir(configDir, { recursive: true });
  for (const alias of aliases) {
    const installDir = join(root, alias);
    installDirs[alias] = installDir;
    await mkdir(join(installDir, "src", "channels"), { recursive: true });
    await mkdir(join(installDir, "src", "cli"), { recursive: true });
    await writeFile(
      join(installDir, ".env"),
      [
        "NANOCLAW_DISPLAY_NAME=Operator",
        "NANOCLAW_CREDENTIAL_GATEWAY=armorer_vault",
        "ARMORER_NANOCLAW_CREDENTIAL_GATEWAY=armorer_vault",
        "NANOCLAW_PROVIDER=codex",
        "NANOCLAW_MODEL=gpt-5.4",
        "ARMORER_NANOCLAW_SKIP_ONECLI_GATEWAY=1",
        "LOG_LEVEL=debug",
        "ARMORER_NANOCLAW_DEBUG_WORKER=1",
        "ARMORER_NANOCLAW_KEEP_WORKER=1",
        ""
      ].join("\n")
    );
    await writeFile(
      join(installDir, "src", "channels", "cli.ts"),
      "import path from 'node:path';\nconst DATA_DIR = 'data';\nexport function socketPath() {\n  return path.join(DATA_DIR, 'cli.sock');\n}\n"
    );
    await writeFile(
      join(installDir, "src", "cli", "socket-client.ts"),
      "import path from 'node:path';\nconst DATA_DIR = 'data';\nexport const DEFAULT_SOCKET_PATH = path.join(DATA_DIR, 'ncl.sock');\n"
    );

    const secretKeys = {};
    if (options.withTelegram !== false) {
      const key = `${alias.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}__TELEGRAM_BOT_TOKEN`;
      secretKeys.TELEGRAM_BOT_TOKEN = key;
      await store.saveToVault(key, alias === "nano-one" ? "111111:telegramTokenForNanoOneABCDE" : "222222:telegramTokenForNanoTwoABCDE", {
        description: `${alias} Telegram bot token`,
        aliases: ["TELEGRAM_BOT_TOKEN"]
      });
    }

    registry[alias] = {
      name: alias,
      install_path: installDir,
      agent_id: "nanoclaw",
      install_type: "host-process",
      run_commands: [
        {
          category: "run",
          service: "host",
          command: nanoclawSocketServerCommand()
        }
      ],
      app_config_state: options.withTelegram === false ? {} : { enabled_channels: ["telegram"] },
      channels_enabled: options.withTelegram === false ? [] : ["telegram"],
      vault_provider: "armorer",
      armorer_vault: {
        provider: "armorer",
        secret_keys: secretKeys
      }
    };
  }
  await writeFile(join(configDir, "registry.json"), JSON.stringify(registry));
  return { root, configDir, storage, installDirs, aliases };
}

async function stopNanoclawFixture(fixture) {
  for (const alias of fixture.aliases) {
    await startLifecycleJob({
      action: "stop",
      agent: alias,
      storage: fixture.storage,
      waitForCompletion: true
    }).catch(() => undefined);
  }
}

async function makePnpmBootstrapFixture(initialVersion, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-pnpm-bootstrap-"));
  const binDir = join(root, "bin");
  await mkdir(binDir, { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ packageManager: "pnpm@10.18.3" }));
  await writeFile(join(root, "pnpm-version"), initialVersion);
  if (options.corepackFails) await writeFile(join(root, "corepack-fails"), "1");

  await writeExecutable(
    join(binDir, "node"),
    ["#!/bin/sh", `exec ${JSON.stringify(process.execPath)} "$@"`, ""].join("\n")
  );
  await writeExecutable(
    join(binDir, "pnpm"),
    ["#!/bin/sh", `cat ${JSON.stringify(join(root, "pnpm-version"))}`, ""].join("\n")
  );
  await writeExecutable(
    join(binDir, "corepack"),
    [
      "#!/bin/sh",
      `echo "$@" >> ${JSON.stringify(join(root, "corepack.log"))}`,
      `[ -f ${JSON.stringify(join(root, "corepack-fails"))} ] && exit 1`,
      "case \"$1 $2 $3\" in",
      "  \"prepare pnpm@\"*) version=\"${2#pnpm@}\"; printf '%s' \"$version\" > " + JSON.stringify(join(root, "pnpm-version")) + " ;;",
      "esac",
      ""
    ].join("\n")
  );
  await writeExecutable(
    join(binDir, "npm"),
    [
      "#!/bin/sh",
      `echo "$@" >> ${JSON.stringify(join(root, "npm.log"))}`,
      "saw_force=0",
      "last=''",
      "for arg in \"$@\"; do",
      "  [ \"$arg\" = \"--force\" ] && saw_force=1",
      "  last=\"$arg\"",
      "done",
      "[ \"$saw_force\" = \"1\" ] || exit 42",
      "case \"$last\" in",
      "  pnpm@*) printf '%s' \"${last#pnpm@}\" > " + JSON.stringify(join(root, "pnpm-version")) + " ;;",
      "  *) exit 43 ;;",
      "esac",
      ""
    ].join("\n")
  );
  return { root, binDir };
}

async function writeExecutable(path, content) {
  await writeFile(path, content);
  await chmod(path, 0o755);
}

async function runPnpmBootstrapFixture(root) {
  await execFileAsync("bash", ["-c", nanoclawPinnedPnpmInstallCommand()], {
    cwd: root,
    env: {
      PATH: `${join(root, "bin")}:/usr/bin:/bin`,
      COREPACK_ENABLE_DOWNLOAD_PROMPT: "0"
    },
    timeout: 30000
  });
}

function nanoclawSocketServerCommand(extra = "") {
  const code = [
    "const fs=require('fs');",
    "const net=require('net');",
    "const path=require('path');",
    "const sock=process.env.NANOCLAW_CLI_SOCKET_PATH;",
    "if(!sock) throw new Error('NANOCLAW_CLI_SOCKET_PATH is required');",
    "fs.mkdirSync(path.dirname(sock),{recursive:true});",
    "try{fs.unlinkSync(sock)}catch{}",
    extra,
    "const server=net.createServer((socket)=>socket.end());",
    "server.listen(sock);",
    "process.on('SIGTERM',()=>server.close(()=>process.exit(0)));",
    "setInterval(()=>{},1000);"
  ].filter(Boolean).join("");
  return `node -e ${JSON.stringify(code)}`;
}
