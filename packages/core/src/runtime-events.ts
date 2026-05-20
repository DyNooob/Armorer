import { existsSync } from "node:fs";
import { join } from "node:path";

import Database from "better-sqlite3";

import { resolveArmorerConfigDir } from "./storage.js";

export interface RuntimeEventsOptions {
  configDir?: string;
  limit?: number;
  agent?: string;
  eventType?: string;
}

export async function runtimeEventsSummary(options: RuntimeEventsOptions = {}): Promise<{ ok: boolean; items: unknown[]; message?: string }> {
  const configDir = resolveArmorerConfigDir(options.configDir);
  const dbPath = join(configDir, "armorer.db");
  if (!existsSync(dbPath)) return { ok: true, items: [] };
  const limit = clampInt(options.limit ?? 100, 1, 500);
  const agent = String(options.agent || "").trim();
  const eventType = String(options.eventType || "").trim();
  const clauses: string[] = [];
  if (agent) {
    clauses.push(`agent_alias = ${sqlString(agent)}`);
  }
  if (eventType) {
    clauses.push(`event_type = ${sqlString(eventType)}`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const query = `
    SELECT json_object(
      'id', id,
      'ts', ts,
      'agent_alias', agent_alias,
      'agent_id', agent_id,
      'event_type', event_type,
      'subtype', subtype,
      'severity', severity,
      'path', path,
      'dst_host', dst_host,
      'dst_ip', dst_ip,
      'dst_port', dst_port,
      'verdict', verdict,
      'process_name', process_name,
      'container_id', container_id,
      'raw', json(raw_json)
    ) AS event_json
    FROM runtime_events
    ${where}
    ORDER BY ts DESC
    LIMIT ${limit};
  `;
  try {
    const rows = await sqliteRows(dbPath, query);
    const items = Array.isArray(rows)
      ? rows
          .map((row) => (row && typeof row === "object" && "event_json" in row ? (row as Record<string, unknown>).event_json : row))
          .map((value) => (typeof value === "string" ? safeJson(value) : value))
          .filter(Boolean)
      : [];
    return { ok: true, items };
  } catch (error) {
    return {
      ok: true,
      items: [],
      message: `Runtime events database is present, but Armorer could not read its local SQLite database: ${error instanceof Error ? error.message : String(error)}`
    };
  }
}

async function sqliteRows(dbPath: string, query: string): Promise<unknown[]> {
  let lastError: unknown = null;
  const statement = query.trim().replace(/;+\s*$/, "");
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let db: Database.Database | null = null;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      db.pragma("busy_timeout = 5000");
      return db.prepare(statement).all() as unknown[];
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (!isSqliteBusyError(error, message) || attempt === 3) break;
      await sleep(120 * (attempt + 1));
    } finally {
      try {
        db?.close();
      } catch {
        // Preserve the original read error.
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError || "sqlite read failed"));
}

function isSqliteBusyError(error: unknown, message: string): boolean {
  const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code || "") : "";
  return code === "SQLITE_BUSY" || /database is locked|SQLITE_BUSY/i.test(message);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function clampInt(value: number, min: number, max: number): number {
  const parsed = Number.isFinite(value) ? Math.trunc(value) : min;
  return Math.min(max, Math.max(min, parsed));
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
