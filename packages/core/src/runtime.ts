import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import {
  parseAppRegistryFile,
  type AppRegistryEntry,
  type AppRegistryFile,
  type JsonObject
} from "@armorer/shared";

import { sanitizeJsonForDisplay, sanitizeTextForDisplay } from "./redaction.js";
import { agentBrowserReadinessForAgent } from "./agent-browser.js";
import { inspectNanoclawInstallState, nanoclawCliSocketReady } from "./nanoclaw-runtime.js";
import { resolveArmorerConfigDir } from "./storage.js";

const execFileAsync = promisify(execFile);

export interface AgentStatus {
  state: string;
  summary: string;
  health: string;
  pid?: number;
  log_path?: string;
  started_at?: number;
  container_statuses?: string[];
  process_state?: string;
  socket_ready?: boolean;
  runtime_log_cause?: string;
  telegram_runtime_error?: string;
  nanoclaw_version?: string;
  nanoclaw_commit?: string;
  upgrade_state?: string;
  readiness?: string;
  channel_health?: JsonObject;
  skill_health?: JsonObject;
}

export interface InstalledAgentSummary {
  alias: string;
  agent_id: string;
  install_path: string;
  install_type: string;
  description: string;
  config_files: Record<string, string>;
  managed_files: string[];
  channels_enabled: string[];
  skills_enabled: string[];
  status: AgentStatus;
  guard?: JsonObject;
}

export interface AgentDetails extends InstalledAgentSummary {
  version: string;
  monitor_targets: string[];
  run_commands: JsonObject[];
  capabilities: string[];
  app_config_state: JsonObject;
}

export async function loadRegistry(configDir?: string): Promise<AppRegistryFile> {
  const path = join(resolveArmorerConfigDir(configDir), "registry.json");
  if (!existsSync(path)) return {};
  return parseAppRegistryFile(JSON.parse(readFileSync(path, "utf8")));
}

export async function listInstalledAgents(configDir?: string): Promise<InstalledAgentSummary[]> {
  const registry = await loadRegistry(configDir);
  const apps = Object.values(registry);
  const statusMap = await collectAgentStatuses(apps, configDir);
  return apps.map((app) => ({
    alias: app.name,
    agent_id: app.agent_id || app.name,
    install_path: app.install_path,
    install_type: app.install_type || "docker-compose",
    description: app.description || "",
    config_files: app.config_files || {},
    managed_files: app.managed_files || [],
    channels_enabled: app.channels_enabled || [],
    skills_enabled: app.skills_enabled || [],
    guard: sanitizeJsonForDisplay(app.guard || {}) as JsonObject,
    status: statusMap[app.name] || notRunningStatus()
  }));
}

export async function getInstalledAgentDetails(alias: string, configDir?: string): Promise<AgentDetails | null> {
  const registry = await loadRegistry(configDir);
  const app = registry[alias];
  if (!app) return null;
  const statusMap = await collectAgentStatuses([app], configDir);
  return {
    alias: app.name,
    agent_id: app.agent_id || app.name,
    install_path: app.install_path,
    install_type: app.install_type || "docker-compose",
    description: app.description || "",
    version: app.version || "latest",
    config_files: app.config_files || {},
    managed_files: app.managed_files || [],
    monitor_targets: app.monitor_targets || [],
    run_commands: app.run_commands || [],
    channels_enabled: app.channels_enabled || [],
    skills_enabled: app.skills_enabled || [],
    capabilities: app.capabilities || [],
    app_config_state: sanitizeJsonForDisplay(app.app_config_state || {}) as JsonObject,
    guard: sanitizeJsonForDisplay(app.guard || {}) as JsonObject,
    status: statusMap[app.name] || notRunningStatus()
  };
}

export async function collectAgentStatuses(apps: AppRegistryEntry[], configDir?: string): Promise<Record<string, AgentStatus>> {
  const containerStatuses = await dockerContainerStatuses();
  const out: Record<string, AgentStatus> = {};
  for (const app of apps) {
    const installType = String(app.install_type || "").toLowerCase();
    if (installType === "host-process") {
      out[app.name] = await hostProcessStatus(app, configDir);
      continue;
    }
    const statuses = Object.entries(containerStatuses)
      .filter(([name]) => name === app.name || name.startsWith(`${app.name}-`))
      .map(([, status]) => status)
      .filter((status) => !isIgnorableCliExit(app.agent_id || app.name, status));
    out[app.name] = summarizeContainerStatuses(statuses);
  }
  return out;
}

async function hostProcessStatus(app: AppRegistryEntry, configDir?: string): Promise<AgentStatus> {
  const installPath = app.install_path || "";
  if (!installPath || !existsSync(installPath)) {
    return { ...notRunningStatus(), summary: "Not running (install path missing)" };
  }
  const candidates = [
    join(installPath, ".armorer-run.pid"),
    join(installPath, ".armorer", "run.pid"),
    join(resolveArmorerConfigDir(configDir), "host_processes", `${app.name}.json`)
  ];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const status = await readHostProcessStatus(path, app, configDir);
    if (status) return status;
  }
  return notRunningStatus();
}

async function readHostProcessStatus(path: string, app: AppRegistryEntry, configDir?: string): Promise<AgentStatus | null> {
  try {
    const raw = readFileSync(path, "utf8").trim();
    const parsed = raw.startsWith("{") ? JSON.parse(raw) : { pid: Number(raw) };
    const pid = Number(parsed.pid);
    const processState = pid ? pidProcessState(pid) : "missing";
    if (!pid || processState === "missing") return { ...notRunningStatus(), summary: "Stopped (stale PID)", process_state: processState };
    if (processState === "zombie") {
      return {
        ...notRunningStatus(),
        summary: "Stopped (zombie host process)",
        health: "unhealthy",
        pid,
        process_state: "zombie",
        log_path: parsed.log_path ? sanitizeTextForDisplay(String(parsed.log_path)) : undefined
      };
    }
    if (!isPidAlive(pid)) return { ...notRunningStatus(), summary: "Stopped (stale PID)", process_state: processState };
    if (String(app.agent_id || app.name || "").toLowerCase() === "nanoclaw") {
      const installState = inspectNanoclawInstallState(app.install_path || "");
      const ownership = pidCwdOwnership(pid, app.install_path || "");
      if (ownership === "mismatch") {
        return {
          ...notRunningStatus(),
          summary: installState.runtime_log_cause
            ? `Stopped (stale PID ownership: ${installState.runtime_log_cause})`
            : "Stopped (stale PID ownership)",
          health: "unhealthy",
          pid,
          log_path: parsed.log_path ? sanitizeTextForDisplay(String(parsed.log_path)) : undefined,
          started_at: typeof parsed.started_at === "number" ? parsed.started_at : undefined,
          process_state: processState,
          socket_ready: false,
          runtime_log_cause: sanitizeTextForDisplay(installState.runtime_log_cause),
          telegram_runtime_error: sanitizeTextForDisplay(installState.telegram_runtime_error),
          nanoclaw_version: installState.nanoclaw_version,
          nanoclaw_commit: installState.nanoclaw_commit,
          upgrade_state: installState.upgrade_state,
          readiness: "stopped"
        };
      }
      const socketReady = await nanoclawCliSocketReady(app.name).catch(() => false);
      if (!socketReady) {
        return {
          state: "not_running",
          summary: installState.runtime_log_cause
            ? `Stopped (NanoClaw CLI socket unreachable: ${installState.runtime_log_cause})`
            : "Stopped (NanoClaw CLI socket unreachable)",
          health: "unhealthy",
          pid,
          log_path: parsed.log_path ? sanitizeTextForDisplay(String(parsed.log_path)) : undefined,
          started_at: typeof parsed.started_at === "number" ? parsed.started_at : undefined,
          process_state: processState,
          socket_ready: false,
          runtime_log_cause: sanitizeTextForDisplay(installState.runtime_log_cause),
          telegram_runtime_error: sanitizeTextForDisplay(installState.telegram_runtime_error),
          nanoclaw_version: installState.nanoclaw_version,
          nanoclaw_commit: installState.nanoclaw_commit,
          upgrade_state: installState.upgrade_state,
          readiness: "stopped"
        };
      }
      const appState = recordValue(app.app_config_state) || {};
      const enabledChannels = stringArray(appState.enabled_channels ?? app.channels_enabled);
      const enabledSkills = stringArray(appState.enabled_skills ?? app.skills_enabled);
      const telegramRuntimeError = sanitizeTextForDisplay(installState.telegram_runtime_error);
      const channelHealth: JsonObject = {};
      const skillHealth: JsonObject = {};
      if (enabledChannels.includes("telegram")) {
        channelHealth.telegram = {
          adapter_ready: !Boolean(telegramRuntimeError),
          runtime_error: telegramRuntimeError
        };
      }
      if (enabledSkills.includes("agent-browser")) {
        const readiness = await agentBrowserReadinessForAgent(app, { configDir }).catch((error) => ({
          enabled: true,
          available: false,
          doctor_ok: false,
          message: error instanceof Error ? error.message : String(error)
        }));
        skillHealth["agent-browser"] = sanitizeJsonForDisplay(readiness) as JsonObject;
      }
      const unhealthySkills = Object.entries(skillHealth)
        .filter(([, value]) => {
          const row = recordValue(value);
          return row && (row.available === false || row.doctor_ok === false);
        })
        .map(([key]) => key);
      const needsAttention = Boolean(telegramRuntimeError) || unhealthySkills.length > 0;
      if (needsAttention) {
        const reasons = [
          telegramRuntimeError ? `Telegram adapter failed: ${telegramRuntimeError}` : "",
          unhealthySkills.length ? `Requested skill unavailable: ${unhealthySkills.join(", ")}` : ""
        ].filter(Boolean);
        return {
          state: "running",
          summary: `Core running, but requested channel/skill needs attention. ${reasons.join(" ")}`,
          health: "needs_attention",
          pid,
          log_path: parsed.log_path ? sanitizeTextForDisplay(String(parsed.log_path)) : undefined,
          started_at: typeof parsed.started_at === "number" ? parsed.started_at : undefined,
          process_state: processState,
          socket_ready: true,
          runtime_log_cause: sanitizeTextForDisplay(installState.runtime_log_cause),
          telegram_runtime_error: telegramRuntimeError,
          nanoclaw_version: installState.nanoclaw_version,
          nanoclaw_commit: installState.nanoclaw_commit,
          upgrade_state: installState.upgrade_state,
          readiness: "needs_attention",
          channel_health: channelHealth,
          skill_health: skillHealth
        };
      }
      return {
        state: "running",
        summary: "Running (NanoClaw CLI socket reachable)",
        health: "healthy",
        pid,
        log_path: parsed.log_path ? sanitizeTextForDisplay(String(parsed.log_path)) : undefined,
        started_at: typeof parsed.started_at === "number" ? parsed.started_at : undefined,
        process_state: processState,
        socket_ready: true,
        runtime_log_cause: sanitizeTextForDisplay(installState.runtime_log_cause),
        telegram_runtime_error: telegramRuntimeError,
        nanoclaw_version: installState.nanoclaw_version,
        nanoclaw_commit: installState.nanoclaw_commit,
        upgrade_state: installState.upgrade_state,
        readiness: "ready",
        channel_health: channelHealth,
        skill_health: skillHealth
      };
    }
    return {
      state: "running",
      summary: "Running (host process)",
      health: "running",
      pid,
      log_path: parsed.log_path ? sanitizeTextForDisplay(String(parsed.log_path)) : undefined,
      started_at: typeof parsed.started_at === "number" ? parsed.started_at : undefined,
      process_state: processState
    };
  } catch {
    return null;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function recordValue(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function stringArray(value: unknown): string[] {
  if (Array.isArray(value)) return [...new Set(value.flatMap((entry) => stringArray(entry)).filter(Boolean))];
  if (value && typeof value === "object") {
    const record = value as JsonObject;
    const nested = record.items ?? record.values ?? record.selected ?? record.choices;
    if (nested !== undefined) return stringArray(nested);
    const scalar = record.value ?? record.item ?? record.key ?? record.id ?? record.choice_value;
    if (scalar !== undefined) return stringArray(scalar);
    return [];
  }
  const text = String(value ?? "").trim();
  if (!text || text.toLowerCase() === "none") return [];
  return [...new Set(text.split(",").map((entry) => entry.trim()).filter(Boolean).filter((entry) => entry.toLowerCase() !== "none"))];
}

function pidProcessState(pid: number): string {
  if (!Number.isInteger(pid) || pid <= 0) return "missing";
  if (existsSync(`/proc/${pid}/status`)) {
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const stateLine = status.split(/\r?\n/).find((line) => line.startsWith("State:")) || "";
      if (/\bZ\b|zombie/i.test(stateLine)) return "zombie";
      return "running";
    } catch {
      return "missing";
    }
  }
  if (!isPsInspectablePid(pid)) return isPidAlive(pid) ? "unknown" : "missing";
  try {
    const stdout = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 3000,
      maxBuffer: 64 * 1024
    });
    const stat = String(stdout || "").trim();
    if (!stat) return "missing";
    if (stat.includes("Z")) return "zombie";
    return "running";
  } catch {
    return isPidAlive(pid) ? "unknown" : "missing";
  }
}

function pidCwdOwnership(pid: number, installPath: string): "match" | "mismatch" | "unknown" {
  if (!Number.isInteger(pid) || pid <= 0 || !installPath) return "unknown";
  const expected = canonicalPath(installPath);
  const actual = pidCurrentWorkingDirectory(pid);
  if (!actual) return "unknown";
  return canonicalPath(actual) === expected ? "match" : "mismatch";
}

function pidCurrentWorkingDirectory(pid: number): string {
  if (!Number.isInteger(pid) || pid <= 0) return "";
  if (pid === process.pid) return process.cwd();
  const procCwd = `/proc/${pid}/cwd`;
  if (existsSync(procCwd)) {
    try {
      return realpathSync(procCwd);
    } catch {
      return "";
    }
  }
  try {
    const stdout = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
      encoding: "utf8",
      timeout: 3000,
      maxBuffer: 64 * 1024,
      stdio: ["ignore", "pipe", "ignore"]
    });
    const line = String(stdout || "").split(/\r?\n/).find((entry) => entry.startsWith("n"));
    return line ? line.slice(1) : "";
  } catch {
    return "";
  }
}

function canonicalPath(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return resolve(value);
  }
}

function isPsInspectablePid(pid: number): boolean {
  // Darwin's ps rejects PIDs above its kernel PID_MAX and prints noisy stderr.
  // Probe liveness with process.kill first, but do not invoke ps for these.
  if (process.platform === "darwin" && pid > 99_999) return false;
  return true;
}

async function dockerContainerStatuses(): Promise<Record<string, string>> {
  try {
    const { stdout } = await execFileAsync("docker", ["ps", "-a", "--format", "{{.Names}}\t{{.Status}}"], {
      timeout: 8000,
      maxBuffer: 1024 * 1024
    });
    const out: Record<string, string> = {};
    for (const line of stdout.trim().split(/\r?\n/)) {
      if (!line.includes("\t")) continue;
      const [name, status] = line.split("\t", 2);
      out[name] = sanitizeTextForDisplay(status);
    }
    return out;
  } catch {
    return {};
  }
}

function summarizeContainerStatuses(statuses: string[]): AgentStatus {
  if (statuses.length === 0) return notRunningStatus();
  const running = statuses.filter((status) => /running|up/i.test(status)).length;
  const health = statuses.some((status) => /unhealthy/i.test(status))
    ? "unhealthy"
    : statuses.some((status) => /health: starting|starting/i.test(status))
      ? "starting"
      : running === 0
        ? "down"
        : running < statuses.length
          ? "degraded"
          : statuses.some((status) => /healthy/i.test(status))
            ? "healthy"
            : "running";
  return {
    state: running === statuses.length ? "running" : running > 0 ? "partial" : "stopped",
    summary:
      running === statuses.length
        ? `Running (${statuses.length} container${statuses.length === 1 ? "" : "s"})`
        : running > 0
          ? `Partial (${running}/${statuses.length} up)`
          : `Stopped (${statuses.length} container${statuses.length === 1 ? "" : "s"})`,
    health,
    container_statuses: statuses
  };
}

function notRunningStatus(): AgentStatus {
  return { state: "not_running", summary: "Not running", health: "unknown" };
}

function isIgnorableCliExit(agentId: string, status: string): boolean {
  const lowerAgentId = agentId.toLowerCase();
  const lowerStatus = status.toLowerCase();
  return lowerAgentId === "openclaw" && lowerStatus.includes("exited");
}
