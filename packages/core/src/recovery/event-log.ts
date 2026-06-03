import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { JsonValue } from "@armorer/shared";

import { sanitizeJsonForDisplay, sanitizeTextForDisplay } from "../redaction.js";
import { resolveArmorerConfigDir } from "../storage.js";
import type { RecoveryEvent } from "./types.js";

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const ROTATED_KEEP = 5;

export async function recordRecoveryEvent(
  event: Omit<RecoveryEvent, "id" | "ts"> & { id?: string; ts?: number },
  configDir?: string
): Promise<RecoveryEvent> {
  const dir = resolveArmorerConfigDir(configDir);
  const row: RecoveryEvent = {
    ...event,
    id: event.id || randomUUID(),
    ts: Number(event.ts || Date.now() / 1000),
    message: sanitizeTextForDisplay(event.message || ""),
    details: jsonRecord(event.details || {})
  };
  await rotateRecoveryLogIfNeeded(dir);
  await mkdir(dirname(recoveryEventsPath(dir)), { recursive: true });
  await appendFile(recoveryEventsPath(dir), `${JSON.stringify(row)}\n`, "utf8");
  return row;
}

export async function listRecoveryEvents(options: { configDir?: string; limit?: number; runId?: string } = {}): Promise<RecoveryEvent[]> {
  const dir = resolveArmorerConfigDir(options.configDir);
  const limit = Math.max(1, Number(options.limit || 100));
  const runId = String(options.runId || "").trim();
  const files = await recoveryEventFiles(dir);
  const rows: RecoveryEvent[] = [];
  for (const file of files) {
    if (!existsSync(file)) continue;
    const text = await readFile(file, "utf8").catch(() => "");
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const row = normalizeRecoveryEvent(JSON.parse(trimmed));
        if (row && (!runId || row.run_id === runId)) rows.push(row);
      } catch {
        // Ignore corrupt lines; this is an operator log, not a transaction log.
      }
    }
  }
  return rows
    .sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0))
    .slice(0, limit);
}

export function recoveryEventToAlertItem(row: RecoveryEvent): Record<string, unknown> {
  const severity = row.status === "failed" || row.status === "escalated" ? "high" : row.status === "success" ? "low" : "medium";
  return {
    id: row.id,
    ts: row.ts,
    agent: row.alias || row.subagent || "armorer",
    source: "armorer-recovery",
    source_family: "recovery",
    severity,
    confidence: row.status === "success" ? 1 : 0.75,
    flags: [row.failure_class || "", row.strategy_id || "", row.phase].filter(Boolean),
    primary_flag: row.failure_class || row.phase,
    reasons: [row.message].filter(Boolean),
    status: row.status,
    action: row.phase,
    direction: "runtime",
    trace_stage: row.phase,
    scan_id: row.run_id,
    input_preview: row.message,
    output_preview: JSON.stringify(row.details || {}),
    incident_marker: row.run_id,
    metadata: row.details || {},
    policy: {}
  };
}

export async function recoveryAlertsPayload(options: { configDir?: string; limit?: number } = {}): Promise<Record<string, unknown>> {
  const rows = await listRecoveryEvents({ configDir: options.configDir, limit: options.limit || 100 });
  const items = rows.map(recoveryEventToAlertItem);
  return {
    ok: true,
    source_family: "recovery",
    recent_alert_count: items.length,
    latest_alert_at: rows[0]?.ts || null,
    alerts: items,
    items
  };
}

export function recoveryEventsPath(configDir?: string): string {
  return join(resolveArmorerConfigDir(configDir), "recovery_events.jsonl");
}

async function rotateRecoveryLogIfNeeded(configDir: string): Promise<void> {
  const path = recoveryEventsPath(configDir);
  if (!existsSync(path)) return;
  const info = await stat(path).catch(() => null);
  if (!info || info.size < MAX_LOG_BYTES) return;
  const rotated = join(configDir, `recovery_events-${Math.floor(Date.now() / 1000)}.jsonl`);
  await rename(path, rotated).catch(() => undefined);
  const rotatedFiles = (await readdir(configDir).catch(() => []))
    .filter((name) => /^recovery_events-\d+\.jsonl$/.test(name))
    .sort()
    .reverse();
  for (const stale of rotatedFiles.slice(ROTATED_KEEP)) {
    await rm(join(configDir, stale), { force: true }).catch(() => undefined);
  }
}

async function recoveryEventFiles(configDir: string): Promise<string[]> {
  const names = await readdir(configDir).catch(() => []);
  const rotated = names
    .filter((name) => /^recovery_events-\d+\.jsonl$/.test(name))
    .sort()
    .map((name) => join(configDir, name));
  return [...rotated, recoveryEventsPath(configDir)];
}

function normalizeRecoveryEvent(value: unknown): RecoveryEvent | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  return {
    id: String(row.id || ""),
    run_id: String(row.run_id || ""),
    ts: Number(row.ts || 0),
    phase: String(row.phase || "detected") as RecoveryEvent["phase"],
    status: String(row.status || "observed") as RecoveryEvent["status"],
    subagent: String(row.subagent || ""),
    alias: String(row.alias || row.subagent || ""),
    failure_class: row.failure_class ? String(row.failure_class) : undefined,
    strategy_id: row.strategy_id ? String(row.strategy_id) : undefined,
    message: String(row.message || ""),
    details: row.details && typeof row.details === "object" && !Array.isArray(row.details)
      ? row.details as RecoveryEvent["details"]
      : {}
  };
}

function jsonRecord(value: unknown): Record<string, unknown> {
  const json = JSON.parse(JSON.stringify(value ?? {})) as JsonValue;
  const sanitized = sanitizeJsonForDisplay(json);
  return sanitized && typeof sanitized === "object" && !Array.isArray(sanitized) ? sanitized as Record<string, unknown> : {};
}
