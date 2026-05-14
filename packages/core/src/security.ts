import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { ArmorerTask } from "@armorer/shared";

import { resolveArmorerConfigDir } from "./storage.js";

export interface TaskSecurityConfig {
  signingKey?: string;
  requireAll?: boolean;
  requireRemote?: boolean;
  remoteSources?: string[];
}

export interface TaskSecurityDecision {
  ok: boolean;
  reason: string;
}

export function computeCanonicalTaskSignature(task: ArmorerTask, signingKey: string): string {
  const payload = {
    id: task.id,
    metadata: task.metadata ?? {},
    prompt: task.prompt,
    source: task.source,
    timestamp: task.timestamp
  };
  return createHmac("sha256", signingKey).update(stableStringify(payload)).digest("hex");
}

export function verifyTaskSignature(task: ArmorerTask, config: TaskSecurityConfig): TaskSecurityDecision {
  const source = String(task.source || "").trim().toLowerCase();
  const remoteSources = new Set(config.remoteSources ?? ["telegram", "signal"]);
  const requireAll = Boolean(config.requireAll);
  const requireRemote = config.requireRemote ?? true;
  const signingKey = String(config.signingKey || "").trim();
  if (!signingKey) {
    if (requireAll) return { ok: false, reason: "signing_required_but_not_configured" };
    if (requireRemote && remoteSources.has(source)) return { ok: false, reason: "remote_signing_required_but_not_configured" };
    return { ok: true, reason: "disabled" };
  }
  const supplied = String(task.signature || "").trim();
  if (!supplied) return { ok: false, reason: "missing_signature" };
  const expected = computeCanonicalTaskSignature(task, signingKey);
  const suppliedBuffer = Buffer.from(supplied, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  if (suppliedBuffer.length !== expectedBuffer.length || !timingSafeEqual(suppliedBuffer, expectedBuffer)) {
    return { ok: false, reason: "invalid_signature" };
  }
  return { ok: true, reason: "ok" };
}

export function loadTaskSecurityConfig(configDir?: string): TaskSecurityConfig {
  const root = resolveArmorerConfigDir(configDir);
  const env = loadDotEnv(join(root, ".env"));
  const vault = loadVault(join(root, "vault.json"));
  const get = (key: string): string => process.env[key] || vault.secrets[key] || env[key] || "";
  return {
    signingKey: get("ARMORER_TASK_SIGNING_KEY"),
    requireAll: truthy(get("ARMORER_REQUIRE_TASK_SIGNATURES") || "false"),
    requireRemote: truthy(get("ARMORER_REQUIRE_REMOTE_TASK_SIGNATURES") || "true")
  };
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  return `{${Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`)
    .join(",")}}`;
}

function truthy(value: string): boolean {
  return ["1", "true", "on", "yes"].includes(String(value || "").trim().toLowerCase());
}

function loadDotEnv(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const [key, ...rest] = trimmed.split("=");
    out[key.trim()] = rest.join("=").trim();
  }
  return out;
}

function loadVault(path: string): { secrets: Record<string, string> } {
  if (!existsSync(path)) return { secrets: {} };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    const secrets = raw && typeof raw === "object" ? raw.secrets : {};
    return {
      secrets: secrets && typeof secrets === "object" ? secrets : {}
    };
  } catch {
    return { secrets: {} };
  }
}
