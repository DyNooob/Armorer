import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ArmorerCoreStorage } from "@armorer/core";
import { createArmorerFlueHarness } from "../dist/index.js";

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
