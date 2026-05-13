import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { recordTrainingTrace } from "../dist/index.js";

test("records redacted training traces and exports", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-training-"));
  const result = await recordTrainingTrace({
    trace_id: "trace-1",
    session_id: "session-1",
    messages: [
      { role: "user", content: "token sk-proj-abcdefghijklmnopqrstuvwxyz" },
      { role: "assistant", content: "done" }
    ],
    provider: "flue",
    model: "harness",
    system_prompt: "system",
    task_type: "manager_chat",
    tool_names_exposed: ["agents list"],
    attempts: [{ token: "secret-value", output: "sk-proj-abcdefghijklmnopqrstuvwxyz" }],
    final_response: "done",
    outcome: "success",
    failure_labels: [],
    configDir: root,
    now: () => 1000
  });

  const raw = await readFile(result.raw_path, "utf8");
  const sft = await readFile(result.sft_export, "utf8");
  const trajectory = await readFile(result.trajectory_export, "utf8");
  assert.equal(raw.includes("sk-proj-abcdefghijklmnopqrstuvwxyz"), false);
  assert.equal(sft.includes("trace-1"), true);
  assert.equal(trajectory.includes("manager_chat"), true);
});
