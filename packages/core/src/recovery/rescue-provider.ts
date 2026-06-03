import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";
import type { JsonValue } from "@armorer/shared";

import { sanitizeJsonForDisplay, sanitizeTextForDisplay } from "../redaction.js";
import { resolveArmorerConfigDir } from "../storage.js";
import { vaultReadRescueCredential } from "../vault.js";
import type { FailureSignal, RescueProposal } from "./types.js";

const RescueConfigSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  credential_ref: z.string().min(1),
  max_tokens: z.number().int().positive().max(4000).default(800),
  timeout_ms: z.number().int().positive().max(120000).default(20000),
  allow_subagent_provider_fallback: z.boolean().default(false)
});

const RescueProposalSchema = z.object({
  classification: z.string().min(1),
  confidence: z.number().min(0).max(1),
  strategy_id: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).default({}),
  rationale_redacted: z.string().max(400)
});

export type RescueConfig = z.infer<typeof RescueConfigSchema>;

export async function loadRescueConfig(configDir?: string): Promise<RescueConfig | null> {
  const path = join(resolveArmorerConfigDir(configDir), "rescue_provider.json");
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(await readFile(path, "utf8"));
  return RescueConfigSchema.parse(parsed);
}

export async function requestRescueProposal(input: {
  configDir?: string;
  signal: FailureSignal;
  strategyIds: string[];
  blockedStrategyIds?: string[];
}): Promise<RescueProposal | null> {
  const config = await loadRescueConfig(input.configDir);
  if (!config) return null;
  if (config.allow_subagent_provider_fallback) {
    throw new Error("Rescue provider fallback through subagent credentials is not allowed in this recovery path.");
  }
  if (config.provider !== "anthropic-direct") {
    throw new Error(`Unsupported rescue provider '${config.provider}'.`);
  }
  const credential = await vaultReadRescueCredential(config.credential_ref, { configDir: input.configDir });
  if (!credential) throw new Error("Rescue provider credential is not configured.");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeout_ms);
  try {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
        "x-api-key": credential
      },
      body: JSON.stringify({
        model: config.model,
        max_tokens: config.max_tokens,
        temperature: 0,
        system: [
          "You are Armorer's isolated rescue classifier.",
          "Return only a JSON object matching the requested schema.",
          "You may choose only from the registered strategy IDs.",
          "Do not include secrets, shell commands, or unredacted paths beyond what is already present."
        ].join(" "),
        messages: [
          {
            role: "user",
            content: rescuePrompt(input.signal, input.strategyIds, input.blockedStrategyIds || [])
          }
        ]
      }),
      signal: controller.signal
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`Rescue provider failed with HTTP ${response.status}: ${sanitizeTextForDisplay(text).slice(0, 300)}`);
    const proposal = RescueProposalSchema.parse(JSON.parse(extractText(text)));
    return {
      ...proposal,
      arguments: jsonRecord(proposal.arguments || {}),
      rationale_redacted: sanitizeTextForDisplay(proposal.rationale_redacted).slice(0, 400),
      proposal_id: proposalId(input.signal, proposal.strategy_id),
      provider: config.provider,
      model: config.model
    };
  } finally {
    clearTimeout(timer);
  }
}

function rescuePrompt(signal: FailureSignal, strategyIds: string[], blockedStrategyIds: string[]): string {
  return JSON.stringify({
    schema: {
      classification: "string",
      confidence: "number 0..1",
      strategy_id: "one registered strategy id",
      arguments: "object",
      rationale_redacted: "string <= 400 chars"
    },
    registered_strategy_ids: strategyIds,
    blocked_strategy_ids: blockedStrategyIds,
    signal: redactedSignal(signal)
  });
}

function redactedSignal(signal: FailureSignal): Record<string, unknown> {
  return jsonRecord({
    subagent: signal.subagent,
    alias: signal.alias,
    source: signal.source,
    message: signal.message,
    stderr: signal.stderr,
    stdout: signal.stdout,
    recent_output: signal.recentOutput,
    exit_code: signal.exitCode,
    errno: signal.errno,
    syscall: signal.syscall,
    job_id: signal.jobId,
    job_type: signal.jobType,
    metadata: signal.metadata
  });
}

function extractText(raw: string): string {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const content = Array.isArray(parsed.content) ? parsed.content : [];
  const text = content
    .map((part) => part && typeof part === "object" && "text" in part ? String((part as Record<string, unknown>).text || "") : "")
    .join("\n")
    .trim();
  if (!text) throw new Error("Rescue provider returned no text.");
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return (fenced ? fenced[1] : text).trim();
}

function proposalId(signal: FailureSignal, strategyId: string): string {
  return createHash("sha256")
    .update(`${signal.runId}:${signal.subagent}:${strategyId}:${randomUUID()}`)
    .digest("hex")
    .slice(0, 24);
}

function jsonRecord(value: unknown): Record<string, unknown> {
  const json = JSON.parse(JSON.stringify(value ?? {})) as JsonValue;
  const sanitized = sanitizeJsonForDisplay(json);
  return sanitized && typeof sanitized === "object" && !Array.isArray(sanitized) ? sanitized as Record<string, unknown> : {};
}
