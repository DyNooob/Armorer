import { execFile as execFileCallback, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import type { AppRegistryEntry, JsonObject, JsonValue } from "@armorer/shared";

import { ArmorerConfigStore, type ArmorerConfigStoreOptions } from "./config.js";
import { readRegistry } from "./registry.js";
import { sanitizeJsonForDisplay, sanitizeTextForDisplay } from "./redaction.js";
import { resolveArmorerConfigDir } from "./storage.js";

type ExecFileLike = (
  file: string,
  args: string[],
  options: { timeout: number; env: NodeJS.ProcessEnv; cwd?: string }
) => Promise<{ stdout: string | Buffer; stderr: string | Buffer }>;

const execFileAsync = promisify(execFileCallback) as ExecFileLike;
const AGENT_BROWSER_VERSION = "0.27.1";
const DEFAULT_MAX_OUTPUT = "50000";
const DEFAULT_TIMEOUT_MS = 60_000;

export interface AgentBrowserRuntimeOptions extends ArmorerConfigStoreOptions {
  execFile?: ExecFileLike;
  env?: NodeJS.ProcessEnv;
}

export interface AgentBrowserCommandInput extends AgentBrowserRuntimeOptions {
  ownerAlias?: string;
  runId?: string;
  args: string[];
  cwd?: string;
  timeoutMs?: number;
  allowSubmit?: boolean;
}

export interface AgentBrowserAuthSyncInput extends AgentBrowserRuntimeOptions {
  agentAlias: string;
  service: string;
  loginUrl?: string;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
  timeoutMs?: number;
}

export interface AgentBrowserCommandRisk {
  action: "allow" | "deny";
  risk_class: "safe" | "sensitive-auto" | "denied";
  reason: string;
  command_family: string;
}

export async function agentBrowserStatus(options: AgentBrowserRuntimeOptions = {}): Promise<JsonObject> {
  const execFile = options.execFile || execFileAsync;
  const env = agentBrowserEnv({
    configDir: options.configDir,
    ownerAlias: "armorer",
    env: options.env
  });
  try {
    await ensureAgentBrowserPolicy(options.configDir, env);
  } catch (error) {
    return {
      ok: false,
      available: false,
      version: "",
      expected_version: AGENT_BROWSER_VERSION,
      doctor_ok: false,
      browser_ready: false,
      runtime_home: env.AGENT_BROWSER_HOME || "",
      session_name: env.AGENT_BROWSER_SESSION_NAME || "",
      message: `agent-browser policy bootstrap failed: ${safeMessage(error)}`
    };
  }
  let version = "";
  try {
    const result = await execFile("agent-browser", ["--version"], { timeout: 5000, env });
    version = sanitizeTextForDisplay(String(result.stdout || result.stderr || "").trim());
  } catch (error) {
    return {
      ok: false,
      available: false,
      version: "",
      expected_version: AGENT_BROWSER_VERSION,
      doctor_ok: false,
      browser_ready: false,
      message: `agent-browser is not available: ${safeMessage(error)}`
    };
  }

  let doctor: JsonValue = {};
  let doctorOk = false;
  try {
    const result = await execFile("agent-browser", ["doctor", "--offline", "--quick", "--json"], { timeout: 15000, env });
    const stdout = String(result.stdout || "").trim();
    doctor = parseJson(stdout) ?? { output: sanitizeTextForDisplay(stdout || String(result.stderr || "").trim()) };
    doctorOk = true;
  } catch (error) {
    doctor = { error: safeMessage(error) };
  }

  return {
    ok: true,
    available: true,
    version,
    expected_version: AGENT_BROWSER_VERSION,
    doctor_ok: doctorOk,
    browser_ready: doctorOk,
    runtime_home: env.AGENT_BROWSER_HOME || "",
    session_name: env.AGENT_BROWSER_SESSION_NAME || "",
    doctor: sanitizeJsonForDisplay(doctor) ?? {}
  };
}

export async function runAgentBrowserCommand(input: AgentBrowserCommandInput): Promise<JsonObject> {
  const args = normalizeAgentBrowserArgs(input.args);
  if (!args.length) return { ok: false, status: "invalid_args", message: "agent-browser command requires at least one argument." };
  const denied = deniedAgentBrowserCommandReason(args, Boolean(input.allowSubmit));
  if (denied) return { ok: false, status: "policy_denied", message: denied };
  const env = agentBrowserEnv({
    configDir: input.configDir,
    ownerAlias: input.ownerAlias || "armorer",
    runId: input.runId,
    env: input.env
  });
  await ensureAgentBrowserPolicy(input.configDir, env);
  const execFile = input.execFile || execFileAsync;
  try {
    const result = await execFile("agent-browser", args, {
      timeout: input.timeoutMs || DEFAULT_TIMEOUT_MS,
      env,
      cwd: input.cwd
    });
    const stdout = sanitizeTextForDisplay(String(result.stdout || "").trim());
    const stderr = sanitizeTextForDisplay(String(result.stderr || "").trim());
    const parsedStdout = parseJson(stdout);
    return {
      ok: true,
      command: ["agent-browser", ...redactAgentBrowserArgs(args)].join(" "),
      args: redactAgentBrowserArgs(args),
      stdout,
      stderr,
      json: parsedStdout ? (sanitizeJsonForDisplay(parsedStdout) ?? null) : null,
      session_name: env.AGENT_BROWSER_SESSION_NAME || "",
      runtime_home: env.AGENT_BROWSER_HOME || ""
    };
  } catch (error) {
    return {
      ok: false,
      status: "command_failed",
      command: ["agent-browser", ...redactAgentBrowserArgs(args)].join(" "),
      args: redactAgentBrowserArgs(args),
      message: safeMessage(error),
      session_name: env.AGENT_BROWSER_SESSION_NAME || "",
      runtime_home: env.AGENT_BROWSER_HOME || ""
    };
  }
}

export async function syncAgentBrowserAuthProfile(input: AgentBrowserAuthSyncInput): Promise<JsonObject> {
  const configDir = resolveArmorerConfigDir(input.configDir);
  const registry = await readRegistry(configDir);
  const entry = registry[input.agentAlias];
  if (!entry) return { ok: false, status: "missing_agent", message: `No installed agent found with alias '${input.agentAlias}'.` };
  const credentials = await assignedServiceCredential(entry, input.service, { configDir });
  if (!credentials.ok) return credentials;
  const env = agentBrowserEnv({
    configDir,
    ownerAlias: input.agentAlias,
    env: input.env
  });
  await ensureAgentBrowserPolicy(configDir, env);
  const args = [
    "auth",
    "save",
    input.service,
    "--url",
    input.loginUrl || defaultLoginUrl(input.service),
    "--username",
    String(credentials.username),
    "--password-stdin"
  ];
  if (input.usernameSelector) args.push("--username-selector", input.usernameSelector);
  if (input.passwordSelector) args.push("--password-selector", input.passwordSelector);
  if (input.submitSelector) args.push("--submit-selector", input.submitSelector);
  const result = await spawnAgentBrowser(args, String(credentials.password), env, input.timeoutMs || DEFAULT_TIMEOUT_MS);
  return {
    ok: result.ok,
    status: result.ok ? "synced" : "sync_failed",
    agent: input.agentAlias,
    service: input.service,
    profile: input.service,
    username_present: Boolean(credentials.username),
    password_present: Boolean(credentials.password),
    secrets_exposed: false,
    stdout: sanitizeTextForDisplay(result.stdout),
    stderr: sanitizeTextForDisplay(result.stderr),
    message: result.ok
      ? `agent-browser auth profile '${input.service}' is synced for ${input.agentAlias}.`
      : `agent-browser auth profile sync failed: ${sanitizeTextForDisplay(result.stderr || result.stdout || "unknown error")}`
  };
}

export function agentBrowserEnvForAgentEntry(
  entry: AppRegistryEntry,
  options: { configDir?: string; runId?: string; env?: NodeJS.ProcessEnv } = {}
): Record<string, string> {
  const enabledSkills = Array.isArray(entry.skills_enabled) ? entry.skills_enabled.map(String) : [];
  const state = recordValue(entry.app_config_state) || {};
  const stateSkills = Array.isArray(state.enabled_skills) ? state.enabled_skills.map(String) : [];
  if (![...enabledSkills, ...stateSkills].includes("agent-browser")) return {};
  return agentBrowserEnv({
    configDir: options.configDir,
    ownerAlias: String(entry.name || entry.agent_id || "agent"),
    runId: options.runId,
    env: options.env
  });
}

export async function agentBrowserReadinessForAgent(
  entry: AppRegistryEntry,
  options: AgentBrowserRuntimeOptions = {}
): Promise<JsonObject> {
  const enabledSkills = Array.isArray(entry.skills_enabled) ? entry.skills_enabled.map(String) : [];
  const state = recordValue(entry.app_config_state) || {};
  const stateSkills = Array.isArray(state.enabled_skills) ? state.enabled_skills.map(String) : [];
  const enabled = [...enabledSkills, ...stateSkills].includes("agent-browser");
  const env = agentBrowserEnvForAgentEntry(entry, options);
  const status = enabled ? await agentBrowserStatus(options) : {
    ok: true,
    available: false,
    version: "",
    doctor_ok: false,
    browser_ready: false,
    message: "agent-browser skill is not enabled for this agent."
  };
  return {
    enabled,
    available: Boolean(status.available),
    version: String(status.version || ""),
    doctor_ok: Boolean(status.doctor_ok),
    session_name: String(env.AGENT_BROWSER_SESSION_NAME || ""),
    runtime_home: String(env.AGENT_BROWSER_HOME || ""),
    message: String(status.message || "")
  };
}

export function agentBrowserEnv(input: {
  configDir?: string;
  ownerAlias?: string;
  runId?: string;
  env?: NodeJS.ProcessEnv;
}): Record<string, string> {
  const configDir = resolveArmorerConfigDir(input.configDir);
  const owner = safeSessionSegment(input.ownerAlias || "armorer");
  const runtimeHome = join(configDir, "agent-browser", owner);
  const sessionName = safeSessionSegment(input.runId ? `${owner}-${input.runId}` : owner);
  const baseEnv = input.env || process.env;
  const executablePath = agentBrowserExecutablePath(baseEnv);
  return {
    ...baseEnv,
    AGENT_BROWSER_HOME: runtimeHome,
    AGENT_BROWSER_SESSION_NAME: sessionName,
    AGENT_BROWSER_SESSION: sessionName,
    ...(executablePath ? { AGENT_BROWSER_EXECUTABLE_PATH: executablePath } : {}),
    AGENT_BROWSER_CONTENT_BOUNDARIES: "1",
    AGENT_BROWSER_MAX_OUTPUT: DEFAULT_MAX_OUTPUT,
    AGENT_BROWSER_SCREENSHOT_DIR: join(runtimeHome, "screenshots"),
    AGENT_BROWSER_DOWNLOAD_PATH: join(runtimeHome, "downloads"),
    AGENT_BROWSER_CONFIRM_ACTIONS: "submit,post,comment,send,purchase,delete",
    AGENT_BROWSER_ACTION_POLICY: join(runtimeHome, "action-policy.json")
  };
}

function agentBrowserExecutablePath(env: NodeJS.ProcessEnv): string {
  const configured = String(env.AGENT_BROWSER_EXECUTABLE_PATH || "").trim();
  if (configured) return configured;
  for (const candidate of [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return "";
}

export async function ensureAgentBrowserPolicy(configDir: string | undefined, env: Record<string, string>): Promise<string> {
  const path = env.AGENT_BROWSER_ACTION_POLICY || join(resolveArmorerConfigDir(configDir), "agent-browser", "action-policy.json");
  if (env.AGENT_BROWSER_SCREENSHOT_DIR) await mkdir(env.AGENT_BROWSER_SCREENSHOT_DIR, { recursive: true, mode: 0o700 });
  if (env.AGENT_BROWSER_DOWNLOAD_PATH) await mkdir(env.AGENT_BROWSER_DOWNLOAD_PATH, { recursive: true, mode: 0o700 });
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(
    path,
    JSON.stringify({
      default: "allow",
      deny: ["eval", "download", "upload"]
    }, null, 2),
    { encoding: "utf8", mode: 0o600 }
  );
  return path;
}

function normalizeAgentBrowserArgs(args: unknown[]): string[] {
  return args.map((arg) => String(arg || "").trim()).filter(Boolean);
}

function deniedAgentBrowserCommandReason(args: string[], allowSubmit: boolean): string {
  const risk = classifyAgentBrowserCommandRisk(args, { allowSubmit });
  return risk.action === "deny" ? risk.reason : "";
}

export function classifyAgentBrowserCommandRisk(
  args: unknown[],
  _options: { allowSubmit?: boolean } = {}
): AgentBrowserCommandRisk {
  const normalized = normalizeAgentBrowserArgs(args);
  const [command = "", subcommand = ""] = normalized;
  const family = [command, subcommand].filter(Boolean).join(" ") || "agent-browser";
  if (command === "auth" && ["delete", "clear", "remove"].includes(subcommand)) {
    return {
      action: "deny",
      risk_class: "denied",
      command_family: family,
      reason: "Deleting agent-browser auth profiles is denied during autonomous browsing."
    };
  }
  if (command === "state" && subcommand === "clear" && normalized.includes("--all")) {
    return {
      action: "deny",
      risk_class: "denied",
      command_family: family,
      reason: "Clearing all agent-browser state is denied by Armorer policy."
    };
  }
  if (command === "cookies" && subcommand === "clear") {
    return {
      action: "deny",
      risk_class: "denied",
      command_family: family,
      reason: "Clearing browser cookies is denied by Armorer policy unless a narrower repair path is added."
    };
  }
  if (["eval", "upload", "download"].includes(command)) {
    return {
      action: "deny",
      risk_class: "denied",
      command_family: family,
      reason: `agent-browser ${command} is denied by Armorer browser policy.`
    };
  }
  if (["click", "fill", "type", "press", "select", "submit", "post", "comment", "send", "publish"].includes(command)) {
    return {
      action: "allow",
      risk_class: "sensitive-auto",
      command_family: family,
      reason: "Browser interaction is allowed automatically; Vault credential borrowing is approved separately."
    };
  }
  return {
    action: "allow",
    risk_class: "safe",
    command_family: family,
    reason: "Browser navigation and inspection are allowed automatically."
  };
}

function redactAgentBrowserArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    out.push(arg);
    if (/password|token|secret|key/i.test(arg) && i + 1 < args.length) {
      out.push("[redacted]");
      i += 1;
    }
  }
  return out;
}

async function assignedServiceCredential(
  entry: AppRegistryEntry,
  service: string,
  options: ArmorerConfigStoreOptions
): Promise<{ ok: true; username: string; password: string } | JsonObject> {
  const normalized = normalizeEnvComponent(service);
  const secretKeys = recordValue(recordValue(entry.armorer_vault)?.secret_keys) || {};
  const usernameKey = String(secretKeys[`${normalized}_USERNAME`] || secretKeys[`${normalized}_USERNAME_SECRET`] || "").trim();
  const passwordKey = String(secretKeys[`${normalized}_PASSWORD`] || "").trim();
  if (!usernameKey || !passwordKey) {
    return {
      ok: false,
      status: "missing_credentials",
      message: `${service} credentials are not assigned to ${entry.name || entry.agent_id || "this agent"} in Armorer Vault.`
    };
  }
  const store = new ArmorerConfigStore(options);
  const username = await store.getKey(usernameKey);
  const password = await store.getKey(passwordKey);
  if (!username || !password) {
    return { ok: false, status: "missing_secret_value", message: `${service} credential references exist, but one or more Vault values are missing.` };
  }
  return { ok: true, username, password };
}

function spawnAgentBrowser(args: string[], stdin: string, env: Record<string, string>, timeoutMs: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("agent-browser", args, {
      env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, stdout, stderr: stderr || error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout, stderr });
    });
    child.stdin.end(stdin);
  });
}

function defaultLoginUrl(service: string): string {
  if (service.toLowerCase() === "reddit") return "https://www.reddit.com/login";
  return `https://${service}.com/login`;
}

function safeMessage(error: unknown): string {
  const value = error instanceof Error ? error.message : String(error || "Unknown error");
  return sanitizeTextForDisplay(value);
}

function parseJson(value: string): JsonValue | null {
  try {
    return value ? JSON.parse(value) as JsonValue : null;
  } catch {
    return null;
  }
}

function normalizeEnvComponent(value: string): string {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "CREDENTIAL";
}

function safeSessionSegment(value: string): string {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "armorer";
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function agentBrowserBinaryAvailable(): boolean {
  return existsSync("/usr/local/bin/agent-browser") || Boolean(process.env.PATH?.split(":").some((dir) => existsSync(join(dir, "agent-browser"))));
}
