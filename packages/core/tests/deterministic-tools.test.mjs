import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ArmorerCoreStorage,
  routeDeterministicCorePrompt,
  unsupportedDeterministicPromptResponse
} from "../dist/index.js";

test("routes shared deterministic core prompts", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-deterministic-"));
  try {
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
    const storage = new ArmorerCoreStorage({ configDir: root });

    const status = await routeDeterministicCorePrompt("status", storage);
    assert.equal(status.message, "TypeScript Core migration shim is available.");

    const agents = await routeDeterministicCorePrompt("agents", storage);
    assert.equal(agents.message, "Found 1 installed agent.");

    const agent = await routeDeterministicCorePrompt("agents get demo", storage);
    assert.equal(agent.message, "Loaded agent 'demo'.");

    const missing = await routeDeterministicCorePrompt("not a deterministic command", storage);
    assert.equal(missing, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("routes deterministic capabilities when supplied by the caller", async () => {
  const storage = new ArmorerCoreStorage();
  const response = await routeDeterministicCorePrompt("armorer actions", storage, {
    capabilities: () => ({
      tools: ["armorer_job_wait"],
      flueBuiltinTools: ["bash"]
    }),
    unsupportedResponse: unsupportedDeterministicPromptResponse()
  });

  assert.match(response.message, /1 Armorer Ops tool/);
  assert.deepEqual(response.data.tools, ["armorer_job_wait"]);
  assert.deepEqual(response.data.flue_builtin_tools, ["bash"]);
});
