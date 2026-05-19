import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import Database from "better-sqlite3";

import {
  armorerObservabilityEndpoint,
  observabilityAdapterSnapshot,
  observabilityEnvForAgent,
  observabilitySummary,
  runtimeEventsSummary,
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

test("observability summary reads SQLite directly without requiring sqlite3 CLI", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-observability-"));
  const previousPath = process.env.PATH;
  const previousAutostart = process.env.ARMORER_OBSERVABILITY_AUTOSTART;
  try {
    process.env.PATH = "";
    process.env.ARMORER_OBSERVABILITY_AUTOSTART = "0";
    seedObservabilityDatabase(join(configDir, "armorer.db"));

    const summary = await observabilitySummary({ configDir, limit: 10 });

    assert.equal(summary.ok, true);
    assert.equal(summary.traces.length, 1);
    assert.equal(summary.spans.length, 1);
    assert.equal(summary.events.length, 1);
    assert.equal(summary.message, undefined);
    assert.deepEqual(summary.metrics.trace_types, ["armorer_agent_chat"]);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousAutostart === undefined) delete process.env.ARMORER_OBSERVABILITY_AUTOSTART;
    else process.env.ARMORER_OBSERVABILITY_AUTOSTART = previousAutostart;
    await rm(configDir, { recursive: true, force: true });
  }
});

test("runtime events summary reads SQLite directly without requiring sqlite3 CLI", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-runtime-events-"));
  const previousPath = process.env.PATH;
  try {
    process.env.PATH = "";
    seedRuntimeEventsDatabase(join(configDir, "armorer.db"));

    const summary = await runtimeEventsSummary({ configDir, limit: 10 });

    assert.equal(summary.ok, true);
    assert.equal(summary.items.length, 1);
    assert.equal(summary.message, undefined);
    assert.deepEqual(summary.items[0], {
      id: "runtime-event-1",
      ts: 1,
      agent_alias: "armorer",
      agent_id: "armorer",
      event_type: "network",
      subtype: "connect",
      severity: "info",
      path: "/tmp/example",
      dst_host: "example.com",
      dst_ip: "93.184.216.34",
      dst_port: 443,
      verdict: "allowed",
      process_name: "armorer",
      container_id: "container-1",
      raw: { ok: true }
    });
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(configDir, { recursive: true, force: true });
  }
});

test("runtime events summary reports read failures without mentioning sqlite3 CLI", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-runtime-events-missing-table-"));
  const previousPath = process.env.PATH;
  try {
    process.env.PATH = "";
    const db = new Database(join(configDir, "armorer.db"));
    db.close();

    const summary = await runtimeEventsSummary({ configDir, limit: 10 });

    assert.equal(summary.ok, true);
    assert.deepEqual(summary.items, []);
    assert.match(String(summary.message || ""), /Armorer could not read its local SQLite database/i);
    assert.doesNotMatch(String(summary.message || ""), /sqlite3 could not read|spawn sqlite3|ENOENT/i);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(configDir, { recursive: true, force: true });
  }
});

function seedObservabilityDatabase(dbPath) {
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE observability_traces (
        id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        session_id TEXT,
        agent_id TEXT,
        agent_alias TEXT,
        source TEXT,
        trace_type TEXT,
        kind TEXT,
        name TEXT,
        status TEXT,
        started_at REAL,
        ended_at REAL,
        latency_ms REAL,
        provider TEXT,
        model TEXT,
        prompt_tokens INTEGER,
        completion_tokens INTEGER,
        total_tokens INTEGER,
        cost_usd REAL,
        alert_count INTEGER,
        redaction_state TEXT,
        attributes_json TEXT,
        created_at REAL NOT NULL
      );
      CREATE TABLE observability_spans (
        id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        span_id TEXT NOT NULL,
        parent_span_id TEXT,
        session_id TEXT,
        agent_id TEXT,
        agent_alias TEXT,
        source TEXT,
        span_type TEXT,
        name TEXT,
        status TEXT,
        started_at REAL,
        ended_at REAL,
        latency_ms REAL,
        provider TEXT,
        model TEXT,
        prompt_tokens INTEGER,
        completion_tokens INTEGER,
        total_tokens INTEGER,
        cost_usd REAL,
        input_json TEXT,
        output_json TEXT,
        payload_json TEXT,
        attributes_json TEXT,
        redaction_state TEXT,
        created_at REAL NOT NULL
      );
      CREATE TABLE observability_events (
        id TEXT PRIMARY KEY,
        trace_id TEXT,
        session_id TEXT,
        agent_id TEXT,
        agent_alias TEXT,
        source TEXT,
        event_type TEXT,
        subtype TEXT,
        severity TEXT,
        message TEXT,
        ts REAL NOT NULL,
        latency_ms REAL,
        provider TEXT,
        model TEXT,
        payload_json TEXT,
        redaction_state TEXT,
        created_at REAL NOT NULL
      );
    `);
    db.prepare(`
      INSERT INTO observability_traces (
        id, trace_id, session_id, agent_id, agent_alias, source, trace_type, kind, name,
        status, started_at, ended_at, latency_ms, provider, model, total_tokens,
        attributes_json, redaction_state, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "trace-row-1",
      "trace-1",
      "session-1",
      "armorer",
      "armorer",
      "armorer-agent",
      "armorer_agent_chat",
      "armorer_agent_chat",
      "Armorer Agent chat",
      "success",
      1,
      2,
      1000,
      "openai",
      "gpt-5.5",
      42,
      JSON.stringify({ route: "chat" }),
      "clean",
      2
    );
    db.prepare(`
      INSERT INTO observability_spans (
        id, trace_id, span_id, session_id, agent_id, agent_alias, source, span_type, name,
        status, started_at, ended_at, latency_ms, input_json, output_json, payload_json,
        attributes_json, redaction_state, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "span-row-1",
      "trace-1",
      "span-1",
      "session-1",
      "armorer",
      "armorer",
      "armorer-agent",
      "input",
      "User input",
      "success",
      1,
      1.1,
      100,
      JSON.stringify({ text: "hello" }),
      JSON.stringify({ text: "hi" }),
      JSON.stringify({}),
      JSON.stringify({}),
      "clean",
      2
    );
    db.prepare(`
      INSERT INTO observability_events (
        id, trace_id, session_id, agent_id, agent_alias, source, event_type, subtype,
        severity, message, ts, latency_ms, provider, model, payload_json, redaction_state,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "event-row-1",
      "trace-1",
      "session-1",
      "armorer",
      "armorer",
      "armorer-agent",
      "chat",
      "turn",
      "info",
      "chat completed",
      1.2,
      10,
      "openai",
      "gpt-5.5",
      JSON.stringify({}),
      "clean",
      2
    );
  } finally {
    db.close();
  }
}

function seedRuntimeEventsDatabase(dbPath) {
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE runtime_events (
        id TEXT PRIMARY KEY,
        ts REAL NOT NULL,
        agent_alias TEXT,
        agent_id TEXT,
        event_type TEXT,
        subtype TEXT,
        severity TEXT,
        path TEXT,
        dst_host TEXT,
        dst_ip TEXT,
        dst_port INTEGER,
        verdict TEXT,
        process_name TEXT,
        container_id TEXT,
        raw_json TEXT
      );
    `);
    db.prepare(`
      INSERT INTO runtime_events (
        id, ts, agent_alias, agent_id, event_type, subtype, severity, path,
        dst_host, dst_ip, dst_port, verdict, process_name, container_id, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "runtime-event-1",
      1,
      "armorer",
      "armorer",
      "network",
      "connect",
      "info",
      "/tmp/example",
      "example.com",
      "93.184.216.34",
      443,
      "allowed",
      "armorer",
      "container-1",
      JSON.stringify({ ok: true })
    );
  } finally {
    db.close();
  }
}
