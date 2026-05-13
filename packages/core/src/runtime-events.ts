import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import { resolveArmorerConfigDir } from "./storage.js";

const execFileAsync = promisify(execFile);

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
    const { stdout } = await execFileAsync("sqlite3", ["-json", dbPath, query], {
      timeout: 5000,
      maxBuffer: 1024 * 1024
    });
    const rows = JSON.parse(stdout || "[]");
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
      message: `Runtime events database is present, but sqlite3 could not read it: ${error instanceof Error ? error.message : String(error)}`
    };
  }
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
