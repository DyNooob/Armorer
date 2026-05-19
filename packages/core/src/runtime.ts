import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  parseAppRegistryFile,
  type AppRegistryEntry,
  type AppRegistryFile,
  type JsonObject
} from "@armorer/shared";

import { sanitizeJsonForDisplay, sanitizeTextForDisplay } from "./redaction.js";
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
  const statusMap = await collectAgentStatuses(apps);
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
  const statusMap = await collectAgentStatuses([app]);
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

export async function collectAgentStatuses(apps: AppRegistryEntry[]): Promise<Record<string, AgentStatus>> {
  const containerStatuses = await dockerContainerStatuses();
  const out: Record<string, AgentStatus> = {};
  for (const app of apps) {
    const installType = String(app.install_type || "").toLowerCase();
    if (installType === "host-process") {
      out[app.name] = hostProcessStatus(app);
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

function hostProcessStatus(app: AppRegistryEntry): AgentStatus {
  const installPath = app.install_path || "";
  if (!installPath || !existsSync(installPath)) {
    return { ...notRunningStatus(), summary: "Not running (install path missing)" };
  }
  const candidates = [
    join(installPath, ".armorer-run.pid"),
    join(installPath, ".armorer", "run.pid"),
    join(resolveArmorerConfigDir(), "host_processes", `${app.name}.json`)
  ];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const status = readHostProcessStatus(path);
    if (status) return status;
  }
  return notRunningStatus();
}

function readHostProcessStatus(path: string): AgentStatus | null {
  try {
    const raw = readFileSync(path, "utf8").trim();
    const parsed = raw.startsWith("{") ? JSON.parse(raw) : { pid: Number(raw) };
    const pid = Number(parsed.pid);
    if (!pid || !isPidAlive(pid)) return { ...notRunningStatus(), summary: "Stopped (stale PID)" };
    return {
      state: "running",
      summary: "Running (host process)",
      health: "running",
      pid,
      log_path: parsed.log_path ? sanitizeTextForDisplay(String(parsed.log_path)) : undefined,
      started_at: typeof parsed.started_at === "number" ? parsed.started_at : undefined
    };
  } catch {
    return null;
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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
