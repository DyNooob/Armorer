import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import type { JsonValue } from "@armorer/shared";

import { listAgentRunEvents, readAgentRun } from "./agent-runs.js";
import { nanoclawSetupSummary, resolveInstalledApp } from "./app-setup.js";
import { observabilitySummary } from "./observability.js";
import { readRegistry } from "./registry.js";
import { sanitizeJobForDisplay, sanitizeJsonForDisplay, sanitizeTextForDisplay } from "./redaction.js";
import { ArmorerCoreStorage, writeJsonAtomic } from "./storage.js";

type JsonRecord = Record<string, unknown>;

export interface DebugBundleOptions {
  configDir?: string;
  agent?: string;
  runId?: string;
  since?: string;
  includeTraining?: boolean;
  outPath?: string;
}

export async function createDebugBundle(options: DebugBundleOptions = {}): Promise<JsonRecord> {
  const storage = new ArmorerCoreStorage({ configDir: options.configDir });
  await storage.ensureDirs();
  const configDir = storage.paths.configDir;
  const agent = String(options.agent || "").trim();
  const sinceSeconds = parseSinceSeconds(options.since);
  const sinceCutoff = sinceSeconds > 0 ? Date.now() / 1000 - sinceSeconds : 0;
  const registry = await readRegistry(configDir).catch(() => ({} as Record<string, JsonRecord>));
  const entry = agent ? registry[agent] : undefined;
  const installPath = entry?.install_path ? resolve(String(entry.install_path)) : "";
  const jobs = (await storage.listJobs())
    .filter((job) => !sinceCutoff || Number(job.updated_at || job.started_at || 0) >= sinceCutoff)
    .filter((job) => !installPath || resolve(String(job.cwd || "")) === installPath || String(job.command || "").includes(installPath))
    .map((job) => {
      const redacted = sanitizeJobForDisplay(job);
      return {
        ...redacted,
        command: commandEvidence(String(redacted.command || "")),
        recent_output: (redacted.recent_output || []).slice(-80),
        result: compactBundleValue(sanitizeJsonForDisplay(redacted.result as JsonValue))
      };
    });

  const run = options.runId ? readAgentRun(options.runId, { configDir }) : null;
  const runEvents = options.runId
    ? listAgentRunEvents({ configDir, runId: options.runId, limit: 1000 })
        .filter((event) => !sinceCutoff || Number(event.created_at || 0) >= sinceCutoff)
    : [];
  const setupSummary = agent
    ? await safeSetupSummary(agent, configDir)
    : null;
  const observability = await observabilitySummary({ configDir, agent: agent || undefined, limit: 100 }).catch((error) => ({
    ok: false,
    message: error instanceof Error ? error.message : String(error),
    traces: [],
    spans: [],
    events: [],
    metrics: {},
    adapters: []
  }));
  const runtime = await runtimeEvidence(agent, installPath, configDir);
  const training = await trainingEvidence(configDir, sinceCutoff, Boolean(options.includeTraining));

  const bundle = compactBundleValue(sanitizeJsonForDisplay({
    ok: true,
    created_at: new Date().toISOString(),
    bundle_version: 1,
    filters: {
      agent: agent || undefined,
      run_id: options.runId || undefined,
      since: options.since || undefined,
      include_training: Boolean(options.includeTraining)
    },
    paths: {
      config_dir: configDir,
      install_path: installPath || undefined
    },
    registry_entry: entry || null,
    setup_summary: setupSummary,
    jobs,
    agent_run: run,
    agent_run_events: runEvents,
    observability,
    runtime,
    training
  } as unknown as JsonValue)) as JsonRecord;

  const outPath = options.outPath
    ? resolve(options.outPath)
    : join(configDir, "debug-bundles", `armorer-debug-${agent || "all"}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await mkdir(dirname(outPath), { recursive: true }).catch(() => undefined);
  await writeJsonAtomic(outPath, bundle);
  return { ok: true, path: outPath, bundle };
}

async function safeSetupSummary(agent: string, configDir: string): Promise<unknown> {
  const resolved = await resolveInstalledApp(agent, "", configDir).catch(() => null);
  if (resolved?.ok && String(resolved.entry.agent_id || resolved.entry.name || "").toLowerCase() === "nanoclaw") {
    return nanoclawSetupSummary(agent, { configDir }).catch((error) => ({ ok: false, message: error instanceof Error ? error.message : String(error) }));
  }
  return resolved || { ok: false, message: `No setup summary is available for ${agent}.` };
}

async function runtimeEvidence(agent: string, installPath: string, configDir: string): Promise<JsonRecord> {
  const hostStatePath = agent ? join(configDir, "host_processes", `${agent}.json`) : "";
  const runLogPath = installPath ? join(installPath, ".armorer-run.log") : "";
  return {
    host_state_path: hostStatePath || undefined,
    host_state: hostStatePath ? await readJsonIfExists(hostStatePath) : null,
    runtime_log_path: runLogPath || undefined,
    runtime_log_tail: runLogPath ? await tailFile(runLogPath, 120) : []
  };
}

async function trainingEvidence(configDir: string, sinceCutoff: number, includeRaw: boolean): Promise<JsonRecord> {
  const root = join(configDir, "training_data", "raw");
  const files = await listFiles(root, ".json").catch(() => []);
  const traces = [];
  for (const path of files) {
    const text = await readFile(path, "utf8").catch(() => "");
    if (!text) continue;
    const parsed = parseJson(text);
    const timestamp = Number((parsed as JsonRecord)?.timestamp || 0);
    if (sinceCutoff && timestamp && timestamp < sinceCutoff) continue;
    traces.push({
      path,
      file: basename(path),
      sha256: createHash("sha256").update(text).digest("hex"),
      timestamp: timestamp || undefined,
      trace_id: String((parsed as JsonRecord)?.trace_id || ""),
      task_type: String((parsed as JsonRecord)?.task_type || ""),
      outcome: String((parsed as JsonRecord)?.outcome || ""),
      failure_labels: Array.isArray((parsed as JsonRecord)?.failure_labels) ? (parsed as JsonRecord).failure_labels : [],
      raw: includeRaw ? parsed : undefined
    });
  }
  return {
    included_raw: includeRaw,
    traces: traces.sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0)).slice(0, 100)
  };
}

async function listFiles(root: string, suffix: string): Promise<string[]> {
  if (!existsSync(root)) return [];
  const entries = await readdir(root, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...await listFiles(path, suffix));
    if (entry.isFile() && entry.name.endsWith(suffix)) files.push(path);
  }
  return files;
}

async function readJsonIfExists(path: string): Promise<unknown | null> {
  if (!existsSync(path)) return null;
  return parseJson(await readFile(path, "utf8"));
}

async function tailFile(path: string, lines: number): Promise<string[]> {
  if (!existsSync(path)) return [];
  const text = await readFile(path, "utf8").catch(() => "");
  return text.split(/\r?\n/).filter(Boolean).slice(-lines).map(sanitizeTextForDisplay);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseSinceSeconds(value: string | undefined): number {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return 24 * 60 * 60;
  const match = raw.match(/^(\d+(?:\.\d+)?)([smhd])?$/);
  if (!match) return 24 * 60 * 60;
  const amount = Number(match[1]);
  const unit = match[2] || "s";
  const multiplier = unit === "m" ? 60 : unit === "h" ? 3600 : unit === "d" ? 86400 : 1;
  return Number.isFinite(amount) ? amount * multiplier : 24 * 60 * 60;
}

function truncateMiddle(value: string, max: number): string {
  if (value.length <= max) return value;
  const half = Math.floor((max - 40) / 2);
  return `${value.slice(0, half)}\n...[TRUNCATED ${value.length - max} CHARS]...\n${value.slice(-half)}`;
}

function commandEvidence(value: string): string {
  const text = sanitizeTextForDisplay(value || "");
  if (!text) return "";
  if (text.length <= 500 && !looksLikeShellBody(text)) return text;
  return `[REDACTED_LONG_COMMAND sha256=${createHash("sha256").update(text).digest("hex")} length=${text.length}]`;
}

function compactBundleValue(value: JsonValue | undefined, key = ""): JsonValue | undefined {
  if (typeof value === "string") {
    const text = sanitizeTextForDisplay(value);
    if (isCommandLikeKey(key) || looksLikeShellBody(text)) return commandEvidence(text);
    if (/tail|log|output/i.test(key)) return truncateMiddle(text, 4000);
    return truncateMiddle(text, 2000);
  }
  if (Array.isArray(value)) return value.map((item) => compactBundleValue(item, key) ?? null);
  if (value && typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      out[childKey] = compactBundleValue(childValue, childKey) ?? null;
    }
    return out;
  }
  return value;
}

function isCommandLikeKey(key: string): boolean {
  return /^(command|script|shell|cmd|argv|preview)$/i.test(key);
}

function looksLikeShellBody(value: string): boolean {
  if (value.length < 500) return false;
  return /\b(bash|node|python|pnpm|npm|uv)\s+-c\b/.test(value)
    || /<<['"]?[A-Z][A-Z0-9_]*['"]?/.test(value)
    || /\n(?:export|trap|function|import|const|let|if|for)\b/.test(value);
}
