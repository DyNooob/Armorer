import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ArmorerCoreStorage,
  ArmorerVaultStore,
  classifyFailure,
  getRecoveryOrchestrator,
  listRecoveryEvents,
  recordRecoveryEvent,
  recoveryEventsPath,
  vaultReadRescueCredential
} from "../dist/index.js";

test("recovery classifier recognizes built-in failure classes", () => {
  assert.equal(
    classifyFailure({
      runId: "r1",
      subagent: "nanoclaw",
      message: "NODE_MODULE_VERSION 141 was compiled against Node.js",
    }),
    "native_module_node_mismatch"
  );
  assert.equal(
    classifyFailure({
      runId: "r2",
      subagent: "nanoclaw",
      message: "connect ENOENT /tmp/armorer-nanoclaw/cli.sock",
    }),
    "subagent_socket_unreachable"
  );
  assert.equal(
    classifyFailure({
      runId: "r2b",
      subagent: "nanoclaw",
      message: "NanoClaw daemon did not open CLI socket at /var/folders/example/T/armorer-nanoclaw-nanoclaw/cli.sock; see .armorer-run.log.",
    }),
    "subagent_socket_unreachable"
  );
  assert.equal(
    classifyFailure({
      runId: "r2c",
      subagent: "nanoclaw",
      message: "NanoClaw daemon not reachable at /var/folders/example/T/armorer-nanoclaw-nanoclaw/cli.sock.\nStart the service (launchctl/systemd) before running ncl.",
    }),
    "subagent_socket_unreachable"
  );
  assert.equal(
    classifyFailure({
      runId: "r3",
      subagent: "nanoclaw",
      message: "Cannot find module '@anthropic-ai/claude-code'",
    }),
    "provider_addon_dependency_failed"
  );
});

test("orchestrator classifies then runs a registered strategy", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-recovery-success-"));
  try {
    const storage = new ArmorerCoreStorage({ configDir: root });
    let called = 0;
    const orchestrator = getRecoveryOrchestrator({
      storage,
      configDir: root,
      strategies: [{
        id: "test-repair",
        failureClass: "native_module_node_mismatch",
        maxAttempts: 1,
        async repair(context) {
          called++;
          await context.emit({
            phase: "verifying",
            status: "running",
            failure_class: context.failureClass,
            strategy_id: "test-repair",
            message: "Verifier ran."
          });
          return { ok: true, message: "Recovered in test.", data: { called } };
        }
      }]
    });
    const result = await orchestrator.interceptFailure({
      runId: "run-success",
      subagent: "nanoclaw",
      message: "NODE_MODULE_VERSION 141 was compiled against Node.js"
    });
    assert.equal(result.recovered, true);
    assert.equal(result.strategyId, "test-repair");
    assert.equal(called, 1);
    const events = await listRecoveryEvents({ configDir: root, runId: "run-success" });
    assert.ok(events.some((event) => event.phase === "succeeded"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("orchestrator bypasses Guard policy failures", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-recovery-guard-"));
  try {
    const storage = new ArmorerCoreStorage({ configDir: root });
    const orchestrator = getRecoveryOrchestrator({
      storage,
      configDir: root,
      strategies: [{
        id: "must-not-run",
        failureClass: "native_module_node_mismatch",
        maxAttempts: 1,
        async repair() {
          throw new Error("guard bypass failed");
        }
      }]
    });
    const result = await orchestrator.interceptFailure({
      runId: "run-guard",
      subagent: "nanoclaw",
      message: "NODE_MODULE_VERSION 141 was compiled against Node.js",
      guardReasons: ["policy:dangerous_tool_call"]
    });
    assert.equal(result.recovered, false);
    assert.equal(result.reason, "guard_policy");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("circuit breaker opens after repeated strategy failures", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-recovery-circuit-"));
  try {
    const storage = new ArmorerCoreStorage({ configDir: root });
    let attempts = 0;
    const orchestrator = getRecoveryOrchestrator({
      storage,
      configDir: root,
      strategies: [{
        id: "always-fails",
        failureClass: "native_module_node_mismatch",
        maxAttempts: 1,
        async repair() {
          attempts++;
          return { ok: false, message: "still broken" };
        }
      }]
    });
    for (let index = 0; index < 3; index++) {
      await orchestrator.interceptFailure({
        runId: `run-circuit-${index}`,
        subagent: "nanoclaw",
        message: "NODE_MODULE_VERSION 141 was compiled against Node.js"
      });
    }
    const blocked = await orchestrator.interceptFailure({
      runId: "run-circuit-blocked",
      subagent: "nanoclaw",
      message: "NODE_MODULE_VERSION 141 was compiled against Node.js"
    });
    assert.equal(attempts, 3);
    assert.equal(blocked.reason, "circuit_open");
    const circuit = JSON.parse(await readFile(join(root, "recovery_circuit.json"), "utf8"));
    assert.ok(circuit["always-fails::nanoclaw"].open_until > Date.now());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("orchestrator passes dry-run mode into strategies", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-recovery-dry-"));
  const previous = process.env.ARMORER_RECOVERY_DRY_RUN;
  process.env.ARMORER_RECOVERY_DRY_RUN = "1";
  try {
    const storage = new ArmorerCoreStorage({ configDir: root });
    let dryRunSeen = false;
    const orchestrator = getRecoveryOrchestrator({
      storage,
      configDir: root,
      strategies: [{
        id: "dry-run-strategy",
        failureClass: "native_module_node_mismatch",
        maxAttempts: 1,
        async repair(context) {
          dryRunSeen = context.dryRun;
          return { ok: true, message: "dry run observed" };
        }
      }]
    });
    const result = await orchestrator.interceptFailure({
      runId: "run-dry",
      subagent: "nanoclaw",
      message: "NODE_MODULE_VERSION 141 was compiled against Node.js"
    });
    assert.equal(result.recovered, true);
    assert.equal(dryRunSeen, true);
  } finally {
    if (previous === undefined) delete process.env.ARMORER_RECOVERY_DRY_RUN;
    else process.env.ARMORER_RECOVERY_DRY_RUN = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("rescue provider unknown strategy proposals are rejected without execution", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-recovery-rescue-"));
  const previousFetch = globalThis.fetch;
  try {
    const storage = new ArmorerCoreStorage({ configDir: root });
    const vault = new ArmorerVaultStore({ configDir: root });
    await vault.setSecret({
      key: "ARMORER_RESCUE_ANTHROPIC_SECRET",
      value: "test-rescue-key",
      label: "Test rescue key",
      type: "secret"
    });
    await writeFile(join(root, "rescue_provider.json"), JSON.stringify({
      provider: "anthropic-direct",
      model: "claude-test",
      credential_ref: "armorer-vault://rescue/anthropic",
      max_tokens: 100,
      timeout_ms: 1000,
      allow_subagent_provider_fallback: false
    }), "utf8");
    globalThis.fetch = async () => new Response(JSON.stringify({
      content: [{
        type: "text",
        text: JSON.stringify({
          classification: "novel_failure",
          confidence: 0.9,
          strategy_id: "not-registered",
          arguments: {},
          rationale_redacted: "test proposal"
        })
      }]
    }), { status: 200 });
    const orchestrator = getRecoveryOrchestrator({
      storage,
      configDir: root,
      strategies: [{
        id: "registered-only",
        failureClass: "native_module_node_mismatch",
        maxAttempts: 1,
        async repair() {
          throw new Error("unknown rescue strategy should not execute");
        }
      }]
    });
    const result = await orchestrator.interceptFailure({
      runId: "run-rescue-unknown",
      subagent: "nanoclaw",
      message: "A brand new error signature."
    });
    assert.equal(result.recovered, false);
    assert.equal(result.reason, "no_strategy");
    assert.ok(result.events.some((event) => event.details?.reason === "unknown_strategy"));
  } finally {
    globalThis.fetch = previousFetch;
    await rm(root, { recursive: true, force: true });
  }
});

test("rescue credential refs reject subagent-scoped paths before vault access", async () => {
  await assert.rejects(
    () => vaultReadRescueCredential("armorer-vault://subagent/nanoclaw"),
    /rescue/
  );
});

test("recovery event log rotates at five megabytes and keeps new events readable", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-recovery-rotate-"));
  try {
    await appendFile(recoveryEventsPath(root), `${"x".repeat(5 * 1024 * 1024 + 1)}\n`, "utf8");
    await recordRecoveryEvent({
      run_id: "run-rotate",
      phase: "detected",
      status: "observed",
      subagent: "nanoclaw",
      alias: "nanoclaw",
      message: "post-rotation event"
    }, root);
    const names = await readdir(root);
    assert.ok(names.some((name) => /^recovery_events-\d+\.jsonl$/.test(name)));
    const events = await listRecoveryEvents({ configDir: root, runId: "run-rotate" });
    assert.equal(events.length, 1);
    assert.equal(events[0].message, "post-rotation event");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
