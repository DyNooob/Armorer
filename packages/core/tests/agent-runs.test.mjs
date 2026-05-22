import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  appendAgentRunEvent,
  createAgentRun,
  createArmorerFlueSessionStore,
  deleteArmorerFlueSessionsForUserSession,
  ensureAgentRunTables,
  linkAgentRunJob,
  latestIncompleteAgentRunForSession,
  listAgentRunEvents,
  readAgentRun,
  updateAgentRun
} from "../dist/index.js";

test("agent run SQLite migrations are idempotent", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-agent-runs-"));
  try {
    ensureAgentRunTables(root);
    ensureAgentRunTables(root);
    const run = createAgentRun({ configDir: root, surface: "manager", sessionId: "s1", prompt: "install nanoclaw" });
    assert.equal(run.status, "queued");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("agent run prompts redact sensitive setup values before persistence", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-agent-run-prompt-redaction-"));
  try {
    const prompt = [
      "Sensitive input supplied for Telegram token.",
      "Use it only for the requested credential or setup tool call.",
      "Never repeat or print this value in the response, logs, review summary, or tool output.",
      "Sensitive value: 123456789:ABCdefGHIjklMNOpqrstUVwxYZ",
      "",
      "Current user message:",
      "Sensitive value provided for: Telegram token"
    ].join("\n");
    const run = createAgentRun({ configDir: root, surface: "manager", sessionId: "s1", prompt });
    const loaded = readAgentRun(run.run_id, { configDir: root });

    assert.match(loaded.prompt, /Sensitive value: \[REDACTED_SECRET_VALUE\]/);
    assert.doesNotMatch(loaded.prompt, /123456789:ABCdefGHIjklMNOpqrstUVwxYZ/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("agent run text redaction covers camelCase secret labels", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-agent-run-camel-redaction-"));
  try {
    const run = createAgentRun({ configDir: root, surface: "manager", sessionId: "s1", prompt: "review" });
    updateAgentRun({
      configDir: root,
      runId: run.run_id,
      status: "completed",
      message: "telegramBotToken: plain-test-token",
      finalMessage: "providerApiKey=plain-provider-key",
      completed: true
    });
    const loaded = readAgentRun(run.run_id, { configDir: root });

    assert.equal(loaded.message, "telegramBotToken:[REDACTED_SECRET_VALUE]");
    assert.equal(loaded.final_message, "providerApiKey=[REDACTED_SECRET_VALUE]");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("agent run store links jobs and returns ordered event deltas", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-agent-run-events-"));
  try {
    const run = createAgentRun({ configDir: root, surface: "manager", sessionId: "s1", prompt: "install nanoclaw" });
    const first = appendAgentRunEvent({ configDir: root, runId: run.run_id, category: "tool_start", message: "Starting tool." });
    const second = appendAgentRunEvent({ configDir: root, runId: run.run_id, category: "job_progress", message: "Job running." });
    linkAgentRunJob({ configDir: root, runId: run.run_id, jobId: "job-1", jobType: "install_agent", agent: "nanoclaw", status: "running" });
    updateAgentRun({ configDir: root, runId: run.run_id, status: "monitoring_job", message: "Monitoring." });

    const loaded = readAgentRun(run.run_id, { configDir: root });
    assert.equal(loaded.status, "monitoring_job");
    assert.equal(loaded.jobs[0].job_id, "job-1");
    const delta = listAgentRunEvents({ configDir: root, runId: run.run_id, after: first.id });
    assert.equal(delta.some((event) => event.id === second.id), true);
    assert.equal(delta.some((event) => event.id === first.id), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("latest incomplete agent run lookup ignores completed and waiting runs", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-agent-run-latest-"));
  try {
    const completed = createAgentRun({ configDir: root, surface: "manager", sessionId: "s1", prompt: "done" });
    updateAgentRun({ configDir: root, runId: completed.run_id, status: "completed", message: "Done.", finalMessage: "Done.", completed: true });

    const waiting = createAgentRun({ configDir: root, surface: "manager", sessionId: "s1", prompt: "wait" });
    updateAgentRun({ configDir: root, runId: waiting.run_id, status: "waiting_for_user", message: "Waiting.", finalMessage: "Waiting.", completed: true });

    const active = createAgentRun({ configDir: root, surface: "manager", sessionId: "s1", prompt: "repair" });
    updateAgentRun({ configDir: root, runId: active.run_id, status: "repairing", message: "Repairing." });

    const otherSession = createAgentRun({ configDir: root, surface: "manager", sessionId: "s2", prompt: "other" });
    updateAgentRun({ configDir: root, runId: otherSession.run_id, status: "running", message: "Other." });

    const loaded = latestIncompleteAgentRunForSession({ configDir: root, surface: "manager", sessionId: "s1" });
    assert.equal(loaded.run_id, active.run_id);
    assert.equal(loaded.status, "repairing");

    updateAgentRun({ configDir: root, runId: active.run_id, status: "cancelled", message: "Stopped.", finalMessage: "Stopped.", completed: true });
    assert.equal(latestIncompleteAgentRunForSession({ configDir: root, surface: "manager", sessionId: "s1" }), null);
    assert.equal(latestIncompleteAgentRunForSession({ configDir: root, surface: "manager", sessionId: "s2" }).run_id, otherSession.run_id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Armorer Flue session store persists and deletes session data", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-session-store-"));
  try {
    const store = createArmorerFlueSessionStore(root);
    const data = { version: 3, entries: [], leafId: null, metadata: { hello: "world" }, createdAt: "now", updatedAt: "now" };
    await store.save("manager:s1", data);
    assert.deepEqual(await store.load("manager:s1"), data);
    await store.delete("manager:s1");
    assert.equal(await store.load("manager:s1"), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Armorer Flue session cleanup removes matching internal Codex rows", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-session-cleanup-"));
  try {
    const store = createArmorerFlueSessionStore(root);
    await store.save('agent-session:["armorer","armorer","s1"]', { poisoned: true });
    await store.save('agent-session:["armorer","armorer","telegram_123"]', { poisoned: "telegram" });
    await store.save('agent-session:["armorer","armorer","s2"]', { poisoned: false });

    const deleted = deleteArmorerFlueSessionsForUserSession({ configDir: root, sessionId: "s1" });
    const deletedSanitized = deleteArmorerFlueSessionsForUserSession({ configDir: root, sessionId: "telegram:123" });

    assert.equal(deleted, 1);
    assert.equal(deletedSanitized, 1);
    assert.equal(await store.load('agent-session:["armorer","armorer","s1"]'), null);
    assert.equal(await store.load('agent-session:["armorer","armorer","telegram_123"]'), null);
    assert.deepEqual(await store.load('agent-session:["armorer","armorer","s2"]'), { poisoned: false });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Armorer Flue session store preserves opaque Codex encrypted content", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-session-opaque-"));
  try {
    const store = createArmorerFlueSessionStore(root);
    const encryptedContent = "gAAAAAB-test-HGHU63-sk-proj-AAAAAAAAAAAAAAAAAAAAAAAA==";
    const data = {
      version: 3,
      entries: [
        {
          type: "message",
          message: {
            role: "assistant",
            content: [
              {
                type: "thinking",
                thinkingSignature: JSON.stringify({
                  id: "rs_test",
                  type: "reasoning",
                  encrypted_content: encryptedContent
                })
              }
            ]
          }
        }
      ]
    };

    await store.save("manager:s1", data);
    assert.deepEqual(await store.load("manager:s1"), data);
    assert.equal(JSON.stringify(await store.load("manager:s1")).includes(encryptedContent), true);
    assert.equal(JSON.stringify(await store.load("manager:s1")).includes("[REDACTED_OPENAI_KEY]"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
