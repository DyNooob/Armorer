import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ArmorerCoreStorage } from "@armorer/core";
import { armorerAgentToolNames, createArmorerFlueHarness, flueBuiltinToolNames } from "../dist/index.js";

const cliEntry = new URL("../dist/index.js", import.meta.url).pathname;

test("runs deterministic Armorer tools through the Flue harness boundary", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-"));
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "registry.json"),
    JSON.stringify({
      demo: {
        name: "demo",
        install_path: "/tmp/demo",
        agent_id: "demo",
        install_type: "docker-compose"
      }
    })
  );
  const harness = createArmorerFlueHarness({ storage: new ArmorerCoreStorage({ configDir: root }) });
  const response = await harness.runTurn({
    session: { id: "s1", source: "cli", metadata: {} },
    prompt: "agents list"
  });
  assert.equal(response.message, "Found 1 installed agent.");
});

test("uses a fallback agent for non-deterministic turns", async () => {
  const harness = createArmorerFlueHarness({
    fallbackAgent: {
      run: async () => ({ message: "fallback handled it" })
    }
  });
  const response = await harness.runTurn({
    session: { id: "s1", source: "cli", metadata: {} },
    prompt: "do something creative"
  });
  assert.equal(response.message, "fallback handled it");
});

test("exposes Armorer Ops tools for lifecycle, setup, vault, channels, and telemetry", async () => {
  const tools = armorerAgentToolNames();
  for (const name of [
    "armorer_install_agent",
    "armorer_agent_setup_summary",
    "armorer_apply_nanoclaw_setup",
    "armorer_apply_openclaw_setup",
    "armorer_vault_save_model_credential",
    "armorer_vault_connections",
    "armorer_vault_connection_grant",
    "armorer_gmail_search",
    "armorer_notion_search",
    "armorer_channels_update",
    "armorer_telegram_start_pairing",
    "armorer_runtime_events"
  ]) {
    assert.equal(tools.includes(name), true, `${name} should be exposed`);
  }
});

test("documents local Flue shell and filesystem tools for diagnostics", async () => {
  assert.deepEqual(flueBuiltinToolNames(), ["read", "write", "edit", "bash", "grep", "glob", "task"]);
});

test("reports deterministic Armorer Ops capabilities", async () => {
  const harness = createArmorerFlueHarness({
    fallbackAgent: {
      run: async () => ({ message: "fallback should not run" })
    }
  });
  const response = await harness.runTurn({
    session: { id: "s1", source: "cli", metadata: {} },
    prompt: "armorer actions"
  });
  assert.match(response.message, /Armorer Manager can call/);
  assert.equal(response.data.tools.includes("armorer_vault_save_model_credential"), true);
  assert.equal(response.data.sandbox, "local");
  assert.equal(response.data.flue_builtin_tools.includes("bash"), true);
});

test("exposes a JSON CLI boundary for the Flue harness", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-cli-"));
  await writeFile(
    join(root, "registry.json"),
    JSON.stringify({
      demo: {
        name: "demo",
        install_path: "/tmp/demo",
        agent_id: "demo",
        install_type: "docker-compose"
      }
    })
  );
  const stdout = await runCliWithInput(JSON.stringify({ prompt: "agents list", config_dir: root }));
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.response.message, "Found 1 installed agent.");
});

function runCliWithInput(input) {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [cliEntry, "run"], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr || `armorer-flue exited with ${code}`));
    });
    child.stdin.end(input);
  });
}
