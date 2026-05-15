import { configureProvider } from "@flue/sdk/app";
import { Type, type ToolDef } from "@flue/sdk/client";
import { createFlueContext, InMemorySessionStore, resolveModel } from "@flue/sdk/internal";
import { createLocalSessionEnv } from "@flue/sdk/node";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  applyNanoclawSetup,
  applyOpenclawSetup,
  armorerVaultConnectionsSummary,
  armorerChannelRuntimeStatus,
  armorerChannelsSummary,
  armorerVaultRuntimeSummary,
  armorerVaultSummary,
  ArmorerConfigStore,
  ArmorerCoreStorage,
  deleteArmorerVaultCustomSecret,
  deleteArmorerVaultModelCredential,
  ensureArmorerChannelRuntime,
  fetchProviderModels,
  getInstalledAgentDetails,
  installNanoclawProviderAddon,
  gmailReadMessage,
  gmailSearchMessages,
  gmailSendMessage,
  grantArmorerVaultConnection,
  listArmorerAppSpecs,
  listInstalledAgents,
  nanoclawSetupSummary,
  openclawProviderAuthAction,
  openclawProviderAuthStatus,
  openclawSetupSummary,
  notionReadPage,
  notionSearch,
  notionUpdatePage,
  runtimeEventsSummary,
  saveOpenclawSecret,
  sanitizeJobForDisplay,
  sanitizeJsonForDisplay,
  settingsSummary,
  startLifecycleJob,
  startArmorerVaultTelegramPairing,
  testArmorerVaultConnection,
  startNanoclawTelegramPairing,
  syncArmorerChannelPairings,
  syncTelegramSetup,
  syncTelegramShortcuts,
  unpairArmorerVaultTelegram,
  updateArmorerVaultChannels,
  updateArmorerVaultModelCredential,
  upsertArmorerVaultCustomSecret,
  updateSettings,
  verifyLlmConnection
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
  openai: "gpt-5.5",
  "openai-codex": "gpt-5.5",
  anthropic: "claude-sonnet-4-6",
  gemini: "gemini-2.5-flash",
  google: "gemini-2.5-flash",
  openrouter: "openai/gpt-5.5",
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

export const FLUE_BUILTIN_TOOL_NAMES = ["read", "write", "edit", "bash", "grep", "glob", "task"] as const;
const TOOL_NAMES = [
  "armorer_core_status",
  "armorer_jobs_list",
  "armorer_jobs_get",
  "armorer_agents_list",
  "armorer_agents_get",
  "armorer_supported_agents",
  "armorer_install_agent",
  "armorer_run_agent",
  "armorer_stop_agent",
  "armorer_uninstall_agent",
  "armorer_settings_get",
  "armorer_settings_update",
  "armorer_model_provider_models",
  "armorer_model_verify",
  "armorer_vault_summary",
  "armorer_vault_runtime",
  "armorer_vault_save_model_credential",
  "armorer_vault_delete_model_credential",
  "armorer_vault_upsert_custom_secret",
  "armorer_vault_delete_custom_secret",
  "armorer_vault_connections",
  "armorer_vault_connection_test",
  "armorer_vault_connection_grant",
  "armorer_gmail_search",
  "armorer_gmail_read",
  "armorer_gmail_send",
  "armorer_notion_search",
  "armorer_notion_read",
  "armorer_notion_update",
  "armorer_channels_summary",
  "armorer_channels_update",
  "armorer_telegram_start_pairing",
  "armorer_telegram_sync",
  "armorer_telegram_unpair",
  "armorer_telegram_setup_sync",
  "armorer_telegram_shortcuts_sync",
  "armorer_channel_runtime_status",
  "armorer_runtime_events",
  "armorer_agent_setup_summary",
  "armorer_apply_openclaw_setup",
  "armorer_openclaw_save_secret",
  "armorer_openclaw_provider_auth_status",
  "armorer_openclaw_provider_auth_action",
  "armorer_apply_nanoclaw_setup",
  "armorer_nanoclaw_provider_addon",
  "armorer_nanoclaw_telegram_pair"
] as const;

export function armorerAgentToolNames(): string[] {
  return [...TOOL_NAMES];
}

export function flueBuiltinToolNames(): string[] {
  return [...FLUE_BUILTIN_TOOL_NAMES];
}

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
      if (events.length < (this.options.maxEvents ?? 50)) events.push(toSanitizedJsonObject(event));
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
        execute: async () => toolJson({ paths: this.storage.paths })
      },
      {
        name: "armorer_jobs_list",
        description: "List Armorer jobs with statuses, phases, messages, and recent output.",
        parameters: Type.Object({}),
        execute: async () => toolJson({ jobs: (await this.storage.listJobs()).map(sanitizeJobForDisplay) })
      },
      {
        name: "armorer_jobs_get",
        description: "Get one Armorer job by id, including redacted command, result, and recent output.",
        parameters: Type.Object({ job_id: Type.String() }),
        execute: async (args) => {
          const job = await this.storage.readJob(requiredArg(args, "job_id"));
          return toolJson(job ? sanitizeJobForDisplay(job) : { ok: false, message: "Job not found." });
        }
      },
      {
        name: "armorer_agents_list",
        description: "List installed Armorer agents and their runtime metadata.",
        parameters: Type.Object({}),
        execute: async () => toolJson({ agents: await listInstalledAgents(this.storage.paths.configDir) })
      },
      {
        name: "armorer_agents_get",
        description: "Get details for one installed Armorer agent alias.",
        parameters: Type.Object({ alias: Type.String() }),
        execute: async (args) => {
          const alias = requiredArg(args, "alias");
          const agent = await getInstalledAgentDetails(alias, this.storage.paths.configDir);
          return toolJson(agent || { error: `Agent '${alias}' is not installed.` });
        }
      },
      {
        name: "armorer_supported_agents",
        description: "List Armorer app skills and playbook-backed agents Armorer can install or run.",
        parameters: Type.Object({}),
        execute: async () =>
          toolJson({
            agents: listArmorerAppSpecs(this.cwd()).map((spec) => ({
              id: spec.id,
              repo_url: spec.repo_url,
              runtime_kind: spec.runtime_kind || "docker-compose",
              source_kind: spec.source_kind || "playbook"
            }))
          })
      },
      lifecycleTool("armorer_install_agent", "Start a tracked install job for a supported agent.", "install", this.storage, () => this.cwd(), (agent) => this.setupState(agent)),
      lifecycleTool("armorer_run_agent", "Start a tracked run job for an installed agent. This refuses to run if setup is incomplete.", "run", this.storage, () => this.cwd(), (agent) => this.setupState(agent)),
      lifecycleTool("armorer_stop_agent", "Start a tracked stop job for an installed agent.", "stop", this.storage, () => this.cwd(), (agent) => this.setupState(agent)),
      lifecycleTool(
        "armorer_uninstall_agent",
        "Start a tracked uninstall job for an installed agent.",
        "uninstall",
        this.storage,
        () => this.cwd(),
        (agent) => this.setupState(agent)
      ),
      {
        name: "armorer_settings_get",
        description: "Read Armorer Ops settings and redacted credential readiness.",
        parameters: Type.Object({}),
        execute: async () => toolJson(await settingsSummary(this.configOptions()))
      },
      {
        name: "armorer_settings_update",
        description: "Update Armorer Ops settings. Use only after required user-specific values are known; secret values are saved, not revealed.",
        parameters: Type.Object({ payload: Type.Any() }),
        execute: async (args) => toolJson(await updateSettings(recordArg(args, "payload"), this.configOptions()))
      },
      {
        name: "armorer_model_provider_models",
        description: "List supported model ids for one Armorer agent model provider.",
        parameters: Type.Object({ provider: Type.String() }),
        execute: async (args) => toolJson(await fetchProviderModels(requiredArg(args, "provider")))
      },
      {
        name: "armorer_model_verify",
        description: "Validate provider, model id, and credential readiness for the Armorer Manager model setup.",
        parameters: Type.Object({
          provider: Type.String(),
          model: Type.String(),
          api_key: Type.Optional(Type.String())
        }),
        execute: async (args) => toolJson(await verifyLlmConnection(args, this.configOptions()))
      },
      {
        name: "armorer_vault_summary",
        description: "Read Armorer Vault inventory, redacted secrets, model credentials, custom secret metadata, and channel metadata.",
        parameters: Type.Object({}),
        execute: async () => toolJson(await armorerVaultSummary(this.configOptions()))
      },
      {
        name: "armorer_vault_runtime",
        description: "Read Armorer Vault runtime readiness for storage, model credentials, Telegram, and Rust gateway.",
        parameters: Type.Object({}),
        execute: async () => toolJson(await armorerVaultRuntimeSummary(this.configOptions()))
      },
      {
        name: "armorer_vault_save_model_credential",
        description: "Save or update the selected Armorer Manager model provider/model and credential in Armorer Vault.",
        parameters: Type.Object({
          provider: Type.String(),
          model: Type.String(),
          api_key: Type.Optional(Type.String()),
          ollama_base_url: Type.Optional(Type.String()),
          custom_base_url: Type.Optional(Type.String()),
          custom_api_format: Type.Optional(Type.String())
        }),
        execute: async (args) => toolJson(await updateArmorerVaultModelCredential(args, this.configOptions()))
      },
      {
        name: "armorer_vault_delete_model_credential",
        description: "Delete a stored Armorer Manager model credential for a provider.",
        parameters: Type.Object({ provider: Type.String() }),
        execute: async (args) => toolJson(await deleteArmorerVaultModelCredential(requiredArg(args, "provider"), this.configOptions()))
      },
      {
        name: "armorer_vault_upsert_custom_secret",
        description: "Create or update an Armorer Vault custom secret. Never print the value back to the user.",
        parameters: Type.Object({
          key: Type.Optional(Type.String()),
          name: Type.Optional(Type.String()),
          value: Type.String(),
          description: Type.Optional(Type.String())
        }),
        execute: async (args) => toolJson(await upsertArmorerVaultCustomSecret(args, this.configOptions()))
      },
      {
        name: "armorer_vault_delete_custom_secret",
        description: "Delete an Armorer Vault custom secret by key.",
        parameters: Type.Object({ key: Type.String() }),
        execute: async (args) => toolJson(await deleteArmorerVaultCustomSecret(requiredArg(args, "key"), this.configOptions()))
      },
      {
        name: "armorer_vault_connections",
        description: "List Armorer Vault connection providers, OAuth app setup state, connected accounts, and explicit grants. Secrets and tokens are redacted.",
        parameters: Type.Object({}),
        execute: async () => toolJson(await armorerVaultConnectionsSummary(this.configOptions()))
      },
      {
        name: "armorer_vault_connection_test",
        description: "Run a read-only health check for one connected Vault account.",
        parameters: Type.Object({ connection_id: Type.String() }),
        execute: async (args) => toolJson(await testArmorerVaultConnection(requiredArg(args, "connection_id"), this.configOptions()))
      },
      {
        name: "armorer_vault_connection_grant",
        description: "Grant one Vault connection to Armorer agent or an installed agent after explicit user approval.",
        parameters: Type.Object({
          connection_id: Type.String(),
          grantee_type: Type.String(),
          grantee_id: Type.String(),
          access: Type.Optional(Type.String()),
          scopes: Type.Optional(Type.Array(Type.String())),
          tools: Type.Optional(Type.Array(Type.String())),
          default_for_provider: Type.Optional(Type.Boolean())
        }),
        execute: async (args) => toolJson(await grantArmorerVaultConnection(args, this.configOptions()))
      },
      {
        name: "armorer_gmail_search",
        description: "Search Gmail messages through an explicitly granted Armorer Vault Gmail connection. Pass connection_id when choosing between multiple Gmail accounts; otherwise Armorer uses the default grant.",
        parameters: Type.Object({
          connection_id: Type.Optional(Type.String()),
          query: Type.Optional(Type.String()),
          max_results: Type.Optional(Type.Number())
        }),
        execute: async (args) => toolJson(await gmailSearchMessages(args, this.configOptions()))
      },
      {
        name: "armorer_gmail_read",
        description: "Read Gmail message metadata through an explicitly granted Armorer Vault Gmail connection. Pass connection_id when choosing between multiple Gmail accounts; otherwise Armorer uses the default grant.",
        parameters: Type.Object({
          connection_id: Type.Optional(Type.String()),
          message_id: Type.String()
        }),
        execute: async (args) => toolJson(await gmailReadMessage(args, this.configOptions()))
      },
      {
        name: "armorer_gmail_send",
        description: "Send a Gmail message only through an explicit Gmail send grant. Pass connection_id when choosing between multiple Gmail accounts; otherwise Armorer uses the default grant.",
        parameters: Type.Object({
          connection_id: Type.Optional(Type.String()),
          to: Type.String(),
          subject: Type.String(),
          body: Type.String()
        }),
        execute: async (args) => toolJson(await gmailSendMessage(args, this.configOptions()))
      },
      {
        name: "armorer_notion_search",
        description: "Search Notion through an explicitly granted Armorer Vault Notion connection. Pass connection_id when choosing between multiple Notion workspaces; otherwise Armorer uses the default grant.",
        parameters: Type.Object({
          connection_id: Type.Optional(Type.String()),
          query: Type.Optional(Type.String())
        }),
        execute: async (args) => toolJson(await notionSearch(args, this.configOptions()))
      },
      {
        name: "armorer_notion_read",
        description: "Read a Notion page through an explicitly granted Armorer Vault Notion connection. Pass connection_id when choosing between multiple Notion workspaces; otherwise Armorer uses the default grant.",
        parameters: Type.Object({
          connection_id: Type.Optional(Type.String()),
          page_id: Type.String()
        }),
        execute: async (args) => toolJson(await notionReadPage(args, this.configOptions()))
      },
      {
        name: "armorer_notion_update",
        description: "Update a Notion page only through an explicit Notion write grant. Pass connection_id when choosing between multiple Notion workspaces; otherwise Armorer uses the default grant.",
        parameters: Type.Object({
          connection_id: Type.Optional(Type.String()),
          page_id: Type.String(),
          properties: Type.Any()
        }),
        execute: async (args) => toolJson(await notionUpdatePage(args, this.configOptions()))
      },
      {
        name: "armorer_channels_summary",
        description: "Read Armorer channel catalog state, including implemented/locked channels and Telegram pairing metadata.",
        parameters: Type.Object({}),
        execute: async () => toolJson(await armorerChannelsSummary(this.configOptions()))
      },
      {
        name: "armorer_channels_update",
        description: "Enable implemented channels and save channel credentials. Non-implemented channels remain locked as coming soon.",
        parameters: Type.Object({
          enabled: Type.Optional(Type.Array(Type.String())),
          credentials: Type.Optional(Type.Any())
        }),
        execute: async (args) => toolJson(await updateArmorerVaultChannels(args, this.configOptions()))
      },
      {
        name: "armorer_telegram_start_pairing",
        description: "Start Armorer Telegram pairing after a bot token is configured. Returns a pairing code for the user to send to the bot.",
        parameters: Type.Object({}),
        execute: async () => {
          ensureArmorerChannelRuntime();
          return toolJson(await startArmorerVaultTelegramPairing(this.configOptions()));
        }
      },
      {
        name: "armorer_telegram_sync",
        description: "Sync Telegram pairing/messages with the live channel adapter and report what was consumed or handled.",
        parameters: Type.Object({}),
        execute: async () => {
          ensureArmorerChannelRuntime();
          return toolJson(await syncArmorerChannelPairings(this.configOptions()));
        }
      },
      {
        name: "armorer_telegram_unpair",
        description: "Unpair all Armorer Telegram destinations and cancel pending Telegram pairings.",
        parameters: Type.Object({}),
        execute: async () => toolJson(await unpairArmorerVaultTelegram(this.configOptions()))
      },
      {
        name: "armorer_telegram_setup_sync",
        description: "Check Armorer Telegram token/setup readiness without consuming channel messages.",
        parameters: Type.Object({}),
        execute: async () => toolJson(await syncTelegramSetup(this.configOptions()))
      },
      {
        name: "armorer_telegram_shortcuts_sync",
        description: "Check Telegram shortcut command readiness for Armorer.",
        parameters: Type.Object({}),
        execute: async () => toolJson(await syncTelegramShortcuts(this.configOptions()))
      },
      {
        name: "armorer_channel_runtime_status",
        description: "Read the local Armorer channel runtime process status.",
        parameters: Type.Object({}),
        execute: async () => toolJson(armorerChannelRuntimeStatus())
      },
      {
        name: "armorer_runtime_events",
        description: "Read recent Armorer runtime security/telemetry events.",
        parameters: Type.Object({
          limit: Type.Optional(Type.Number()),
          agent: Type.Optional(Type.String()),
          event_type: Type.Optional(Type.String())
        }),
        execute: async (args) => toolJson(await runtimeEventsSummary({
          configDir: this.storage.paths.configDir,
          limit: optionalNumber(args, "limit") || 100,
          agent: stringArg(args, "agent"),
          eventType: stringArg(args, "event_type")
        }))
      },
      {
        name: "armorer_agent_setup_summary",
        description: "Read setup requirements and current readiness for an installed OpenClaw or NanoClaw agent.",
        parameters: Type.Object({ agent: Type.String() }),
        execute: async (args) => toolJson(await this.setupSummary(requiredArg(args, "agent")))
      },
      {
        name: "armorer_apply_openclaw_setup",
        description: "Apply OpenClaw setup after provider, model, credentials, channels, and skill choices are known.",
        parameters: Type.Object({ agent: Type.String(), payload: Type.Any() }),
        execute: async (args) => toolJson(await applyOpenclawSetup(requiredArg(args, "agent"), recordArg(args, "payload"), this.setupOptions()))
      },
      {
        name: "armorer_openclaw_save_secret",
        description: "Save one OpenClaw-scoped secret into Armorer Vault and the app environment.",
        parameters: Type.Object({ agent: Type.String(), key: Type.String(), value: Type.String() }),
        execute: async (args) => toolJson(await saveOpenclawSecret(requiredArg(args, "agent"), requiredArg(args, "key"), requiredArg(args, "value"), this.setupOptions()))
      },
      {
        name: "armorer_openclaw_provider_auth_status",
        description: "Read OpenClaw provider auth/credential status.",
        parameters: Type.Object({ agent: Type.String(), provider: Type.String() }),
        execute: async (args) => toolJson(await openclawProviderAuthStatus(requiredArg(args, "agent"), requiredArg(args, "provider"), this.setupOptions()))
      },
      {
        name: "armorer_openclaw_provider_auth_action",
        description: "Run an OpenClaw provider auth action when supported by the setup path.",
        parameters: Type.Object({ agent: Type.String(), provider: Type.String(), payload: Type.Optional(Type.Any()) }),
        execute: async (args) => toolJson(await openclawProviderAuthAction(requiredArg(args, "agent"), requiredArg(args, "provider"), recordArg(args, "payload"), this.setupOptions()))
      },
      {
        name: "armorer_apply_nanoclaw_setup",
        description: "Apply NanoClaw setup after display name, provider, model, credentials, channels, and skill choices are known.",
        parameters: Type.Object({ agent: Type.String(), payload: Type.Any() }),
        execute: async (args) => toolJson(await applyNanoclawSetup(requiredArg(args, "agent"), recordArg(args, "payload"), this.setupOptions()))
      },
      {
        name: "armorer_nanoclaw_provider_addon",
        description: "Check or install a NanoClaw provider add-on through a tracked Armorer job.",
        parameters: Type.Object({ agent: Type.String(), provider: Type.String() }),
        execute: async (args) => toolJson(await installNanoclawProviderAddon(requiredArg(args, "agent"), requiredArg(args, "provider"), this.setupOptions()))
      },
      {
        name: "armorer_nanoclaw_telegram_pair",
        description: "Start NanoClaw Telegram pairing through its native adapter path.",
        parameters: Type.Object({ agent: Type.String() }),
        execute: async (args) => toolJson(await startNanoclawTelegramPairing(requiredArg(args, "agent"), this.setupOptions()))
      }
    ];
  }

  private configOptions(): { configDir: string } {
    return { configDir: this.storage.paths.configDir };
  }

  private setupOptions(): { configDir: string; storage: ArmorerCoreStorage } {
    return { configDir: this.storage.paths.configDir, storage: this.storage };
  }

  private async setupSummary(agent: string): Promise<JsonObject> {
    const details = await getInstalledAgentDetails(agent, this.storage.paths.configDir);
    if (!details) return { ok: false, message: `Agent '${agent}' is not installed.` };
    const normalized = String(details.agent_id || "").toLowerCase();
    if (normalized === "openclaw") return toSanitizedJsonObject(await openclawSetupSummary(details.alias, this.setupOptions()));
    if (normalized === "nanoclaw") return toSanitizedJsonObject(await nanoclawSetupSummary(details.alias, this.setupOptions()));
    return {
      ok: true,
      agent: details.alias,
      setup: { requires_setup: false },
      message: `${details.agent_id} does not currently expose a dedicated setup flow.`
    };
  }

  private async setupState(agent: string): Promise<JsonObject | null> {
    const summary = await this.setupSummary(agent);
    const setup = summary.setup;
    return setup && typeof setup === "object" && !Array.isArray(setup) ? setup as JsonObject : null;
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
  projectRoot: () => string,
  setupState: (agent: string) => Promise<JsonObject | null>
): ToolDef {
  return {
    name,
    description,
    parameters: Type.Object({
      agent: Type.String(),
      alias: Type.Optional(Type.String()),
      mode: Type.Optional(Type.String()),
      command: Type.Optional(Type.Array(Type.String())),
      force: Type.Optional(Type.Boolean()),
      skipScan: Type.Optional(Type.Boolean()),
      yes: Type.Optional(Type.Boolean())
    }),
    execute: async (args) => {
      const agent = requiredArg(args, "agent");
      if (action === "run") {
        const setup = await setupState(agent);
        if (setup?.requires_setup) {
          return toolJson({
            ok: false,
            status: "setup_required",
            message: `Finish setup for '${agent}' before starting it.`,
            setup
          });
        }
      }
      const result = await startLifecycleJob({
        action,
        agent,
        alias: stringArg(args, "alias"),
        mode: stringArg(args, "mode"),
        command: arrayStringArg(args, "command"),
        force: booleanArg(args, "force", true),
        yes: booleanArg(args, "yes", true),
        skipScan: booleanArg(args, "skipScan", true),
        waitForCompletion: false,
        storage,
        projectRoot: projectRoot()
      });
      return toolJson(result);
    }
  };
}

function systemPrompt(): string {
  return [
    "You are the Armorer agent, running inside the real Flue SDK.",
    "Operate Armorer through the provided tools and verify state before claiming success.",
    "Prefer Armorer lifecycle/tools for install, run, stop, uninstall, status, setup, jobs, vault, and channel operations.",
    "For install_agent UI intents, the user has authorized starting the selected install job; use armorer_install_agent, then inspect the tracked job before continuing.",
    "For agent setup, use armorer_agent_setup_summary and the matching apply setup tool as the source of truth. Do not invent setup fields outside those tools.",
    "Interview in this order when values are missing: alias, provider, exact model id, credential reuse or replacement, channels, skills, identity/timezone, and Telegram pairing when selected.",
    "Before applying setup or starting the agent, present a concise final review and ask for confirmation. Do not call apply setup or run tools until confirmation is clear.",
    "For Vault connections such as Gmail and Notion, list readiness first, request explicit grants before use or injection, and never broaden scopes beyond what the user approved.",
    "When configuring installed agents, inject only connection grants explicitly approved for that agent; do not reuse all connected accounts automatically.",
    "You also have Flue local sandbox tools for repository and host diagnostics: read, write, edit, bash, grep, glob, and task.",
    "Use shell/file tools when structured Armorer state is not enough: inspect installed agent directories, compose files, env templates, host-process logs, docker ps, docker compose ps, and docker logs.",
    "For debugging and post-mortems, gather evidence first, cite concrete files/commands/jobs/log lines, then apply the smallest repair and verify it.",
    "Do not run destructive shell commands or delete user data unless the user clearly requested that action.",
    "Never print secret values; report credential presence/readiness instead.",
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

function arrayStringArg(args: Record<string, unknown>, name: string): string[] | undefined {
  const value = args[name];
  if (!Array.isArray(value)) return undefined;
  const out = value.map((item) => String(item || "").trim()).filter(Boolean);
  return out.length ? out : undefined;
}

function booleanArg(args: Record<string, unknown>, name: string, defaultValue: boolean): boolean {
  const value = args[name];
  return typeof value === "boolean" ? value : defaultValue;
}

function optionalNumber(args: Record<string, unknown>, name: string): number | undefined {
  const value = Number(args[name]);
  return Number.isFinite(value) ? value : undefined;
}

function recordArg(args: Record<string, unknown>, name: string): JsonObject {
  const value = args[name];
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function toJson(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value ?? {})) as JsonObject;
}

function toSanitizedJsonObject(value: unknown): JsonObject {
  const sanitized = sanitizeJsonForDisplay(JSON.parse(JSON.stringify(value ?? {})) as JsonValue);
  return (sanitized && typeof sanitized === "object" && !Array.isArray(sanitized) ? sanitized : {}) as JsonObject;
}

function toolJson(value: unknown): string {
  return JSON.stringify(toSanitizedJsonObject(value));
}
