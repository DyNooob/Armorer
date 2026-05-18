import type { CoreResponse, JsonValue } from "@armorer/shared";

import { sanitizeJobForDisplay } from "./redaction.js";
import { getInstalledAgentDetails, listInstalledAgents } from "./runtime.js";
import { ArmorerCoreStorage } from "./storage.js";

export interface DeterministicCapabilities {
  tools: string[];
  flueBuiltinTools: string[];
}

export interface DeterministicToolOptions {
  capabilities?: () => DeterministicCapabilities;
  unsupportedResponse?: CoreResponse | null;
}

export async function routeDeterministicCorePrompt(
  prompt: string,
  storage: ArmorerCoreStorage,
  options: DeterministicToolOptions = {}
): Promise<CoreResponse | null> {
  const normalized = prompt.trim().toLowerCase();
  if (matches(normalized, ["core status", "status"])) {
    return coreStatusResponse(storage);
  }
  if (matches(normalized, ["capabilities", "ops capabilities", "actions", "armorer actions"])) {
    const capabilities = options.capabilities?.();
    if (!capabilities) return options.unsupportedResponse ?? null;
    return capabilitiesResponse(capabilities);
  }
  if (matches(normalized, ["jobs list", "list jobs", "jobs"])) {
    return jobsListResponse(storage);
  }
  if (matches(normalized, ["agents list", "list agents", "agents", "installed agents", "list installed agents"])) {
    return agentsListResponse(storage);
  }
  const agentMatch = normalized.match(/^(?:agent|get agent|agents get)\s+([a-z0-9_.-]+)$/i);
  if (agentMatch) {
    return agentDetailsResponse(agentMatch[1], storage);
  }
  return options.unsupportedResponse ?? null;
}

export function coreStatusResponse(storage: ArmorerCoreStorage): CoreResponse {
  return {
    message: "TypeScript Core migration shim is available.",
    data: {
      paths: toJsonValue(storage.paths)
    }
  };
}

export function capabilitiesResponse(capabilities: DeterministicCapabilities): CoreResponse {
  const toolCount = capabilities.tools.length;
  return {
    message: `Armorer Manager can call ${toolCount} Armorer Ops ${plural(toolCount, "tool")} plus Flue local shell/filesystem tools.`,
    data: {
      tools: capabilities.tools,
      flue_builtin_tools: capabilities.flueBuiltinTools,
      sandbox: "local"
    }
  };
}

export async function jobsListResponse(storage: ArmorerCoreStorage): Promise<CoreResponse> {
  const jobs = (await storage.listJobs()).map(sanitizeJobForDisplay);
  return {
    message: `Found ${jobs.length} ${plural(jobs.length, "job")}.`,
    data: { jobs: toJsonValue(jobs) }
  };
}

export async function agentsListResponse(storage: ArmorerCoreStorage): Promise<CoreResponse> {
  const agents = await listInstalledAgents(storage.paths.configDir);
  return {
    message: `Found ${agents.length} installed ${plural(agents.length, "agent")}.`,
    data: { agents: toJsonValue(agents) }
  };
}

export async function agentDetailsResponse(alias: string, storage: ArmorerCoreStorage): Promise<CoreResponse> {
  const agent = await getInstalledAgentDetails(alias, storage.paths.configDir);
  if (!agent) return { message: `Agent '${alias}' is not installed.`, status: "not_found" };
  return { message: `Loaded agent '${alias}'.`, data: { agent: toJsonValue(agent) } };
}

export function unsupportedDeterministicPromptResponse(): CoreResponse {
  return {
    message:
      "TypeScript Core migration shim can currently handle: core status, jobs list, agents list, agents get <alias>.",
    status: "unsupported"
  };
}

export function toJsonValue(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function matches(value: string, candidates: string[]): boolean {
  return candidates.includes(value);
}

function plural(count: number, singular: string): string {
  return count === 1 ? singular : `${singular}s`;
}
