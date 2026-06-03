import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  armorerSelfDiagnostics,
  armorerSelfRepair
} from "../dist/index.js";

test("Armorer self diagnostics reports core subsystem checks without requiring credentials", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-self-diagnostics-"));
  try {
    const result = await armorerSelfDiagnostics({ configDir, secretBackend: "local" });
    const components = result.checks.map((check) => check.component).sort();
    assert.deepEqual(components, ["channel_runtime", "guard", "llm", "observability", "telegram", "vault"]);
    const llm = result.checks.find((check) => check.component === "llm");
    assert.equal(typeof llm.ok, "boolean");
    assert.equal(llm.repairable, false);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("Armorer self repair does not fabricate non-repairable LLM credentials", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-self-repair-"));
  try {
    const result = await armorerSelfRepair({ configDir, secretBackend: "local", components: ["llm"] });
    assert.equal(Array.isArray(result.repairs), true);
    assert.equal(result.repairs.length, 0);
    assert.equal(result.after.checks.find((check) => check.component === "llm").repairable, false);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});
