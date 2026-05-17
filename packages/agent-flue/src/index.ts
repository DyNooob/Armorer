#!/usr/bin/env node

import {
  ArmorerCoreStorage,
  getInstalledAgentDetails,
  listInstalledAgents,
  sanitizeJobForDisplay,
  type JobObservabilityParent
} from "@armorer/core";
import type { CoreResponse, JsonObject } from "@armorer/shared";

import {
  armorerAgentToolNames,
  createModelBackedArmorerAgent,
  flueBuiltinToolNames,
  includeFlueEventsInResponse
} from "./model-agent.js";

export interface FlueHarnessSession {
  id: string;
  source: string;
  metadata: JsonObject;
}

export interface FlueHarnessTurn {
  session: FlueHarnessSession;
  prompt: string;
}

export interface FlueFallbackAgent {
  run(turn: FlueHarnessTurn): Promise<CoreResponse>;
  startRun?(turn: FlueHarnessTurn): Promise<CoreResponse>;
}

export interface FlueHarness {
  runTurn(turn: FlueHarnessTurn): Promise<CoreResponse>;
  startRun(turn: FlueHarnessTurn): Promise<CoreResponse>;
}

export interface ArmorerFlueHarnessOptions {
  storage?: ArmorerCoreStorage;
  fallbackAgent?: FlueFallbackAgent;
  observabilityParent?: JobObservabilityParent;
}

export const FLUE_HARNESS_TARGET = "nanoclaw-style-inbox-outbox";

export class ArmorerFlueHarness implements FlueHarness {
  private readonly storage: ArmorerCoreStorage;
  private readonly fallbackAgent: FlueFallbackAgent;

  constructor(private readonly options: ArmorerFlueHarnessOptions = {}) {
    this.storage = options.storage ?? new ArmorerCoreStorage();
    this.fallbackAgent = options.fallbackAgent ?? createModelBackedArmorerAgent({ storage: this.storage, observabilityParent: options.observabilityParent });
  }

  async runTurn(turn: FlueHarnessTurn): Promise<CoreResponse> {
    const deterministic = await this.tryDeterministicTool(turn);
    if (deterministic) return deterministic;
    return this.fallbackAgent.run(turn);
  }

  async startRun(turn: FlueHarnessTurn): Promise<CoreResponse> {
    const deterministic = await this.tryDeterministicTool(turn);
    if (deterministic) return deterministic;
    if (this.fallbackAgent.startRun) return this.fallbackAgent.startRun(turn);
    return this.fallbackAgent.run(turn);
  }

  private async tryDeterministicTool(turn: FlueHarnessTurn): Promise<CoreResponse | null> {
    const prompt = turn.prompt.trim().toLowerCase();
    if (prompt === "core status" || prompt === "status") {
      return {
        message: "TypeScript Core migration shim is available.",
        data: { paths: JSON.parse(JSON.stringify(this.storage.paths)) }
      };
    }
    if (["capabilities", "ops capabilities", "actions", "armorer actions"].includes(prompt)) {
      const tools = armorerAgentToolNames();
      return {
        message: `Armorer Manager can call ${tools.length} Armorer Ops tool${tools.length === 1 ? "" : "s"} plus Flue local shell/filesystem tools.`,
        data: { tools, flue_builtin_tools: flueBuiltinToolNames(), sandbox: "local" }
      };
    }
    if (["jobs", "jobs list", "list jobs"].includes(prompt)) {
      const jobs = (await this.storage.listJobs()).map(sanitizeJobForDisplay);
      return {
        message: `Found ${jobs.length} job${jobs.length === 1 ? "" : "s"}.`,
        data: { jobs: JSON.parse(JSON.stringify(jobs)) }
      };
    }
    if (["agents", "agents list", "list agents", "installed agents", "list installed agents"].includes(prompt)) {
      const agents = await listInstalledAgents(this.storage.paths.configDir);
      return {
        message: `Found ${agents.length} installed agent${agents.length === 1 ? "" : "s"}.`,
        data: { agents: JSON.parse(JSON.stringify(agents)) }
      };
    }
    const agentMatch = prompt.match(/^(?:agent|get agent|agents get)\s+([a-z0-9_.-]+)$/i);
    if (agentMatch) {
      const alias = agentMatch[1];
      const agent = await getInstalledAgentDetails(alias, this.storage.paths.configDir);
      if (!agent) return { message: `Agent '${alias}' is not installed.`, status: "not_found" };
      return { message: `Loaded agent '${alias}'.`, data: { agent: JSON.parse(JSON.stringify(agent)) } };
    }
    return null;
  }
}

export function createArmorerFlueHarness(options: ArmorerFlueHarnessOptions = {}): ArmorerFlueHarness {
  return new ArmorerFlueHarness(options);
}

export {
  armorerAgentToolNames,
  armorerDefaultBaseUrlFor,
  armorerFlueProviderFor,
  createModelBackedArmorerAgent,
  flueBuiltinToolNames,
  includeFlueEventsInResponse,
  ModelBackedArmorerAgent,
  resolveArmorerModelProviderConfig
} from "./model-agent.js";
export type { ResolvedArmorerModelProviderConfig } from "./model-agent.js";

export interface ArmorerFlueCliTurn {
  prompt?: unknown;
  session_id?: unknown;
  source?: unknown;
  metadata?: unknown;
  config_dir?: unknown;
}

export async function runArmorerFlueCliTurn(input: ArmorerFlueCliTurn): Promise<CoreResponse> {
  const configDir = typeof input.config_dir === "string" && input.config_dir.trim() ? input.config_dir : undefined;
  const harness = createArmorerFlueHarness({
    storage: new ArmorerCoreStorage(configDir ? { configDir } : {})
  });
  return harness.runTurn({
    session: {
      id: typeof input.session_id === "string" && input.session_id.trim() ? input.session_id : "default",
      source: typeof input.source === "string" && input.source.trim() ? input.source : "cli",
      metadata: isJsonObject(input.metadata) ? input.metadata : {}
    },
    prompt: typeof input.prompt === "string" ? input.prompt : ""
  });
}

async function main(argv = process.argv.slice(2)): Promise<void> {
  const [command] = argv;
  if (command !== "run") {
    await writeStdout(
      [
        "armorer-flue is the Armorer Flue harness boundary.",
        "Usage:",
        "  armorer-flue run < turn.json"
      ].join("\n") + "\n"
    );
    return;
  }
  const stdin = await readStdin();
  const input = stdin.trim() ? JSON.parse(stdin) : {};
  const response = await runArmorerFlueCliTurn(input);
  await writeStdout(JSON.stringify({ ok: true, response }, null, 2) + "\n");
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function writeStdout(value: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(value, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

if (process.argv[1]?.endsWith("/index.js") || process.argv[1]?.endsWith("\\index.js")) {
  main()
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
