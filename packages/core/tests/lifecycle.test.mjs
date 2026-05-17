import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { ArmorerCoreStorage, listInstalledAgents, readRegistry, startLifecycleJob } from "../dist/index.js";

const execFileAsync = promisify(execFile);
process.env.ARMORER_OBSERVABILITY_AUTOSTART = "0";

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
