import { configureProvider } from "@flue/sdk/app";
import { Type, type ToolDef } from "@flue/sdk/client";
import { createFlueContext, InMemorySessionStore, resolveModel } from "@flue/sdk/internal";
import { createLocalSessionEnv } from "@flue/sdk/node";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ArmorerConfigStore,
  ArmorerCoreStorage,
  getInstalledAgentDetails,
  listInstalledAgents,
  resolvePlaybook,
  sanitizeJobForDisplay,
  startLifecycleJob
} from "@armorer/core";
import type { CoreResponse, JsonObject, JsonValue } from "@armorer/shared";

import type { FlueFallbackAgent, FlueHarnessTurn } from "./index.js";

type ProviderConfig = {
  provider: string;
  flueProvider: string;
  model: string;
  apiKey: string;
  baseUrl: string;
};

export interface ModelBackedArmorerAgentOptions {
  storage?: ArmorerCoreStorage;
  configStore?: ArmorerConfigStore;
  projectRoot?: string;
  provider?: string;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  maxEvents?: number;
}

const PROVIDER_KEY_MAP: Record<string, string> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  gemini: "GEMINI_API_KEY",
  google: "GEMINI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  groq: "GROQ_API_KEY",
  xai: "XAI_API_KEY",
  mistral: "MISTRAL_API_KEY",
  cerebras: "CEREBRAS_API_KEY",
  minimax: "MINIMAX_API_KEY",
  xiaomi: "XIAOMI_API_KEY"
};

const DEFAULT_MODELS: Record<string, string> = {
  openai: "gpt-5.4",
  "openai-codex": "gpt-5.4",
  anthropic: "claude-sonnet-4-6",
  gemini: "gemini-2.5-flash",
  google: "gemini-2.5-flash",
  openrouter: "openai/gpt-5.4",
  groq: "llama-3.3-70b-versatile",
  xai: "grok-4",
  mistral: "mistral-large-latest",
  cerebras: "llama3.1-8b",
  minimax: "MiniMax-M2.7",
  xiaomi: "mimo-v2-flash"
};

const OPENAI_COMPATIBLE_BASE_URLS: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  groq: "https://api.groq.com/openai/v1",
  xai: "https://api.x.ai/v1",
  mistral: "https://api.mistral.ai/v1",
  cerebras: "https://api.cerebras.ai/v1",
  minimax: "https://api.minimax.io/v1",
  xiaomi: "https://api.mini-max.chat/v1"
};

const FLUE_PROVIDER_MAP: Record<string, string> = {
  gemini: "google",
  google: "google"
};

const PLAYBOOK_IDS = ["anythingllm", "autogpt", "librechat", "nanoclaw", "open-webui", "openclaw", "openhands"];

async function readCodexAccessToken(): Promise<string> {
  try {
    const auth = JSON.parse(await readFile(join(homedir(), ".codex", "auth.json"), "utf8")) as {
      tokens?: { access_token?: unknown };
    };
    return typeof auth.tokens?.access_token === "string" ? auth.tokens.access_token.trim() : "";
  } catch {
    return "";
  }
}

export class ModelBackedArmorerAgent implements FlueFallbackAgent {
  private readonly storage: ArmorerCoreStorage;

  constructor(private readonly options: ModelBackedArmorerAgentOptions = {}) {
    this.storage = options.storage ?? new ArmorerCoreStorage();
  }

  async run(turn: FlueHarnessTurn): Promise<CoreResponse> {
    const config = await this.providerConfig();
    const validation = this.validateProviderConfig(config);
    if (validation) return validation;

    const events: JsonObject[] = [];
    this.configureFlueProvider(config);
    const context = createFlueContext({
      id: "armorer",
      runId: `run_${Date.now().toString(36)}`,
      payload: { prompt: turn.prompt, session_id: turn.session.id },
      env: {},
      agentConfig: {
        systemPrompt: systemPrompt(),
        skills: {},
        roles: {},
        model: undefined,
        resolveModel,
        thinkingLevel: "medium"
      },
      createDefaultEnv: async () => createLocalSessionEnv({ cwd: this.cwd() }),
      createLocalEnv: async () => createLocalSessionEnv({ cwd: this.cwd() }),
      defaultStore: new InMemorySessionStore()
    });
    context.subscribeEvent((event) => {
      if (events.length < (this.options.maxEvents ?? 50)) events.push(toJson(event));
    });

    try {
      const harness = await context.init({
        name: "armorer",
        model: `${config.flueProvider}/${config.model}`,
        sandbox: "local",
        cwd: this.cwd(),
        tools: this.tools()
      });
      const session = await harness.session(safeSessionName(turn.session.id));
      const response = await session.prompt(userPrompt(turn));
      return {
        message: response.text.trim() || "Armorer agent completed without a text response.",
        data: {
          provider: config.provider,
          flue_provider: config.flueProvider,
          model: response.model.id,
          usage: toJson(response.usage),
          flue_events: events as unknown as JsonValue
        }
      };
    } catch (error) {
      return {
        status: "flue_error",
        message: error instanceof Error ? error.message : String(error),
        data: {
          provider: config.provider,
          flue_provider: config.flueProvider,
          model: config.model,
          flue_events: events as unknown as JsonValue
        }
      };
    }
  }

  private tools(): ToolDef[] {
    return [
      {
        name: "armorer_core_status",
        description: "Return Armorer TypeScript Core paths and runtime status.",
        parameters: Type.Object({}),
        execute: async () => JSON.stringify({ paths: this.storage.paths })
      },
      {
        name: "armorer_jobs_list",
        description: "List Armorer jobs with statuses, phases, messages, and recent output.",
        parameters: Type.Object({}),
        execute: async () => JSON.stringify({ jobs: (await this.storage.listJobs()).map(sanitizeJobForDisplay) })
      },
      {
        name: "armorer_agents_list",
        description: "List installed Armorer agents and their runtime metadata.",
        parameters: Type.Object({}),
        execute: async () => JSON.stringify({ agents: await listInstalledAgents(this.storage.paths.configDir) })
      },
      {
        name: "armorer_agents_get",
        description: "Get details for one installed Armorer agent alias.",
        parameters: Type.Object({ alias: Type.String() }),
        execute: async (args) => {
          const alias = requiredArg(args, "alias");
          const agent = await getInstalledAgentDetails(alias, this.storage.paths.configDir);
          return JSON.stringify(agent || { error: `Agent '${alias}' is not installed.` });
        }
      },
      {
        name: "armorer_supported_agents",
        description: "List playbook-backed agents Armorer can install or run.",
        parameters: Type.Object({}),
        execute: async () =>
          JSON.stringify({
            agents: PLAYBOOK_IDS.map((id) => resolvePlaybook(id, this.cwd()))
              .filter(Boolean)
              .map((playbook) => ({
                id: playbook?.id,
                repo_url: playbook?.repo_url,
                runtime_kind: playbook?.runtime_kind || "docker-compose"
              }))
          })
      },
      lifecycleTool("armorer_install_agent", "Start a tracked install job for a supported agent.", "install", this.storage, () => this.cwd()),
      lifecycleTool("armorer_run_agent", "Start a tracked run job for an installed agent.", "run", this.storage, () => this.cwd()),
      lifecycleTool("armorer_stop_agent", "Start a tracked stop job for an installed agent.", "stop", this.storage, () => this.cwd()),
      lifecycleTool(
        "armorer_uninstall_agent",
        "Start a tracked uninstall job for an installed agent.",
        "uninstall",
        this.storage,
        () => this.cwd()
      )
    ];
  }

  private async providerConfig(): Promise<ProviderConfig> {
    const store = this.options.configStore ?? new ArmorerConfigStore({ configDir: this.storage.paths.configDir });
    const provider = String(this.options.provider || (await store.getKey("MODEL_PROVIDER")) || "").trim().toLowerCase();
    const model = String(
      this.options.model ||
        (await store.getKey("Armorer_MODEL")) ||
        (await store.getKey("ARMORER_MODEL")) ||
        DEFAULT_MODELS[provider] ||
        ""
    ).trim();
    const keyName = PROVIDER_KEY_MAP[provider] || "";
    const apiKey = String(
      this.options.apiKey ||
        (provider === "openai-codex" ? await readCodexAccessToken() : "") ||
        (keyName ? await store.getKey(keyName) : "") ||
        ""
    ).trim();
    const baseUrl = String(
      this.options.baseUrl ||
        OPENAI_COMPATIBLE_BASE_URLS[provider] ||
        ""
    ).trim();
    return { provider, flueProvider: FLUE_PROVIDER_MAP[provider] || provider, model, apiKey, baseUrl };
  }

  private validateProviderConfig(config: ProviderConfig): CoreResponse | null {
    if (!config.provider) {
      return {
        status: "model_unconfigured",
        message:
          "Armorer agent needs a model provider before it can handle open-ended work. Configure a provider/model in Settings, then retry."
      };
    }
    if (!config.model) {
      return {
        status: "model_unconfigured",
        message: `Armorer agent provider '${config.provider}' is configured, but no model is selected.`
      };
    }
    if (PROVIDER_KEY_MAP[config.provider] && !config.apiKey) {
      return {
        status: "model_unconfigured",
        message: `Armorer agent provider '${config.provider}' is missing ${PROVIDER_KEY_MAP[config.provider]}.`
      };
    }
    if (config.provider === "openai-codex" && !config.apiKey) {
      return {
        status: "model_unconfigured",
        message: "Armorer agent provider 'openai-codex' needs local Codex auth. Run `codex login` so ~/.codex/auth.json is available."
      };
    }
    return null;
  }

  private configureFlueProvider(config: ProviderConfig): void {
    configureProvider(config.flueProvider, {
      apiKey: config.apiKey || undefined,
      baseUrl: config.baseUrl || undefined
    });
  }

  private cwd(): string {
    return this.options.projectRoot || process.cwd();
  }
}

export function createModelBackedArmorerAgent(options: ModelBackedArmorerAgentOptions = {}): ModelBackedArmorerAgent {
  return new ModelBackedArmorerAgent(options);
}

function lifecycleTool(
  name: string,
  description: string,
  action: "install" | "run" | "stop" | "uninstall",
  storage: ArmorerCoreStorage,
  projectRoot: () => string
): ToolDef {
  return {
    name,
    description,
    parameters: Type.Object({ agent: Type.String(), alias: Type.Optional(Type.String()) }),
    execute: async (args) => {
      const result = await startLifecycleJob({
        action,
        agent: requiredArg(args, "agent"),
        alias: stringArg(args, "alias"),
        force: true,
        yes: true,
        skipScan: true,
        waitForCompletion: false,
        storage,
        projectRoot: projectRoot()
      });
      return JSON.stringify(result);
    }
  };
}

function systemPrompt(): string {
  return [
    "You are the Armorer agent, running inside the real Flue SDK.",
    "Operate Armorer through the provided tools and verify state before claiming success.",
    "Prefer Armorer lifecycle tools for install, run, stop, uninstall, status, jobs, and logs.",
    "For long-running operations, start the tracked job, report the job id/status, and explain what verification is still pending.",
    "Keep answers concise and concrete."
  ].join("\n");
}

function userPrompt(turn: FlueHarnessTurn): string {
  return [`Session: ${turn.session.id}`, `Source: ${turn.session.source}`, "User request:", turn.prompt].join("\n");
}

function safeSessionName(sessionId: string): string {
  return sessionId.trim().replace(/[^a-zA-Z0-9_.-]+/g, "_") || "default";
}

function requiredArg(args: Record<string, unknown>, name: string): string {
  const value = stringArg(args, name);
  if (!value) throw new Error(`Tool argument '${name}' is required.`);
  return value;
}

function stringArg(args: Record<string, unknown>, name: string): string {
  return String(args[name] || "").trim();
}

function toJson(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value ?? {})) as JsonObject;
}
