import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { sanitizeJsonForDisplay, sanitizeTextForDisplay } from "./redaction.js";
import { resolveArmorerConfigDir, writeJsonAtomic } from "./storage.js";

const execFileAsync = promisify(execFile);

export const ARMORER_GUARD_REQUIRED_VERSION = "0.2.4";
export const ARMORER_GUARD_LEARNING_VERSION = "local-learning-v1";

export interface GuardInspection {
  sanitized_text: string;
  suspicious: boolean;
  reasons: string[];
  confidence: number;
  backend: "external_binary";
  scan_id?: string;
  model_version?: string;
  learning_version?: string;
  scores?: Record<string, number>;
}

export interface GuardInspectOptions {
  binaryPath?: string;
  timeoutMs?: number;
  context?: Record<string, unknown>;
  configDir?: string;
}

export interface ArmorerGuardSettings {
  binary_path?: string;
  version?: string;
  install_source?: "cargo" | "path" | "env" | string;
  last_checked_at?: string;
  last_error?: string;
  guard_enabled?: boolean;
  input_block_enabled?: boolean;
  input_block_confidence_threshold?: number;
  alerting_enabled?: boolean;
  alert_confidence_threshold?: number;
  proactive_security_enabled?: boolean;
  block_on_flags?: string[];
  disabled_alert_flags?: string[];
  input_scanners?: Record<string, unknown>;
  output_scanners?: Record<string, unknown>;
  mcp_proxy_enabled?: boolean;
  [key: string]: unknown;
}

export interface ArmorerGuardStatus {
  ok: boolean;
  available: boolean;
  enabled: boolean;
  status: "installed" | "missing" | "disabled" | "error";
  binary_path: string;
  version: string;
  required_version: string;
  install_source: string;
  last_checked_at: string;
  last_error: string;
  message: string;
  config_dir: string;
  guard_home: string;
}

export interface ArmorerGuardEvent {
  id?: string;
  ts: number;
  source: string;
  app?: string;
  direction: "input" | "output" | "mcp_tool_call" | string;
  trace_stage: "ingress" | "egress" | "action" | string;
  action: "allowed" | "warned" | "redacted" | "blocked" | "require_review" | string;
  reasons: string[];
  confidence: number;
  scan_id?: string;
  model_version?: string;
  learning_version?: string;
  sanitized_text?: string;
  metadata?: Record<string, unknown>;
  policy?: Record<string, unknown>;
}

export interface ArmorerGuardEnsureOptions {
  configDir?: string;
  installIfMissing?: boolean;
  commandRunner?: (command: string, args: string[], options?: { timeout?: number; env?: NodeJS.ProcessEnv }) => Promise<{ stdout: string; stderr: string }>;
}

export class ArmorerGuardUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArmorerGuardUnavailable";
  }
}

export async function inspectWithExternalArmorerGuard(
  text: string,
  options: GuardInspectOptions = {}
): Promise<GuardInspection> {
  const binary = options.binaryPath || process.env.ARMORER_GUARD_BIN || "armorer-guard";
  const mode = options.context ? "inspect-json" : "inspect";
  const input = options.context ? JSON.stringify({ text, context: options.context }) : text;
  const result = await runGuard(binary, [mode], input, options.timeoutMs ?? 2000, {
    ARMORER_GUARD_HOME: armorerGuardHome(options.configDir)
  });
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(result);
  } catch {
    throw new ArmorerGuardUnavailable("Armorer-Guard returned invalid JSON");
  }
  const rawReasons = Array.isArray(parsed.reasons) ? parsed.reasons : [];
  return {
    sanitized_text: String(parsed.sanitized_text ?? ""),
    suspicious: Boolean(parsed.suspicious),
    reasons: rawReasons.map((reason) => String(reason)).filter(Boolean).sort(),
    confidence: Number(parsed.confidence ?? 0),
    scan_id: stringValue(parsed.scan_id) || `sha256:${createHash("sha256").update(text).digest("hex")}`,
    model_version: stringValue(parsed.model_version),
    learning_version: stringValue(parsed.learning_version),
    scores: numericRecord(parsed.scores),
    backend: "external_binary"
  };
}

export async function loadArmorerGuardSettings(configDir?: string): Promise<ArmorerGuardSettings> {
  const path = guardSettingsPath(configDir);
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"));
    return recordValue(parsed) as ArmorerGuardSettings || {};
  } catch {
    return {};
  }
}

export async function saveArmorerGuardSettings(settings: ArmorerGuardSettings, configDir?: string): Promise<void> {
  await writeJsonAtomic(guardSettingsPath(configDir), settings);
}

export async function armorerGuardStatus(options: ArmorerGuardEnsureOptions = {}): Promise<ArmorerGuardStatus> {
  return resolveArmorerGuard({ ...options, installIfMissing: false });
}

export async function ensureArmorerGuard(options: ArmorerGuardEnsureOptions = {}): Promise<ArmorerGuardStatus> {
  return resolveArmorerGuard({ ...options, installIfMissing: options.installIfMissing ?? true });
}

export async function resolveArmorerGuard(options: ArmorerGuardEnsureOptions = {}): Promise<ArmorerGuardStatus> {
  const configDir = resolveArmorerConfigDir(options.configDir);
  const settings = await loadArmorerGuardSettings(configDir);
  const now = new Date().toISOString();
  const envPath = String(process.env.ARMORER_GUARD_BIN || "").trim();
  const settingsPath = String(settings.binary_path || "").trim();
  const candidates = [
    envPath ? { path: envPath, source: "env" } : null,
    settingsPath ? { path: settingsPath, source: String(settings.install_source || "settings") } : null,
    { path: "armorer-guard", source: "path" }
  ].filter(Boolean) as Array<{ path: string; source: string }>;

  let lastError = "";
  for (const candidate of candidates) {
    const version = await readGuardVersion(candidate.path, options).catch((error) => {
      lastError = error instanceof Error ? error.message : String(error);
      return "";
    });
    if (!version) continue;
    const outdated = compareSemver(version, ARMORER_GUARD_REQUIRED_VERSION) < 0 && candidate.source !== "env";
    if (outdated && options.installIfMissing) {
      lastError = `Armorer Guard ${version} is older than required ${ARMORER_GUARD_REQUIRED_VERSION}.`;
      continue;
    }
    const resolvedPath = candidate.path === "armorer-guard"
      ? await lookupPathBinary("armorer-guard", options).catch(() => candidate.path)
      : candidate.path;
    const nextSettings: ArmorerGuardSettings = {
      ...settings,
      binary_path: resolvedPath,
      version,
      install_source: candidate.source === "env" ? "env" : candidate.source,
      last_checked_at: now,
      last_error: outdated ? `Armorer Guard ${version} is older than required ${ARMORER_GUARD_REQUIRED_VERSION}.` : ""
    };
    await saveArmorerGuardSettings(nextSettings, configDir);
    return {
      ok: !outdated,
      available: true,
      enabled: guardEnabled(nextSettings),
      status: outdated ? "error" : guardEnabled(nextSettings) ? "installed" : "disabled",
      binary_path: resolvedPath,
      version,
      required_version: ARMORER_GUARD_REQUIRED_VERSION,
      install_source: String(nextSettings.install_source || ""),
      last_checked_at: now,
      last_error: String(nextSettings.last_error || ""),
      message: outdated
        ? `Armorer Guard ${version} is older than required ${ARMORER_GUARD_REQUIRED_VERSION}. Run \`pnpm armorer -- guard ensure\`.`
        : guardEnabled(nextSettings) ? "Armorer Guard is installed and enabled." : "Armorer Guard is installed but disabled by policy.",
      config_dir: configDir,
      guard_home: armorerGuardHome(configDir)
    };
  }

  if (options.installIfMissing) {
    const cargo = await lookupPathBinary("cargo", options).catch(() => "");
    if (!cargo) {
      return await persistMissingStatus(settings, configDir, now, lastError || "Cargo is missing. Install Rust/Cargo or set ARMORER_GUARD_BIN.");
    }
    const runner = options.commandRunner ?? defaultCommandRunner;
    try {
      await runner(cargo, ["install", "armorer-guard", "--locked", "--force", "--version", ARMORER_GUARD_REQUIRED_VERSION], { timeout: 120000, env: process.env });
      const cargoInstalledPath = join(homedir(), ".cargo", "bin", process.platform === "win32" ? "armorer-guard.exe" : "armorer-guard");
      const cargoInstalledVersion = await readGuardVersion(cargoInstalledPath, options).catch(() => "");
      if (cargoInstalledVersion && compareSemver(cargoInstalledVersion, ARMORER_GUARD_REQUIRED_VERSION) >= 0) {
        const nextSettings: ArmorerGuardSettings = {
          ...settings,
          binary_path: cargoInstalledPath,
          version: cargoInstalledVersion,
          install_source: "cargo",
          last_checked_at: new Date().toISOString(),
          last_error: ""
        };
        await saveArmorerGuardSettings(nextSettings, configDir);
        return {
          ok: true,
          available: true,
          enabled: guardEnabled(nextSettings),
          status: guardEnabled(nextSettings) ? "installed" : "disabled",
          binary_path: cargoInstalledPath,
          version: cargoInstalledVersion,
          required_version: ARMORER_GUARD_REQUIRED_VERSION,
          install_source: "cargo",
          last_checked_at: String(nextSettings.last_checked_at || ""),
          last_error: "",
          message: "Armorer Guard is installed from crates.io and ready.",
          config_dir: configDir,
          guard_home: armorerGuardHome(configDir)
        };
      }
      const installed = await resolveArmorerGuard({ ...options, installIfMissing: false });
      if (installed.available && installed.ok !== false) {
        await saveArmorerGuardSettings({ ...(await loadArmorerGuardSettings(configDir)), install_source: "cargo", last_error: "" }, configDir);
        return { ...installed, install_source: "cargo", message: "Armorer Guard is installed from crates.io and ready." };
      }
      return await persistMissingStatus(settings, configDir, now, installed.last_error || "Cargo install finished, but armorer-guard was not found on PATH.");
    } catch (error) {
      return await persistMissingStatus(settings, configDir, now, error instanceof Error ? error.message : String(error));
    }
  }

  return await persistMissingStatus(settings, configDir, now, lastError || "Armorer Guard is not installed. Run `pnpm armorer -- guard ensure` or set ARMORER_GUARD_BIN.");
}

export async function armorerGuardRuntimeEnv(configDir?: string): Promise<Record<string, string>> {
  const status = await armorerGuardStatus({ configDir }).catch(() => null);
  if (!status?.available || !guardEnabled(await loadArmorerGuardSettings(configDir))) return {};
  const resolvedConfigDir = resolveArmorerConfigDir(configDir);
  return {
    ARMORER_GUARD_BIN: status.binary_path,
    ARMORER_GUARD_HOME: armorerGuardHome(resolvedConfigDir),
    ARMORER_CONFIG_DIR: resolvedConfigDir,
    ARMORER_GUARD_EVENTS_PATH: guardEventsPath(resolvedConfigDir),
    NANOCLAW_ARMORER_GUARD_BIN: status.binary_path
  };
}

export async function armorerGuardFeedbackRecord(input: string, options: GuardInspectOptions = {}): Promise<string> {
  const status = await ensureArmorerGuard({ configDir: options.configDir, installIfMissing: false });
  if (!status.available) throw new ArmorerGuardUnavailable(status.message);
  return runGuard(status.binary_path, ["feedback-record"], input, options.timeoutMs ?? 5000, {
    ARMORER_GUARD_HOME: armorerGuardHome(options.configDir)
  });
}

export async function armorerGuardFeedbackStats(options: GuardInspectOptions = {}): Promise<Record<string, unknown>> {
  const status = await ensureArmorerGuard({ configDir: options.configDir, installIfMissing: false });
  if (!status.available) throw new ArmorerGuardUnavailable(status.message);
  const out = await runGuard(status.binary_path, ["feedback-stats"], "", options.timeoutMs ?? 5000, {
    ARMORER_GUARD_HOME: armorerGuardHome(options.configDir)
  });
  return parseJsonObject(out);
}

export async function armorerGuardFeedbackExport(reviewedOnly = false, options: GuardInspectOptions = {}): Promise<string> {
  const status = await ensureArmorerGuard({ configDir: options.configDir, installIfMissing: false });
  if (!status.available) throw new ArmorerGuardUnavailable(status.message);
  return runGuard(status.binary_path, ["feedback-export", ...(reviewedOnly ? ["--reviewed-only"] : [])], "", options.timeoutMs ?? 10000, {
    ARMORER_GUARD_HOME: armorerGuardHome(options.configDir)
  });
}

export async function recordArmorerGuardEvent(event: ArmorerGuardEvent, configDir?: string): Promise<ArmorerGuardEvent> {
  const dir = resolveArmorerConfigDir(configDir);
  const now = Number(event.ts || Date.now() / 1000);
  const sanitizedText = sanitizeTextForDisplay(String(event.sanitized_text || "").slice(0, 2000));
  const row: ArmorerGuardEvent = {
    ...event,
    id: event.id || stableId(now, event.source, event.direction, event.action, event.scan_id || ""),
    ts: now,
    reasons: [...new Set((event.reasons || []).map(String).filter(Boolean))].sort(),
    confidence: Number(event.confidence || 0),
    sanitized_text: sanitizedText,
    metadata: sanitizeJsonForDisplay(event.metadata as never) as Record<string, unknown> | undefined,
    policy: sanitizeJsonForDisplay(event.policy as never) as Record<string, unknown> | undefined
  };
  await mkdir(dirname(guardEventsPath(dir)), { recursive: true });
  await appendFile(guardEventsPath(dir), `${JSON.stringify(row)}\n`, "utf8");
  return row;
}

export async function listArmorerGuardEvents(options: { configDir?: string; limit?: number; action?: string; source?: string } = {}): Promise<ArmorerGuardEvent[]> {
  const path = guardEventsPath(options.configDir);
  if (!existsSync(path)) return [];
  const limit = Math.max(1, Number(options.limit || 100));
  const action = String(options.action || "").trim().toLowerCase();
  const source = String(options.source || "").trim().toLowerCase();
  const rows = (await readFile(path, "utf8"))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return recordValue(JSON.parse(line)) as ArmorerGuardEvent | null;
      } catch {
        return null;
      }
    })
    .filter(Boolean) as ArmorerGuardEvent[];
  return rows
    .filter((row) => !action || String(row.action || "").toLowerCase() === action)
    .filter((row) => !source || String(row.source || row.app || "").toLowerCase().includes(source))
    .sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0))
    .slice(0, limit);
}

export async function armorerGuardAlertsPayload(options: { configDir?: string; limit?: number } = {}): Promise<Record<string, unknown>> {
  const [settings, status, rows] = await Promise.all([
    loadArmorerGuardSettings(options.configDir),
    armorerGuardStatus({ configDir: options.configDir }).catch((error) => ({
      ok: false,
      available: false,
      enabled: false,
      status: "error",
      binary_path: "",
      version: "",
      required_version: ARMORER_GUARD_REQUIRED_VERSION,
      install_source: "",
      last_checked_at: "",
      last_error: error instanceof Error ? error.message : String(error),
      message: "Armorer Guard status check failed.",
      config_dir: resolveArmorerConfigDir(options.configDir),
      guard_home: armorerGuardHome(options.configDir)
    } as ArmorerGuardStatus)),
    listArmorerGuardEvents({ configDir: options.configDir, limit: options.limit || 100 })
  ]);
  const items = rows.map(guardEventToAlertItem);
  return {
    ok: true,
    alerting_enabled: Boolean(settings.alerting_enabled ?? true),
    proactive_security_enabled: Boolean(settings.proactive_security_enabled ?? false),
    guard_status: status,
    recent_alert_count: items.length,
    latest_alert_at: items[0]?.ts || null,
    alerts: items,
    items
  };
}

export function armorerGuardHome(configDir?: string): string {
  return join(resolveArmorerConfigDir(configDir), "guard");
}

export function defaultArmorerGuardSettings(): ArmorerGuardSettings {
  return {
    guard_enabled: true,
    input_block_enabled: true,
    input_block_confidence_threshold: 0.85,
    alerting_enabled: true,
    alert_confidence_threshold: 0,
    proactive_security_enabled: false,
    block_on_flags: ["detected:credential", "policy:credential_disclosure", "policy:dangerous_tool_call", "learning:local_block_match"],
    disabled_alert_flags: [],
    input_scanners: {
      semantic: true,
      credentials: true,
      policy: true,
      learning: true
    },
    output_scanners: {
      credentials: true,
      exfiltration: true,
      learning: true
    },
    mcp_proxy_enabled: true
  };
}

function runGuard(binary: string, args: string[], input: string, timeoutMs: number, env: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new ArmorerGuardUnavailable(`Armorer-Guard timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new ArmorerGuardUnavailable(`Armorer-Guard failed to start: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new ArmorerGuardUnavailable(stderr.trim() || stdout.trim() || `Armorer-Guard exited with ${code}`));
      }
    });
    child.stdin.end(input);
  });
}

async function readGuardVersion(binary: string, options: ArmorerGuardEnsureOptions): Promise<string> {
  const runner = options.commandRunner ?? defaultCommandRunner;
  const { stdout } = await runner(binary, ["--version"], { timeout: 5000, env: process.env });
  const text = stdout.trim();
  const match = text.match(/(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)/);
  return match?.[1] || text;
}

async function lookupPathBinary(name: string, options: ArmorerGuardEnsureOptions): Promise<string> {
  const runner = options.commandRunner ?? defaultCommandRunner;
  const command = process.platform === "win32" ? "where" : "which";
  const { stdout } = await runner(command, [name], { timeout: 5000, env: process.env });
  const first = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0];
  if (!first) throw new Error(`${name} was not found on PATH`);
  return first;
}

async function defaultCommandRunner(command: string, args: string[], options?: { timeout?: number; env?: NodeJS.ProcessEnv }): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync(command, args, {
    timeout: options?.timeout ?? 5000,
    env: options?.env
  });
  return { stdout: String(result.stdout || ""), stderr: String(result.stderr || "") };
}

async function persistMissingStatus(settings: ArmorerGuardSettings, configDir: string, now: string, message: string): Promise<ArmorerGuardStatus> {
  const nextSettings = {
    ...settings,
    last_checked_at: now,
    last_error: sanitizeTextForDisplay(message)
  };
  await saveArmorerGuardSettings(nextSettings, configDir);
  return {
    ok: false,
    available: false,
    enabled: guardEnabled(nextSettings),
    status: "missing",
    binary_path: String(process.env.ARMORER_GUARD_BIN || nextSettings.binary_path || ""),
    version: String(nextSettings.version || ""),
    required_version: ARMORER_GUARD_REQUIRED_VERSION,
    install_source: String(nextSettings.install_source || ""),
    last_checked_at: now,
    last_error: String(nextSettings.last_error || ""),
    message,
    config_dir: configDir,
    guard_home: armorerGuardHome(configDir)
  };
}

function guardSettingsPath(configDir?: string): string {
  return join(resolveArmorerConfigDir(configDir), "guard_settings.json");
}

function guardEventsPath(configDir?: string): string {
  return join(resolveArmorerConfigDir(configDir), "guard_events.jsonl");
}

function guardEnabled(settings: ArmorerGuardSettings): boolean {
  if (String(process.env.ARMORER_TS_GUARD_ENABLED || "").trim().toLowerCase() === "false") return false;
  return Boolean(settings.guard_enabled ?? true);
}

function guardEventToAlertItem(row: ArmorerGuardEvent): Record<string, unknown> {
  const severity = row.action === "blocked" ? "critical" : row.action === "redacted" ? "high" : row.action === "require_review" ? "medium" : "low";
  const ts = Number(row.ts || 0);
  return {
    id: row.id || stableId(ts, row.source, row.action, row.scan_id || ""),
    ts,
    agent: row.app || row.source || "armorer",
    source: row.source || "armorer",
    source_family: "guard",
    severity,
    confidence: Number(row.confidence || 0),
    flags: row.reasons || [],
    primary_flag: row.reasons?.[0] || "",
    reasons: row.reasons || [],
    status: row.action || "observed",
    action: row.action || "observed",
    direction: row.direction || "",
    trace_stage: row.trace_stage || "",
    scan_id: row.scan_id || "",
    model_version: row.model_version || "",
    learning_version: row.learning_version || "",
    input_preview: row.direction === "input" || row.direction === "mcp_tool_call" ? row.sanitized_text || "" : "",
    output_preview: row.direction === "output" ? row.sanitized_text || "" : "",
    incident_marker: row.scan_id || row.id || "",
    metadata: row.metadata || {},
    policy: row.policy || {}
  };
}

function parseJsonObject(value: string): Record<string, unknown> {
  try {
    return recordValue(JSON.parse(value)) || {};
  } catch {
    return {};
  }
}

function numericRecord(value: unknown): Record<string, number> | undefined {
  const record = recordValue(value);
  if (!record) return undefined;
  const out: Record<string, number> = {};
  for (const [key, raw] of Object.entries(record)) {
    const numeric = Number(raw);
    if (Number.isFinite(numeric)) out[key] = numeric;
  }
  return out;
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function stringValue(value: unknown): string | undefined {
  const text = String(value || "").trim();
  return text || undefined;
}

function compareSemver(left: string, right: string): number {
  const a = left.split(/[.-]/).slice(0, 3).map((part) => Number(part) || 0);
  const b = right.split(/[.-]/).slice(0, 3).map((part) => Number(part) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] || 0) > (b[i] || 0)) return 1;
    if ((a[i] || 0) < (b[i] || 0)) return -1;
  }
  return 0;
}

function stableId(...parts: unknown[]): string {
  return createHash("sha256").update(parts.map((part) => String(part ?? "")).join("\0")).digest("hex").slice(0, 24);
}
