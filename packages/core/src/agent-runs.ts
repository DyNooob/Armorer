import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import Database from "better-sqlite3";

import {
  isTerminalAgentRunStatus,
  type AgentRunEvent,
  type AgentRunEventCategory,
  type AgentRunJobLink,
  type AgentRunRecord,
  type AgentRunStatus,
  type JsonObject,
  type JsonValue
} from "@armorer/shared";

import { sanitizeJsonForDisplay, sanitizeTextForDisplay } from "./redaction.js";
import { resolveArmorerConfigDir } from "./storage.js";

type Db = Database.Database;

export interface AgentRunStoreOptions {
  configDir?: string;
}

export interface CreateAgentRunInput extends AgentRunStoreOptions {
  runId?: string;
  surface: string;
  sessionId: string;
  prompt: string;
  metadata?: JsonObject;
}

export interface UpdateAgentRunInput extends AgentRunStoreOptions {
  runId: string;
  status?: AgentRunStatus;
  message?: string;
  finalMessage?: string;
  repairAttempts?: number;
  completed?: boolean;
  metadata?: JsonObject;
}

export interface AppendAgentRunEventInput extends AgentRunStoreOptions {
  runId: string;
  category: AgentRunEventCategory;
  message?: string;
  payload?: JsonValue;
}

export interface LinkAgentRunJobInput extends AgentRunStoreOptions {
  runId: string;
  jobId: string;
  jobType?: string;
  agent?: string;
  status?: string;
}

export interface ListAgentRunEventsInput extends AgentRunStoreOptions {
  runId: string;
  after?: number;
  limit?: number;
}

export interface LatestAgentRunForSessionInput extends AgentRunStoreOptions {
  surface: string;
  sessionId: string;
}

export interface DeleteArmorerFlueSessionsForUserSessionInput extends AgentRunStoreOptions {
  sessionId: string;
}

export interface AgentRunDetails extends AgentRunRecord {
  jobs: AgentRunJobLink[];
}

export interface ArmorerSessionStore {
  save(id: string, data: unknown): Promise<void>;
  load(id: string): Promise<unknown | null>;
  delete(id: string): Promise<void>;
}

export function createAgentRun(input: CreateAgentRunInput): AgentRunRecord {
  const db = openAgentDb(input.configDir);
  const now = Date.now() / 1000;
  const runId = input.runId || randomUUID();
  const record: AgentRunRecord = {
    run_id: runId,
    surface: input.surface,
    session_id: input.sessionId,
    prompt: sanitizeTextForDisplay(input.prompt),
    status: "queued",
    message: "Queued.",
    repair_attempts: 0,
    metadata: input.metadata || {},
    created_at: now,
    updated_at: now,
    completed_at: null
  };
  db.prepare(`
    INSERT INTO armorer_agent_runs
      (run_id, surface, session_id, prompt, status, message, final_message, repair_attempts, metadata_json, created_at, updated_at, completed_at)
    VALUES
      (@run_id, @surface, @session_id, @prompt, @status, @message, @final_message, @repair_attempts, @metadata_json, @created_at, @updated_at, @completed_at)
  `).run({
    ...record,
    final_message: record.final_message || null,
    metadata_json: JSON.stringify(sanitizeJsonForDisplay(record.metadata || {}) as JsonValue)
  });
  appendAgentRunEvent({ configDir: input.configDir, runId, category: "status_change", message: "Queued.", payload: { status: "queued" } });
  return record;
}

export function updateAgentRun(input: UpdateAgentRunInput): AgentRunRecord | null {
  const db = openAgentDb(input.configDir);
  const current = readAgentRun(input.runId, { configDir: input.configDir });
  if (!current) return null;
  const now = Date.now() / 1000;
  const status = input.status ?? current.status;
  const message = input.message ?? current.message;
  const finalMessage = input.finalMessage ?? current.final_message ?? "";
  const repairAttempts = input.repairAttempts ?? current.repair_attempts;
  const metadata = input.metadata ?? current.metadata ?? {};
  const completedAt = input.completed || isTerminalAgentRunStatus(status)
    ? current.completed_at || now
    : current.completed_at || null;
  db.prepare(`
    UPDATE armorer_agent_runs
    SET status = ?, message = ?, final_message = ?, repair_attempts = ?, metadata_json = ?, updated_at = ?, completed_at = ?
    WHERE run_id = ?
  `).run(
    status,
    sanitizeTextForDisplay(message),
    sanitizeTextForDisplay(finalMessage),
    repairAttempts,
    JSON.stringify(sanitizeJsonForDisplay(metadata) as JsonValue),
    now,
    completedAt,
    input.runId
  );
  if (status !== current.status || message !== current.message) {
    appendAgentRunEvent({
      configDir: input.configDir,
      runId: input.runId,
      category: "status_change",
      message,
      payload: { status, previous_status: current.status }
    });
  }
  return readAgentRun(input.runId, { configDir: input.configDir });
}

export function appendAgentRunEvent(input: AppendAgentRunEventInput): AgentRunEvent {
  const db = openAgentDb(input.configDir);
  const now = Date.now() / 1000;
  const info = db.prepare(`
    INSERT INTO armorer_agent_events (run_id, category, message, payload_json, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    input.runId,
    String(input.category || "event"),
    sanitizeTextForDisplay(input.message || ""),
    JSON.stringify(sanitizeJsonForDisplay(input.payload ?? {}) as JsonValue),
    now
  );
  const id = Number(info.lastInsertRowid);
  return {
    id,
    run_id: input.runId,
    category: input.category,
    message: sanitizeTextForDisplay(input.message || ""),
    payload: sanitizeJsonForDisplay(input.payload ?? {}) as JsonValue,
    created_at: now
  };
}

export function linkAgentRunJob(input: LinkAgentRunJobInput): AgentRunJobLink {
  const db = openAgentDb(input.configDir);
  const now = Date.now() / 1000;
  db.prepare(`
    INSERT INTO armorer_agent_job_links (run_id, job_id, job_type, agent, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id, job_id) DO UPDATE SET
      job_type = excluded.job_type,
      agent = excluded.agent,
      status = excluded.status,
      updated_at = excluded.updated_at
  `).run(input.runId, input.jobId, input.jobType || "", input.agent || "", input.status || "", now, now);
  appendAgentRunEvent({
    configDir: input.configDir,
    runId: input.runId,
    category: "job_linked",
    message: `Tracking job ${input.jobId}.`,
    payload: { job_id: input.jobId, job_type: input.jobType || "", agent: input.agent || "", status: input.status || "" }
  });
  return {
    run_id: input.runId,
    job_id: input.jobId,
    job_type: input.jobType || "",
    agent: input.agent || "",
    status: input.status || "",
    created_at: now,
    updated_at: now
  };
}

export function updateAgentRunJobLink(input: LinkAgentRunJobInput): AgentRunJobLink | null {
  const db = openAgentDb(input.configDir);
  const now = Date.now() / 1000;
  db.prepare(`
    UPDATE armorer_agent_job_links
    SET status = coalesce(nullif(?, ''), status),
        job_type = coalesce(nullif(?, ''), job_type),
        agent = coalesce(nullif(?, ''), agent),
        updated_at = ?
    WHERE run_id = ? AND job_id = ?
  `).run(input.status || "", input.jobType || "", input.agent || "", now, input.runId, input.jobId);
  const row = db.prepare("SELECT * FROM armorer_agent_job_links WHERE run_id = ? AND job_id = ?").get(input.runId, input.jobId);
  return row ? rowToJobLink(row) : null;
}

export function readAgentRun(runId: string, options: AgentRunStoreOptions = {}): AgentRunDetails | null {
  const db = openAgentDb(options.configDir);
  const row = db.prepare("SELECT * FROM armorer_agent_runs WHERE run_id = ?").get(runId);
  if (!row) return null;
  return {
    ...rowToRun(row),
    jobs: db.prepare("SELECT * FROM armorer_agent_job_links WHERE run_id = ? ORDER BY created_at ASC").all(runId).map(rowToJobLink)
  };
}

export function latestIncompleteAgentRunForSession(input: LatestAgentRunForSessionInput): AgentRunDetails | null {
  const sessionId = String(input.sessionId || "").trim();
  const surface = String(input.surface || "manager").trim() || "manager";
  if (!sessionId) return null;
  const db = openAgentDb(input.configDir);
  const rows = db.prepare(`
    SELECT *
    FROM armorer_agent_runs
    WHERE session_id = ?
      AND surface = ?
      AND completed_at IS NULL
    ORDER BY updated_at DESC, created_at DESC
    LIMIT 10
  `).all(sessionId, surface);
  for (const row of rows) {
    const run = rowToRun(row);
    if (isTerminalAgentRunStatus(run.status)) continue;
    return {
      ...run,
      jobs: db.prepare("SELECT * FROM armorer_agent_job_links WHERE run_id = ? ORDER BY created_at ASC").all(run.run_id).map(rowToJobLink)
    };
  }
  return null;
}

export function listAgentRunEvents(input: ListAgentRunEventsInput): AgentRunEvent[] {
  const db = openAgentDb(input.configDir);
  const after = Math.max(0, Number(input.after || 0));
  const limit = Math.min(Math.max(1, Number(input.limit || 200)), 500);
  return db.prepare(`
    SELECT * FROM armorer_agent_events
    WHERE run_id = ? AND id > ?
    ORDER BY id ASC
    LIMIT ?
  `).all(input.runId, after, limit).map(rowToEvent);
}

export function createArmorerFlueSessionStore(configDir?: string): ArmorerSessionStore {
  return {
    async save(id: string, data: unknown): Promise<void> {
      const db = openAgentDb(configDir);
      const now = Date.now() / 1000;
      const dataJson = JSON.stringify(data ?? null);
      db.prepare(`
        INSERT INTO armorer_flue_sessions (id, data_json, created_at, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at
      `).run(id, dataJson, now, now);
    },
    async load(id: string): Promise<unknown | null> {
      const db = openAgentDb(configDir);
      const row = db.prepare("SELECT data_json FROM armorer_flue_sessions WHERE id = ?").get(id) as { data_json?: string } | undefined;
      if (!row?.data_json) return null;
      return JSON.parse(row.data_json) as unknown;
    },
    async delete(id: string): Promise<void> {
      const db = openAgentDb(configDir);
      db.prepare("DELETE FROM armorer_flue_sessions WHERE id = ?").run(id);
    }
  };
}

export function deleteArmorerFlueSessionsForUserSession(input: DeleteArmorerFlueSessionsForUserSessionInput): number {
  const sessionId = String(input.sessionId || "").trim();
  if (!sessionId) return 0;
  const db = openAgentDb(input.configDir);
  const flueSessionName = flueSafeSessionName(sessionId);
  const escapedSessionId = escapeSqlLike(flueSessionName);
  const info = db.prepare(`
    DELETE FROM armorer_flue_sessions
    WHERE id = ?
       OR id = ?
       OR id LIKE ? ESCAPE '\\'
  `).run(sessionId, flueSessionName, `%"${escapedSessionId}"%`);
  return Number(info.changes || 0);
}

export function ensureAgentRunTables(configDir?: string): void {
  openAgentDb(configDir);
}

const agentDbCache = new Map<string, Db>();

function openAgentDb(configDir?: string): Db {
  const resolved = resolveArmorerConfigDir(configDir);
  const dbPath = join(resolved, "armorer.db");
  const cached = agentDbCache.get(dbPath);
  if (cached && cached.open) return cached;
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  migrate(db);
  agentDbCache.set(dbPath, db);
  return db;
}

function migrate(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS armorer_agent_runs (
      run_id TEXT PRIMARY KEY,
      surface TEXT NOT NULL,
      session_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL,
      message TEXT NOT NULL,
      final_message TEXT,
      repair_attempts INTEGER NOT NULL DEFAULT 0,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at REAL NOT NULL,
      updated_at REAL NOT NULL,
      completed_at REAL
    );
    CREATE TABLE IF NOT EXISTS armorer_agent_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      category TEXT NOT NULL,
      message TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at REAL NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_armorer_agent_events_run_id_id ON armorer_agent_events(run_id, id);
    CREATE TABLE IF NOT EXISTS armorer_agent_job_links (
      run_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      job_type TEXT,
      agent TEXT,
      status TEXT,
      created_at REAL NOT NULL,
      updated_at REAL NOT NULL,
      PRIMARY KEY (run_id, job_id)
    );
    CREATE TABLE IF NOT EXISTS armorer_flue_sessions (
      id TEXT PRIMARY KEY,
      data_json TEXT NOT NULL,
      created_at REAL NOT NULL,
      updated_at REAL NOT NULL
    );
  `);
}

function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

function flueSafeSessionName(sessionId: string): string {
  return sessionId.trim().replace(/[^a-zA-Z0-9_.-]+/g, "_") || "default";
}

function rowToRun(row: unknown): AgentRunRecord {
  const record = row as Record<string, unknown>;
  return {
    run_id: String(record.run_id || ""),
    surface: String(record.surface || ""),
    session_id: String(record.session_id || ""),
    prompt: String(record.prompt || ""),
    status: String(record.status || ""),
    message: String(record.message || ""),
    final_message: String(record.final_message || ""),
    repair_attempts: Number(record.repair_attempts || 0),
    metadata: safeJsonObject(record.metadata_json),
    created_at: Number(record.created_at || 0),
    updated_at: Number(record.updated_at || 0),
    completed_at: record.completed_at == null ? null : Number(record.completed_at || 0)
  };
}

function rowToEvent(row: unknown): AgentRunEvent {
  const record = row as Record<string, unknown>;
  return {
    id: Number(record.id || 0),
    run_id: String(record.run_id || ""),
    category: String(record.category || ""),
    message: String(record.message || ""),
    payload: safeJson(record.payload_json),
    created_at: Number(record.created_at || 0)
  };
}

function rowToJobLink(row: unknown): AgentRunJobLink {
  const record = row as Record<string, unknown>;
  return {
    run_id: String(record.run_id || ""),
    job_id: String(record.job_id || ""),
    job_type: String(record.job_type || ""),
    agent: String(record.agent || ""),
    status: String(record.status || ""),
    created_at: Number(record.created_at || 0),
    updated_at: Number(record.updated_at || 0)
  };
}

function safeJson(value: unknown): JsonValue {
  if (typeof value !== "string" || !value.trim()) return {};
  try {
    return JSON.parse(value) as JsonValue;
  } catch {
    return {};
  }
}

function safeJsonObject(value: unknown): JsonObject {
  const parsed = safeJson(value);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as JsonObject : {};
}
