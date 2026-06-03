import {
  appendAgentRunEvent,
  readAgentRun,
  updateAgentRun
} from "@armorer/core";
import type { JsonObject } from "@armorer/shared";

export interface ActiveCallHandle {
  readonly signal: AbortSignal;
  abort(reason?: unknown): void;
}

interface ActiveRunEntry {
  runId: string;
  handle: ActiveCallHandle;
  startedAt: number;
  steering: string[];
}

const activeRuns = new Map<string, ActiveRunEntry>();
const runSteering = new Map<string, string[]>();

export function registerActiveArmorerRun(runId: string, handle: ActiveCallHandle): void {
  const existing = activeRuns.get(runId);
  const steering = runSteering.get(runId) || existing?.steering || [];
  runSteering.set(runId, steering);
  activeRuns.set(runId, { runId, handle, startedAt: existing?.startedAt || Date.now(), steering });
  handle.signal.addEventListener("abort", () => {
    const current = activeRuns.get(runId);
    if (current?.handle === handle) activeRuns.delete(runId);
  }, { once: true });
}

export function clearActiveArmorerRun(runId: string, handle?: ActiveCallHandle): void {
  const current = activeRuns.get(runId);
  if (!current) return;
  if (handle && current.handle !== handle) return;
  activeRuns.delete(runId);
}

export function activeArmorerRunStatus(runId: string): JsonObject {
  const entry = activeRuns.get(runId);
  const steering = runSteering.get(runId) || [];
  return {
    active: Boolean(entry),
    run_id: runId,
    started_at: entry ? entry.startedAt / 1000 : null,
    steering_count: steering.length
  };
}

export function latestArmorerRunSteering(runId?: string): string[] {
  if (!runId) return [];
  return runSteering.get(runId)?.slice(-5) || [];
}

export function interruptActiveArmorerRun(input: { configDir: string; runId: string; reason?: string }): JsonObject {
  const run = readAgentRun(input.runId, { configDir: input.configDir });
  if (!run) return { ok: false, message: "Agent run not found.", run_id: input.runId };
  const entry = activeRuns.get(input.runId);
  const reason = String(input.reason || "User interrupted the active run.").trim();
  appendAgentRunEvent({
    configDir: input.configDir,
    runId: input.runId,
    category: "status_change",
    message: reason,
    payload: { interrupted: true, reason }
  });
  if (entry) {
    entry.handle.abort(reason);
    activeRuns.delete(input.runId);
  }
  runSteering.delete(input.runId);
  updateAgentRun({
    configDir: input.configDir,
    runId: input.runId,
    status: "cancelled",
    message: reason,
    finalMessage: reason,
    completed: true
  });
  return { ok: true, run_id: input.runId, interrupted: Boolean(entry), message: reason };
}

export function steerActiveArmorerRun(input: { configDir: string; runId: string; guidance: string }): JsonObject {
  const run = readAgentRun(input.runId, { configDir: input.configDir });
  if (!run) return { ok: false, message: "Agent run not found.", run_id: input.runId };
  const guidance = String(input.guidance || "").trim();
  if (!guidance) return { ok: false, message: "Missing steering guidance.", run_id: input.runId };
  const entry = activeRuns.get(input.runId);
  const steering = runSteering.get(input.runId) || entry?.steering || [];
  steering.push(guidance);
  runSteering.set(input.runId, steering);
  if (entry) entry.steering = steering;
  appendAgentRunEvent({
    configDir: input.configDir,
    runId: input.runId,
    category: "event",
    message: "User steering guidance added.",
    payload: { guidance }
  });
  return {
    ok: true,
    run_id: input.runId,
    active: Boolean(entry),
    message: entry
      ? "Steering guidance was recorded and will be included in the next Armorer agent phase."
      : "Steering guidance was recorded on the run history."
  };
}
