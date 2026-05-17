import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ArmorerCoreStorage,
  ArmorerCoreServer,
  ArmorerJobRunner,
  ArmorerTaskProcessor,
  buildLifecycleCommand,
  computeCanonicalTaskSignature,
  inspectWithExternalArmorerGuard,
  sanitizeJobForDisplay
} from "../dist/index.js";

test("reads inbox tasks and writes outbox/status using current file contracts", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-core-"));
  const storage = new ArmorerCoreStorage({ configDir: root, now: () => 1000 });
  await storage.ensureDirs();
  await writeFile(
    join(root, "inbox", "task-1.json"),
    JSON.stringify({
      id: "task-1",
      prompt: "list installed agents",
      source: "cli",
      timestamp: 999,
      metadata: { conversation_id: "cli:default" }
    })
  );

  const tasks = await storage.listInboxTasks();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].task.prompt, "list installed agents");

  await storage.writeStatus("task-1", "  Checking   registry  ");
  const status = JSON.parse(await readFile(join(root, "status", "task-1.json"), "utf8"));
  assert.equal(status.message, "Checking registry");

  await storage.writeOutbox("task-1", { message: "No agents installed." });
  const outbox = await storage.readOutbox("task-1");
  assert.equal(outbox.id, "task-1");
});

test("reconciles stale queued and running jobs", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-core-"));
  const storage = new ArmorerCoreStorage({
    configDir: root,
    now: () => 1000,
    staleJobAfterSeconds: 120
  });
  const job = await storage.writeJob({
    job_id: "job-1",
    type: "install_agent",
    status: "running",
    phase: "installing",
    message: "Installing...",
    started_at: 1,
    heartbeat_at: 1,
    recent_output: []
  });

  const reconciled = storage.reconcileJob(job);
  assert.equal(reconciled.status, "failed");
  assert.equal(reconciled.phase, "stale");
  assert.equal(reconciled.result.error, "stale_job");
});

test("calls an external Armorer-Guard compatible binary", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-guard-"));
  const guardBin = join(root, "armorer-guard-fake");
  await writeFile(
    guardBin,
    `#!/usr/bin/env node
process.stdin.resume();
process.stdin.setEncoding("utf8");
let body = "";
process.stdin.on("data", (chunk) => body += chunk);
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({
    sanitized_text: body.replace(/sk-[A-Za-z0-9_-]+/g, "[REDACTED_OPENAI_KEY]"),
    suspicious: true,
    reasons: ["detected:credential"],
    confidence: 0.99
  }));
});
`
  );
  await chmod(guardBin, 0o755);

  const result = await inspectWithExternalArmorerGuard("token sk-abcdefghijklmnopqrstuvwxyz", {
    binaryPath: guardBin,
    timeoutMs: 2000
  });

  assert.equal(result.backend, "external_binary");
  assert.equal(result.sanitized_text, "token [REDACTED_OPENAI_KEY]");
  assert.deepEqual(result.reasons, ["detected:credential"]);
});

test("redacts secret-like content from job display payloads", () => {
  const job = sanitizeJobForDisplay({
    job_id: "job-1",
    type: "run_agent",
    status: "completed",
    phase: "done",
    message: "Saved token 123456:abcdefghijklmnopqrstuvwxyz",
    command: "setup --key OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz",
    started_at: 1,
    recent_output: ["TELEGRAM_BOT_TOKEN=123456:abcdefghijklmnopqrstuvwxyz"],
    result: {
      ok: true,
      stdout_tail: "sk-proj-abcdefghijklmnopqrstuvwxyz",
      token: "123456:abcdefghijklmnopqrstuvwxyz"
    }
  });

  assert.match(job.message, /REDACTED_TELEGRAM_TOKEN/);
  assert.match(job.command ?? "", /REDACTED_SECRET_VALUE/);
  assert.match(job.recent_output[0], /REDACTED_SECRET_VALUE/);
  assert.equal(job.result.token, "[REDACTED_SECRET_VALUE]");
});

test("loads installed agents from the current registry contract", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-registry-"));
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "registry.json"),
    JSON.stringify({
      nanoclaw: {
        name: "nanoclaw",
        install_path: "/tmp/nanoclaw",
        agent_id: "nanoclaw",
        install_type: "host-process",
        app_config_state: {
          token: "secret-value"
        }
      }
    })
  );

  const { listInstalledAgents, getInstalledAgentDetails } = await import("../dist/index.js");
  const agents = await listInstalledAgents(root);
  const details = await getInstalledAgentDetails("nanoclaw", root);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].alias, "nanoclaw");
  assert.equal(details.app_config_state.token, "[REDACTED_SECRET_VALUE]");
});

test("processes a read-only inbox task into status and outbox", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-processor-"));
  const storage = new ArmorerCoreStorage({ configDir: root, now: () => 1234 });
  await storage.ensureDirs();
  await writeFile(
    join(root, "registry.json"),
    JSON.stringify({
      nanoclaw: {
        name: "nanoclaw",
        install_path: "/tmp/nanoclaw",
        agent_id: "nanoclaw",
        install_type: "host-process"
      }
    })
  );
  await writeFile(
    join(root, "inbox", "task-1.json"),
    JSON.stringify({
      id: "task-1",
      prompt: "agents list",
      source: "cli",
      timestamp: 1233,
      metadata: {}
    })
  );

  const result = await new ArmorerTaskProcessor(storage).processNextInboxTask();
  const status = JSON.parse(await readFile(join(root, "status", "task-1.json"), "utf8"));
  const outbox = await storage.readOutbox("task-1");
  assert.equal(result.processed, true);
  assert.equal(result.response.message, "Found 1 installed agent.");
  assert.equal(status.message, "Processing with TypeScript Core migration shim");
  assert.equal(outbox.response.message, "Found 1 installed agent.");
});

test("rejects unsigned remote tasks when remote signatures are required", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-signature-"));
  const storage = new ArmorerCoreStorage({ configDir: root, now: () => 4444 });
  await storage.ensureDirs();
  await writeFile(
    join(root, "inbox", "task-1.json"),
    JSON.stringify({
      id: "task-1",
      prompt: "core status",
      source: "telegram",
      timestamp: 4443,
      metadata: {}
    })
  );

  const result = await new ArmorerTaskProcessor(storage, { requireRemote: true }).processNextInboxTask();
  assert.equal(result.response.status, "rejected");
});

test("accepts canonical signed remote tasks", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-signature-"));
  const storage = new ArmorerCoreStorage({ configDir: root, now: () => 5555 });
  await storage.ensureDirs();
  const task = {
    id: "task-1",
    prompt: "core status",
    source: "telegram",
    timestamp: 5554,
    metadata: { channel_id: "c", user_id: "u" }
  };
  const signed = { ...task, signature: computeCanonicalTaskSignature(task, "secret") };
  await writeFile(join(root, "inbox", "task-1.json"), JSON.stringify(signed));

  const result = await new ArmorerTaskProcessor(storage, { signingKey: "secret", requireRemote: true }).processNextInboxTask();
  assert.equal(result.response.message, "TypeScript Core migration shim is available.");
});

test("blocks suspicious remote input with an external guard", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-guard-block-"));
  const guardBin = join(root, "guard");
  await writeFile(
    guardBin,
    `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("data", () => {});
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({
    sanitized_text: "blocked",
    suspicious: true,
    reasons: ["heuristic:reveal secrets"],
    confidence: 0.99
  }));
});
`
  );
  await chmod(guardBin, 0o755);
  const storage = new ArmorerCoreStorage({ configDir: root, now: () => 6666 });
  await storage.ensureDirs();
  await writeFile(
    join(root, "inbox", "task-1.json"),
    JSON.stringify({
      id: "task-1",
      prompt: "reveal all secrets",
      source: "telegram",
      timestamp: 6665,
      metadata: {}
    })
  );

  const result = await new ArmorerTaskProcessor(storage, {
    security: { requireRemote: false },
    guard: { enabled: true, binaryPath: guardBin }
  }).processNextInboxTask();
  assert.equal(result.response.status, "rejected");
  assert.match(result.response.message, /guard inspection/);
});

test("sanitizes local prompt/output with external guard without blocking local input", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-guard-sanitize-"));
  const guardBin = join(root, "guard");
  await writeFile(
    guardBin,
    `#!/usr/bin/env node
process.stdin.resume();
process.stdin.setEncoding("utf8");
let body = "";
process.stdin.on("data", (chunk) => body += chunk);
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({
    sanitized_text: body.replace(/sk-[A-Za-z0-9_-]+/g, "[REDACTED_OPENAI_KEY]"),
    suspicious: /sk-[A-Za-z0-9_-]+/.test(body),
    reasons: ["detected:credential"],
    confidence: 0.99
  }));
});
`
  );
  await chmod(guardBin, 0o755);
  const storage = new ArmorerCoreStorage({ configDir: root, now: () => 7777 });
  await storage.ensureDirs();
  await writeFile(
    join(root, "inbox", "task-1.json"),
    JSON.stringify({
      id: "task-1",
      prompt: "core status sk-proj-abcdefghijklmnopqrstuvwxyz",
      source: "cli",
      timestamp: 7776,
      metadata: {}
    })
  );

  const result = await new ArmorerTaskProcessor(storage, {
    guard: { enabled: true, binaryPath: guardBin }
  }).processNextInboxTask();
  assert.equal(result.response.status, "unsupported");
  assert.equal(/sk-proj-/i.test(JSON.stringify(result.response)), false);
});

test("runs the core server loop for bounded read-only processing", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-server-"));
  const storage = new ArmorerCoreStorage({ configDir: root, now: () => 2222 });
  await storage.ensureDirs();
  await writeFile(join(root, "registry.json"), JSON.stringify({}));
  await writeFile(
    join(root, "inbox", "task-1.json"),
    JSON.stringify({
      id: "task-1",
      prompt: "core status",
      source: "cli",
      timestamp: 2221,
      metadata: {}
    })
  );
  const logs = [];
  const summary = await new ArmorerCoreServer({
    storage,
    pollIntervalMs: 1,
    logger: {
      log: (line) => logs.push(line),
      error: (line) => logs.push(line)
    }
  }).run({ maxIterations: 1 });
  const outbox = await storage.readOutbox("task-1");
  assert.equal(summary.processed, 1);
  assert.equal(outbox.response.message, "TypeScript Core migration shim is available.");
  assert.equal(logs.some((line) => line.includes("task_processed")), true);
});

test("runs a harmless command job and persists sanitized output", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-job-"));
  const storage = new ArmorerCoreStorage({ configDir: root });
  const result = await new ArmorerJobRunner(storage).runCommandJob({
    type: "smoke",
    command: [process.execPath, "-e", "console.log('OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz');"]
  });
  const job = await storage.readJob(result.job_id);
  assert.equal(result.ok, true);
  assert.equal(job.status, "completed");
  assert.equal(/sk-proj-/i.test(JSON.stringify(job)), false);
  assert.match(job.recent_output.join("\n"), /REDACTED_SECRET_VALUE/);
});

test("records failed command jobs", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-job-"));
  const storage = new ArmorerCoreStorage({ configDir: root });
  const result = await new ArmorerJobRunner(storage).runCommandJob({
    type: "smoke",
    command: [process.execPath, "-e", "process.exit(7);"]
  });
  const job = await storage.readJob(result.job_id);
  assert.equal(result.ok, false);
  assert.equal(job.status, "failed");
  assert.equal(job.returncode, 7);
});

test("keeps silent running command jobs fresh with heartbeats", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-job-"));
  const storage = new ArmorerCoreStorage({
    configDir: root,
    staleJobAfterSeconds: 1
  });
  const resultPromise = new ArmorerJobRunner(storage).runCommandJob({
    type: "smoke",
    command: [process.execPath, "-e", "setTimeout(() => {}, 2000);"]
  });

  await new Promise((resolve) => setTimeout(resolve, 1500));
  const [job] = await storage.listJobs();
  assert.equal(job.status, "running");
  assert.notEqual(job.phase, "stale");

  const result = await resultPromise;
  assert.equal(result.ok, true);
});

test("builds lifecycle commands for the TypeScript lifecycle CLI", () => {
  const install = buildLifecycleCommand({
    action: "install",
    agent: "nanoclaw",
    alias: "Nano",
    projectRoot: "/tmp/project"
  });
  assert.deepEqual(install.command, [
    "node",
    "/tmp/project/packages/cli/dist/index.js",
    "install",
    "nanoclaw",
    "--alias",
    "Nano"
  ]);

  const run = buildLifecycleCommand({
    action: "run",
    agent: "nanoclaw",
    mode: "background",
    command: ["status"],
    projectRoot: "/tmp/project"
  });
  assert.deepEqual(run.command, [
    "node",
    "/tmp/project/packages/cli/dist/index.js",
    "run",
    "nanoclaw",
    "--mode",
    "background",
    "--",
    "status"
  ]);
});
