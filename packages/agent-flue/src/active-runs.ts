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

interface RunApproval {
  approvalId: string;
  toolName: string;
  approvalBinding: string;
  scope: "once" | "run";
  approvedAt: number;
}

const activeRuns = new Map<string, ActiveRunEntry>();
const runSteering = new Map<string, string[]>();
const runApprovals = new Map<string, RunApproval[]>();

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
  runApprovals.delete(input.runId);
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

export function approveActiveArmorerRunAction(input: {
  configDir: string;
  runId: string;
  approvalId?: string;
  approvalBinding?: string;
  toolName?: string;
  scope?: string;
  decision?: string;
}): JsonObject {
  const run = readAgentRun(input.runId, { configDir: input.configDir });
  if (!run) return { ok: false, message: "Agent run not found.", run_id: input.runId };
  const decision = String(input.decision || "approve").trim().toLowerCase();
  const approvalId = String(input.approvalId || "").trim();
  const toolName = String(input.toolName || "").trim();
  if (decision === "deny") {
    appendAgentRunEvent({
      configDir: input.configDir,
      runId: input.runId,
      category: "permission",
      message: "User denied the requested action.",
      payload: { decision, approval_id: approvalId, tool_name: toolName }
    });
    updateAgentRun({
      configDir: input.configDir,
      runId: input.runId,
      status: "needs_attention",
      message: "User denied the requested action."
    });
    return { ok: true, run_id: input.runId, decision: "deny", message: "Denied. Armorer will not run that action." };
  }
  if (!approvalId && !toolName) return { ok: false, message: "Missing approval id or tool name.", run_id: input.runId };
  const scope = String(input.scope || "once").trim().toLowerCase() === "run" ? "run" : "once";
  const approvalBinding = String(input.approvalBinding || "").trim() || approvalId;
  const approvals = runApprovals.get(input.runId) || [];
  approvals.push({ approvalId, toolName, approvalBinding, scope, approvedAt: Date.now() });
  runApprovals.set(input.runId, approvals.slice(-20));
  appendAgentRunEvent({
    configDir: input.configDir,
    runId: input.runId,
    category: "permission",
    message: scope === "run" ? "User approved this action for the run." : "User approved this action once.",
    payload: { decision: "approve", approval_id: approvalId, approval_binding: approvalBinding, tool_name: toolName, scope }
  });
  const guidance = [
    "Policy approval received from the user.",
    approvalId ? `approval_id: ${approvalId}` : "",
    approvalBinding ? `approval_binding: ${approvalBinding}` : "",
    toolName ? `tool_name: ${toolName}` : "",
    `scope: ${scope}`,
    "Retry the approved action if it is still needed, then verify the outcome before reporting success."
  ].filter(Boolean).join("\n");
  const steering = runSteering.get(input.runId) || [];
  steering.push(guidance);
  runSteering.set(input.runId, steering);
  const entry = activeRuns.get(input.runId);
  if (entry) entry.steering = steering;
  updateAgentRun({
    configDir: input.configDir,
    runId: input.runId,
    ...(entry ? { status: "running" as const } : {}),
    message: entry ? "User approved the requested action." : "User approved the requested action. Continuing in a follow-up run."
  });
  return {
    ok: true,
    run_id: input.runId,
    active: Boolean(entry),
    decision: "approve",
    message: entry
      ? "Approved. Armorer will retry the action if it is still needed."
      : "Approved. The approval is recorded on the run."
  };
}

export function consumeAgentRunApproval(input: { runId?: string; approvalId?: string; approvalBinding?: string; toolName?: string }): boolean {
  const runId = String(input.runId || "").trim();
  if (!runId) return false;
  const approvals = runApprovals.get(runId) || [];
  if (!approvals.length) return false;
  const approvalId = String(input.approvalId || "").trim();
  const approvalBinding = String(input.approvalBinding || "").trim();
  const toolName = String(input.toolName || "").trim();
  const index = approvals.findIndex((approval) => {
    if (approvalId && approval.approvalId === approvalId) return true;
    if (approvalBinding && approval.approvalBinding === approvalBinding) return true;
    return Boolean(toolName && approval.toolName === toolName && !approval.approvalId && !approval.approvalBinding);
  });
  if (index === -1) return false;
  const approval = approvals[index];
  if (approval.scope === "once") {
    approvals.splice(index, 1);
    runApprovals.set(runId, approvals);
  }
  return true;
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
