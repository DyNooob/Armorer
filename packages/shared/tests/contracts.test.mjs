import assert from "node:assert/strict";
import test from "node:test";

import {
  isTerminalAgentRunStatus,
  normalizeOutboxResponse,
  parseAppRegistryFile,
  parseArmorerTask,
  parseJobRecord,
  parseOutboxEnvelope
} from "../dist/index.js";

test("treats waiting_for_user agent runs as terminal for UI streams", () => {
  assert.equal(isTerminalAgentRunStatus("waiting_for_user"), true);
  assert.equal(isTerminalAgentRunStatus("waiting_input"), true);
  assert.equal(isTerminalAgentRunStatus("waiting_permission"), true);
  assert.equal(isTerminalAgentRunStatus("needs_attention"), true);
  assert.equal(isTerminalAgentRunStatus("running"), false);
});

test("parses the existing inbox task contract", () => {
  const task = parseArmorerTask({
    id: "task-1",
    prompt: "install nanoclaw",
    source: "cli",
    timestamp: 1760000000.1,
    metadata: { conversation_id: "cli:default" },
    signature: "a".repeat(64)
  });

  assert.equal(task.id, "task-1");
  assert.equal(task.metadata.conversation_id, "cli:default");
});

test("normalizes legacy stringified outbox responses", () => {
  const envelope = parseOutboxEnvelope({
    id: "task-1",
    response: JSON.stringify({
      message: "Installing nanoclaw...",
      ui_action: { type: "track_job", job_id: "job-1" }
    }),
    timestamp: 1760000001.2
  });

  const response = normalizeOutboxResponse(envelope);
  assert.equal(response.message, "Installing nanoclaw...");
  assert.equal(response.ui_action.type, "track_job");
});

test("parses job records with heartbeat and recent output", () => {
  const job = parseJobRecord({
    job_id: "job-1",
    type: "install_agent",
    status: "running",
    phase: "installing",
    message: "Installing nanoclaw...",
    command: "armorer install nanoclaw --yes --skip-scan",
    started_at: 1760000002,
    heartbeat_at: 1760000003,
    recent_output: ["clone", "build"],
    returncode: null,
    result: null
  });

  assert.equal(job.status, "running");
  assert.deepEqual(job.recent_output, ["clone", "build"]);
});

test("preserves current registry fields and accepts migration fields", () => {
  const registry = parseAppRegistryFile({
    nanoclaw: {
      name: "nanoclaw",
      install_path: "/tmp/installed/nanoclaw",
      agent_id: "nanoclaw",
      install_type: "host-process",
      monitoring_mode: "hybrid",
      monitor_targets: ["data/**/*.sqlite"],
      run_commands: [{ label: "Start NanoClaw", command: "corepack pnpm run start" }],
      credential_refs: { OPENAI_API_KEY: "armorer-vault://OPENAI_API_KEY" },
      vault_provider: "armorer",
      schema_version: 1
    }
  });

  assert.equal(registry.nanoclaw.install_type, "host-process");
  assert.equal(registry.nanoclaw.credential_refs.OPENAI_API_KEY, "armorer-vault://OPENAI_API_KEY");
});
