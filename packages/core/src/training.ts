import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { JsonValue, TrainingTracePointer } from "@armorer/shared";

import { sanitizeJsonForDisplay, sanitizeTextForDisplay } from "./redaction.js";
import { resolveArmorerConfigDir } from "./storage.js";

export interface TrainingTraceInput {
  trace_id?: string;
  session_id: string;
  messages: Array<Record<string, unknown>>;
  provider: string;
  model: string;
  system_prompt: string;
  task_type: string;
  tool_names_exposed: string[];
  attempts: Array<Record<string, unknown>>;
  final_response: string;
  outcome: string;
  failure_labels: string[];
  configDir?: string;
  now?: () => number;
}

export async function recordTrainingTrace(input: TrainingTraceInput): Promise<TrainingTracePointer> {
  const now = input.now?.() ?? Date.now() / 1000;
  const traceId = input.trace_id || randomUUID();
  const root = join(resolveArmorerConfigDir(input.configDir), "training_data");
  const date = new Date(now * 1000).toISOString().slice(0, 10);
  const rawDir = join(root, "raw", date);
  const exportsDir = join(root, "exports");
  await Promise.all([mkdir(rawDir, { recursive: true }), mkdir(exportsDir, { recursive: true })]);

  const trace = {
    trace_id: traceId,
    session_id: sanitizeTextForDisplay(input.session_id),
    timestamp: now,
    messages: sanitizeJsonForDisplay(input.messages as JsonValue) as JsonValue,
    provider: sanitizeTextForDisplay(input.provider),
    model: sanitizeTextForDisplay(input.model),
    task_type: sanitizeTextForDisplay(input.task_type),
    tool_names_exposed: sanitizeJsonForDisplay(input.tool_names_exposed) as JsonValue,
    system_prompt_digest: systemPromptDigest(input.system_prompt),
    attempts: sanitizeJsonForDisplay(input.attempts as JsonValue) as JsonValue,
    final_response: sanitizeTextForDisplay(input.final_response),
    outcome: sanitizeTextForDisplay(input.outcome),
    failure_labels: Array.from(new Set(input.failure_labels.map(sanitizeTextForDisplay)))
  };

  const rawPath = join(rawDir, `${traceId}.json`);
  const trajectoryPath = join(exportsDir, "trajectories.jsonl");
  const sftPath = join(exportsDir, "sft.jsonl");
  await writeFile(rawPath, `${JSON.stringify(trace, null, 2)}\n`, "utf8");
  await appendJsonl(trajectoryPath, traceToTrajectory(trace));
  const sft = traceToSft(trace);
  if (sft) await appendJsonl(sftPath, sft);
  return {
    raw_path: rawPath,
    trajectory_export: trajectoryPath,
    sft_export: sftPath
  };
}

function traceToSft(trace: Record<string, unknown>): Record<string, unknown> | null {
  const final = String(trace.final_response || "").trim();
  const messages = Array.isArray(trace.messages) ? trace.messages : [];
  if (!final || messages.length === 0 || trace.outcome !== "success") return null;
  return {
    trace_id: trace.trace_id,
    messages,
    metadata: {
      provider: trace.provider,
      model: trace.model,
      task_type: trace.task_type,
      attempt_count: Array.isArray(trace.attempts) ? trace.attempts.length : 0,
      system_prompt_digest: trace.system_prompt_digest
    }
  };
}

function traceToTrajectory(trace: Record<string, unknown>): Record<string, unknown> {
  return {
    trace_id: trace.trace_id,
    timestamp: trace.timestamp,
    prompt: trace.messages,
    final_response: trace.final_response,
    provider: trace.provider,
    model: trace.model,
    task_type: trace.task_type,
    outcome: trace.outcome,
    failure_labels: trace.failure_labels,
    attempts: trace.attempts,
    tool_names_exposed: trace.tool_names_exposed,
    system_prompt_digest: trace.system_prompt_digest
  };
}

function systemPromptDigest(text: string): string {
  return createHash("sha256").update(text || "").digest("hex").slice(0, 16);
}

async function appendJsonl(path: string, record: Record<string, unknown>): Promise<void> {
  await appendFile(path, `${JSON.stringify(record)}\n`, "utf8");
}
