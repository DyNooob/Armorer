import { execFile, spawn } from "node:child_process";
import { existsSync, openSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { JsonValue } from "@armorer/shared";

import { sanitizeJsonForDisplay } from "./redaction.js";
import { resolveArmorerConfigDir } from "./storage.js";

const execFileAsync = promisify(execFile);

export interface ObservabilityEnvOptions {
  configDir?: string;
  agentId: string;
  agentAlias: string;
  source: string;
  sessionId?: string;
}

export interface ObservabilityQueryOptions {
  configDir?: string;
  limit?: number;
  agent?: string;
  source?: string;
}

export interface ObservabilityRuntimeOptions {
  configDir?: string;
}

export interface ObservabilityEventInput {
  configDir?: string;
  trace_id?: string;
  session_id?: string;
  agent_id?: string;
  agent_alias?: string;
  source?: string;
  event_type?: string;
  subtype?: string;
  severity?: string;
  message?: string;
  ts?: number;
  latency_ms?: number;
  provider?: string;
  model?: string;
  payload?: Record<string, unknown>;
}

export interface ObservabilityTraceInput {
  configDir?: string;
  trace_id: string;
  trace_type?: "armorer_agent_chat" | "managed_app_install" | "managed_app_setup" | string;
  session_id?: string;
  agent_id?: string;
  agent_alias?: string;
  source?: string;
  kind?: string;
  name?: string;
  status?: string;
  started_at?: number;
  ended_at?: number;
  latency_ms?: number;
  provider?: string;
  model?: string;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost_usd?: number;
  alert_count?: number;
  attributes?: Record<string, unknown>;
}

export interface ObservabilitySpanInput {
  configDir?: string;
  trace_id: string;
  span_id?: string;
  parent_span_id?: string;
  session_id?: string;
  agent_id?: string;
  agent_alias?: string;
  source?: string;
  span_type?: string;
  name?: string;
  status?: string;
  started_at?: number;
  ended_at?: number;
  latency_ms?: number;
  provider?: string;
  model?: string;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost_usd?: number;
  input?: unknown;
  output?: unknown;
  payload?: Record<string, unknown>;
  attributes?: Record<string, unknown>;
}

export type ObservabilityAdapterStatus =
  | "not installed"
  | "source missing"
  | "source found"
  | "syncing"
  | "synced"
  | "parser unavailable"
  | "error";

export interface ObservabilityAdapterSource {
  path: string;
  kind: string;
  schema?: string;
  status?: ObservabilityAdapterStatus;
}

export interface ObservabilityAdapterSnapshot {
  agent: string;
  agent_id: string;
  install_path?: string;
  adapter: "openclaw" | "nanoclaw";
  status: ObservabilityAdapterStatus;
  message?: string;
  sources: ObservabilityAdapterSource[];
  tables?: string[];
  traces_emitted?: number;
  events_emitted?: number;
  traces_found?: number;
  events_found?: number;
  last_synced_at?: number;
  updated_at?: number;
}

export interface ObservabilityAdapterSyncOptions {
  configDir?: string;
  agent?: string;
  dryRun?: boolean;
}

const OWNED_TRACE_TYPES = ["armorer_agent_chat", "managed_app_install", "managed_app_setup", "ui_action"];

export function armorerObservabilityEndpoint(): string {
  const explicit = String(process.env.ARMORER_OBSERVABILITY_ENDPOINT || "").trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  const state = readGatewayStateSync();
  const persistedEndpoint = String(state.endpoint || "").trim();
  if (persistedEndpoint) return persistedEndpoint.replace(/\/+$/, "");
  const port = String(process.env.ARMORER_OBSERVABILITY_PORT || "18718").trim();
  return `http://127.0.0.1:${port}`;
}

export function observabilityEnvForAgent(options: ObservabilityEnvOptions): Record<string, string> {
  const sessionId = options.sessionId || `${options.agentAlias}-runtime`;
  return {
    ARMORER_OBSERVABILITY_ENDPOINT: armorerObservabilityEndpoint(),
    ARMORER_AGENT_ID: options.agentId,
    ARMORER_AGENT_ALIAS: options.agentAlias,
    ARMORER_SESSION_ID: sessionId,
    ARMORER_TRACE_SOURCE: options.source
  };
}

export async function ensureObservabilityGatewayRuntime(options: ObservabilityRuntimeOptions = {}): Promise<Record<string, unknown>> {
  if (String(process.env.ARMORER_OBSERVABILITY_AUTOSTART || "1").trim() === "0") {
    return { ok: false, status: "disabled", endpoint: armorerObservabilityEndpoint() };
  }
  const configDir = resolveArmorerConfigDir(options.configDir);
  const statePath = join(configDir, "observability-gateway.json");
  const existing = await readJsonIfExists(statePath);
  const pid = Number(existing.pid || 0);
  if (pid && isPidAlive(pid)) {
    const endpoint = armorerObservabilityEndpoint();
    if (await gatewaySupportsSpans(endpoint)) return { ok: true, status: "running", pid, endpoint, reused: true };
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Process exited between liveness check and restart.
    }
  }

  const binary = armorerGatewayBinaryPath();
  if (!existsSync(binary)) {
    return { ok: false, status: "missing", endpoint: armorerObservabilityEndpoint(), message: `Armorer gateway binary was not found at ${binary}.` };
  }
  await mkdir(configDir, { recursive: true });
  const logPath = join(configDir, "observability-gateway.log");
  const out = openSync(logPath, "a");
  const err = openSync(logPath, "a");
  const port = await resolveGatewayPort();
  const endpoint = `http://127.0.0.1:${port}`;
  const child = spawn(binary, ["serve"], {
    detached: true,
    stdio: ["ignore", out, err],
    env: {
      ...process.env,
      ARMORER_CONFIG_DIR: configDir,
      ARMORER_OBSERVABILITY_PORT: String(port)
    }
  });
  child.unref();
  await writeFile(statePath, `${JSON.stringify({ pid: child.pid || 0, endpoint, log_path: logPath, started_at: Date.now() / 1000 }, null, 2)}\n`, "utf8");
  await waitForGateway(endpoint);
  return { ok: true, status: "starting", pid: child.pid || 0, endpoint, log_path: logPath };
}

export async function emitObservabilityTrace(input: ObservabilityTraceInput): Promise<{ ok: boolean; message?: string }> {
  const runtime = await ensureObservabilityGatewayRuntime({ configDir: input.configDir }).catch(() => null);
  if (runtime && String(runtime.status || "") === "disabled") return { ok: false, message: "observability autostart disabled" };
  const now = Date.now() / 1000;
  return postCollector("/v1/armorer/traces", sanitizeJsonForDisplay({
    trace_id: input.trace_id,
    trace_type: input.trace_type || input.kind || "session",
    session_id: input.session_id,
    agent_id: input.agent_id,
    agent_alias: input.agent_alias,
    source: input.source || "armorer-ts",
    kind: input.kind || input.trace_type || "session",
    name: input.name || "",
    status: input.status || "observed",
    started_at: input.started_at || now,
    ended_at: input.ended_at,
    latency_ms: input.latency_ms,
    provider: input.provider,
    model: input.model,
    prompt_tokens: input.prompt_tokens,
    completion_tokens: input.completion_tokens,
    total_tokens: input.total_tokens,
    cost_usd: input.cost_usd,
    alert_count: input.alert_count,
    attributes: input.attributes || {}
  } as unknown as JsonValue) as Record<string, unknown>);
}

export async function emitObservabilitySpan(input: ObservabilitySpanInput): Promise<{ ok: boolean; message?: string }> {
  const runtime = await ensureObservabilityGatewayRuntime({ configDir: input.configDir }).catch(() => null);
  if (runtime && String(runtime.status || "") === "disabled") return { ok: false, message: "observability autostart disabled" };
  const now = Date.now() / 1000;
  return postCollector("/v1/armorer/spans", sanitizeJsonForDisplay({
    trace_id: input.trace_id,
    span_id: input.span_id,
    parent_span_id: input.parent_span_id,
    session_id: input.session_id,
    agent_id: input.agent_id,
    agent_alias: input.agent_alias,
    source: input.source || "armorer-ts",
    span_type: input.span_type || "event",
    name: input.name || "",
    status: input.status || "observed",
    started_at: input.started_at || now,
    ended_at: input.ended_at,
    latency_ms: input.latency_ms,
    provider: input.provider,
    model: input.model,
    prompt_tokens: input.prompt_tokens,
    completion_tokens: input.completion_tokens,
    total_tokens: input.total_tokens,
    cost_usd: input.cost_usd,
    input: input.input || {},
    output: input.output || {},
    payload: input.payload || {},
    attributes: input.attributes || {}
  } as unknown as JsonValue) as Record<string, unknown>);
}

export async function emitObservabilityEvent(input: ObservabilityEventInput): Promise<{ ok: boolean; message?: string }> {
  const runtime = await ensureObservabilityGatewayRuntime({ configDir: input.configDir }).catch(() => null);
  if (runtime && String(runtime.status || "") === "disabled") return { ok: false, message: "observability autostart disabled" };
  return postCollector("/v1/armorer/events", sanitizeJsonForDisplay({
    trace_id: input.trace_id,
    session_id: input.session_id,
    agent_id: input.agent_id,
    agent_alias: input.agent_alias,
    source: input.source || "armorer-ts",
    event_type: input.event_type || "runtime_event",
    subtype: input.subtype || "",
    severity: input.severity || "info",
    message: input.message || "",
    latency_ms: input.latency_ms,
    provider: input.provider,
    model: input.model,
    payload: input.payload || {},
    ts: input.ts || Date.now() / 1000
  } as unknown as JsonValue) as Record<string, unknown>);
}

export async function observabilitySummary(options: ObservabilityQueryOptions = {}): Promise<{
  ok: boolean;
  traces: unknown[];
  spans: unknown[];
  events: unknown[];
  metrics: Record<string, unknown>;
  adapters: ObservabilityAdapterSnapshot[];
  message?: string;
}> {
  const configDir = resolveArmorerConfigDir(options.configDir);
  await ensureObservabilityGatewayRuntime({ configDir }).catch(() => undefined);
  const dbPath = join(configDir, "armorer.db");
  if (!existsSync(dbPath)) return { ok: true, traces: [], spans: [], events: [], metrics: emptyMetrics(), adapters: [] };
  const limit = clampInt(options.limit ?? 100, 1, 500);
  const ownedTypeSql = OWNED_TRACE_TYPES.map(sqlString).join(",");
  const ownedTraceClause = `coalesce(trace_type, kind) IN (${ownedTypeSql})`;
  const traceWhere = filterWhere(options, ["agent_alias", "agent_id", "source"], [ownedTraceClause]);
  const scopedTraceIds = `SELECT trace_id FROM observability_traces ${traceWhere} ORDER BY created_at DESC LIMIT ${limit}`;
  const spanWhere = filterWhere(options, ["agent_alias", "agent_id", "source"], [
    `trace_id IN (${scopedTraceIds})`
  ]);
  const eventWhere = filterWhere(options, ["agent_alias", "agent_id", "source"], [
    `(trace_id IN (${scopedTraceIds}) OR source IN ('armorer-agent','armorer-setup','armorer-lifecycle','armorer-jobs'))`
  ]);

  const [traceResult, spanResult, eventResult] = await Promise.allSettled([
    sqliteJson(dbPath, traceQuery(traceWhere, limit)),
    sqliteJson(dbPath, spanQuery(spanWhere, Math.max(limit * 8, 200))),
    sqliteJson(dbPath, eventQuery(eventWhere, limit))
  ]);
  if (traceResult.status === "fulfilled") {
    const traces = rowsToJson(traceResult.value, "trace_json");
    const spans = spanResult.status === "fulfilled" ? rowsToJson(spanResult.value, "span_json") : [];
    const events = eventResult.status === "fulfilled" ? rowsToJson(eventResult.value, "event_json") : [];
    const warnings = [
      spanResult.status === "rejected" ? `spans: ${spanResult.reason instanceof Error ? spanResult.reason.message : String(spanResult.reason)}` : "",
      eventResult.status === "rejected" ? `events: ${eventResult.reason instanceof Error ? eventResult.reason.message : String(eventResult.reason)}` : ""
    ].filter(Boolean);
    return {
      ok: true,
      traces,
      spans,
      events,
      metrics: metricsFromRows(traces, events, spans),
      adapters: [],
      message: warnings.length ? `Observability loaded with partial detail. ${warnings.join("; ")}` : undefined
    };
  }
  {
    const error = traceResult.reason;
    return {
      ok: true,
      traces: [],
      spans: [],
      events: [],
      metrics: emptyMetrics(),
      adapters: [],
      message: `Observability database is present, but sqlite3 could not read it: ${error instanceof Error ? error.message : String(error)}`
    };
  }
}

export async function observabilityGatewayStatus(): Promise<Record<string, unknown>> {
  const runtime = await ensureObservabilityGatewayRuntime();
  try {
    const response = await fetch(`${armorerObservabilityEndpoint()}/status`, { cache: "no-store", signal: AbortSignal.timeout(1200) });
    const payload = await response.json().catch(() => ({}));
    const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
    return { ok: response.ok, runtime, ...record };
  } catch (error) {
    return { ok: false, service: "armorer-gateway", mode: "unreachable", runtime, message: error instanceof Error ? error.message : String(error) };
  }
}

export async function observabilityAdapterSnapshot(options: ObservabilityRuntimeOptions = {}): Promise<ObservabilityAdapterSnapshot[]> {
  void options;
  return [];
}

export async function syncObservabilityAdapters(options: ObservabilityAdapterSyncOptions = {}): Promise<{
  ok: boolean;
  adapters: ObservabilityAdapterSnapshot[];
  message?: string;
}> {
  void options;
  return {
    ok: true,
    adapters: [],
    message: "Runtime source adapters are deferred in Observability V1. Armorer only records owned chat, install, and setup traces."
  };
}

async function postCollector(path: string, payload: Record<string, unknown>): Promise<{ ok: boolean; message?: string }> {
  try {
    const response = await fetch(`${armorerObservabilityEndpoint()}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(1500)
    });
    return { ok: response.ok, message: response.ok ? "recorded" : `collector returned ${response.status}` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

async function gatewaySupportsSpans(endpoint: string): Promise<boolean> {
  try {
    const response = await fetch(`${endpoint}/status`, { cache: "no-store", signal: AbortSignal.timeout(600) });
    if (!response.ok) return false;
    const payload = await response.json().catch(() => ({}));
    return Boolean(payload && typeof payload === "object" && "spans" in payload);
  } catch {
    return false;
  }
}

async function waitForGateway(endpoint: string): Promise<void> {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    if (await gatewaySupportsSpans(endpoint)) return;
    await sleep(120);
  }
}

function traceQuery(whereSql: string, limit: number): string {
  return `
    SELECT json_object(
      'id', id,
      'trace_id', trace_id,
      'trace_type', coalesce(trace_type, kind),
      'session_id', session_id,
      'agent_id', agent_id,
      'agent_alias', agent_alias,
      'source', source,
      'kind', kind,
      'name', name,
      'status', status,
      'started_at', started_at,
      'ended_at', ended_at,
      'latency_ms', latency_ms,
      'provider', provider,
      'model', model,
      'prompt_tokens', prompt_tokens,
      'completion_tokens', completion_tokens,
      'total_tokens', total_tokens,
      'cost_usd', cost_usd,
      'alert_count', alert_count,
      'redaction_state', redaction_state,
      'attributes', ${sqliteJsonProjection("attributes_json", 24000)},
      'created_at', created_at
    ) AS trace_json
    FROM observability_traces
    ${whereSql}
    ORDER BY created_at DESC
    LIMIT ${limit};
  `;
}

function spanQuery(whereSql: string, limit: number): string {
  return `
    SELECT json_object(
      'id', id,
      'trace_id', trace_id,
      'span_id', span_id,
      'parent_span_id', parent_span_id,
      'session_id', session_id,
      'agent_id', agent_id,
      'agent_alias', agent_alias,
      'source', source,
      'span_type', span_type,
      'name', name,
      'status', status,
      'started_at', started_at,
      'ended_at', ended_at,
      'latency_ms', latency_ms,
      'provider', provider,
      'model', model,
      'prompt_tokens', prompt_tokens,
      'completion_tokens', completion_tokens,
      'total_tokens', total_tokens,
      'cost_usd', cost_usd,
      'input', ${sqliteJsonProjection("input_json", 96000)},
      'output', ${sqliteJsonProjection("output_json", 96000)},
      'payload', ${sqliteJsonProjection("payload_json", 24000)},
      'attributes', ${sqliteJsonProjection("attributes_json", 24000)},
      'redaction_state', redaction_state,
      'created_at', created_at
    ) AS span_json
    FROM observability_spans
    ${whereSql}
    ORDER BY (
      SELECT created_at
      FROM observability_traces
      WHERE observability_traces.trace_id = observability_spans.trace_id
    ) DESC, started_at ASC, created_at ASC
    LIMIT ${limit};
  `;
}

function eventQuery(whereSql: string, limit: number): string {
  return `
    SELECT json_object(
      'id', id,
      'trace_id', trace_id,
      'session_id', session_id,
      'agent_id', agent_id,
      'agent_alias', agent_alias,
      'source', source,
      'event_type', event_type,
      'subtype', subtype,
      'severity', severity,
      'message', message,
      'ts', ts,
      'latency_ms', latency_ms,
      'provider', provider,
      'model', model,
      'payload', ${sqliteJsonProjection("payload_json", 24000)},
      'redaction_state', redaction_state,
      'created_at', created_at
    ) AS event_json
    FROM observability_events
    ${whereSql}
    ORDER BY (
      SELECT created_at
      FROM observability_traces
      WHERE observability_traces.trace_id = observability_events.trace_id
    ) DESC, ts ASC
    LIMIT ${limit};
  `;
}

function filterWhere(options: ObservabilityQueryOptions, fields: string[], baseClauses: string[] = []): string {
  const clauses = [...baseClauses];
  const agent = String(options.agent || "").trim();
  const source = String(options.source || "").trim();
  if (agent && fields.includes("agent_alias")) clauses.push(`(agent_alias = ${sqlString(agent)} OR agent_id = ${sqlString(agent)})`);
  if (source && fields.includes("source")) clauses.push(`source = ${sqlString(source)}`);
  return clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
}

async function sqliteJson(dbPath: string, query: string): Promise<unknown[]> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const { stdout } = await execFileAsync("sqlite3", ["-cmd", "PRAGMA busy_timeout = 5000;", "-json", dbPath, query], {
        timeout: 15000,
        maxBuffer: 10 * 1024 * 1024
      });
      return parseSqliteJsonOutput(stdout);
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (!/database is locked|SQLITE_BUSY/i.test(message) || attempt === 3) break;
      await sleep(120 * (attempt + 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError || "sqlite read failed"));
}

function sqliteJsonProjection(column: string, maxBytes: number): string {
  const previewBytes = Math.min(maxBytes, 12000);
  return `
    CASE
      WHEN ${column} IS NULL OR ${column} = '' THEN json('{}')
      WHEN json_valid(${column}) AND length(${column}) <= ${maxBytes} THEN json(${column})
      WHEN json_valid(${column}) THEN json_object(
        'truncated', 1,
        'bytes', length(${column}),
        'preview', substr(${column}, 1, ${previewBytes})
      )
      ELSE json_object(
        'invalid_json', 1,
        'bytes', length(coalesce(${column}, '')),
        'preview', substr(coalesce(${column}, ''), 1, ${previewBytes})
      )
    END
  `;
}

function parseSqliteJsonOutput(stdout: string): unknown[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  const arrayStart = trimmed.indexOf("[");
  if (arrayStart > 0) {
    try {
      const parsed = JSON.parse(trimmed.slice(arrayStart));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      // Fall through to the more defensive parsing below.
    }
  }
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    for (const line of [...lines].reverse()) {
      try {
        const parsed = JSON.parse(line);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        // Keep scanning.
      }
    }
    throw new Error(`sqlite3 returned invalid JSON: ${trimmed.slice(0, 200)}`);
  }
}

function rowsToJson(rows: unknown[], key: string): unknown[] {
  return Array.isArray(rows)
    ? rows
        .map((row) => row && typeof row === "object" && key in row ? (row as Record<string, unknown>)[key] : row)
        .map((value) => typeof value === "string" ? safeJson(value) : value)
        .filter(Boolean)
    : [];
}

function metricsFromRows(traces: unknown[], events: unknown[], spans: unknown[] = []): Record<string, unknown> {
  const traceRecords = traces.flatMap(recordOrNone);
  const eventRecords = events.flatMap(recordOrNone);
  const spanRecords = spans.flatMap(recordOrNone);
  const latencies = traceRecords.map((row) => Number(row.latency_ms || 0)).filter((value) => Number.isFinite(value) && value > 0);
  const totalTokens = traceRecords.reduce((sum, row) => sum + safeNumber(row.total_tokens), 0);
  const costUsd = traceRecords.reduce((sum, row) => sum + safeNumber(row.cost_usd), 0);
  const alertCount = eventRecords.filter((row) => ["warn", "warning", "error", "critical"].includes(String(row.severity || "").toLowerCase())).length;
  return {
    trace_count: traceRecords.length,
    span_count: spanRecords.length,
    event_count: eventRecords.length,
    alert_count: alertCount,
    total_tokens: totalTokens,
    cost_usd: Number(costUsd.toFixed(6)),
    p95_latency_ms: percentile(latencies, 0.95),
    avg_latency_ms: latencies.length ? Math.round(latencies.reduce((sum, value) => sum + value, 0) / latencies.length) : 0,
    trace_types: Array.from(new Set(traceRecords.map((row) => String(row.trace_type || row.kind || "")).filter(Boolean))).sort(),
    active_sources: Array.from(new Set([...traceRecords, ...spanRecords, ...eventRecords].map((row) => String(row.source || "")).filter(Boolean))).sort(),
    agents: Array.from(new Set([...traceRecords, ...spanRecords, ...eventRecords].map((row) => String(row.agent_alias || row.agent_id || "")).filter(Boolean))).sort()
  };
}

function emptyMetrics(): Record<string, unknown> {
  return {
    trace_count: 0,
    span_count: 0,
    event_count: 0,
    alert_count: 0,
    total_tokens: 0,
    cost_usd: 0,
    p95_latency_ms: 0,
    avg_latency_ms: 0,
    trace_types: [],
    active_sources: [],
    agents: []
  };
}

function armorerGatewayBinaryPath(): string {
  const explicit = String(process.env.ARMORER_GATEWAY_BIN || "").trim();
  if (explicit) return explicit;
  const current = dirname(fileURLToPath(import.meta.url));
  return resolve(current, "..", "..", "..", "target", "debug", process.platform === "win32" ? "armorer-gateway.exe" : "armorer-gateway");
}

async function resolveGatewayPort(): Promise<number> {
  const preferred = Number(process.env.ARMORER_OBSERVABILITY_PORT || "18718");
  if (Number.isInteger(preferred) && preferred > 0 && await isPortAvailable(preferred)) return preferred;
  for (let port = 18719; port < 18780; port += 1) {
    if (await isPortAvailable(port)) return port;
  }
  return preferred || 18718;
}

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolveAvailable) => {
    const server = createServer();
    server.once("error", () => resolveAvailable(false));
    server.once("listening", () => server.close(() => resolveAvailable(true)));
    server.listen(port, "127.0.0.1");
  });
}

function readGatewayStateSync(): Record<string, unknown> {
  try {
    const path = join(resolveArmorerConfigDir(), "observability-gateway.json");
    return JSON.parse(existsSync(path) ? readFileSync(path, "utf8") : "{}");
  } catch {
    return {};
  }
}

async function readJsonIfExists(path: string): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return {};
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function recordOrNone(value: unknown): Record<string, unknown>[] {
  return value && typeof value === "object" && !Array.isArray(value) ? [value as Record<string, unknown>] : [];
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function safeNumber(value: unknown): number {
  const parsed = Number(value || 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return Math.round(sorted[index]);
}

function clampInt(value: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return min;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

function sqlString(value: string): string {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
