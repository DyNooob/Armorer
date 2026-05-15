import assert from "node:assert/strict";
import test from "node:test";

import {
  armorerObservabilityEndpoint,
  observabilityAdapterSnapshot,
  observabilityEnvForAgent,
  syncObservabilityAdapters
} from "../dist/index.js";

test("observability env points managed agents at the local collector", () => {
  const env = observabilityEnvForAgent({
    agentId: "nanoclaw",
    agentAlias: "NanoClaw3",
    source: "nanoclaw",
    sessionId: "session-1"
  });
  assert.equal(env.ARMORER_OBSERVABILITY_ENDPOINT, armorerObservabilityEndpoint());
  assert.equal(env.ARMORER_AGENT_ID, "nanoclaw");
  assert.equal(env.ARMORER_AGENT_ALIAS, "NanoClaw3");
  assert.equal(env.ARMORER_SESSION_ID, "session-1");
  assert.equal(env.ARMORER_TRACE_SOURCE, "nanoclaw");
});

test("observability V1 does not expose runtime file/database adapters", async () => {
  const snapshot = await observabilityAdapterSnapshot();
  assert.deepEqual(snapshot, []);
});

test("observability V1 sync reports runtime adapters as deferred", async () => {
  const result = await syncObservabilityAdapters({ dryRun: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.adapters, []);
  assert.match(String(result.message || ""), /deferred/i);
});
