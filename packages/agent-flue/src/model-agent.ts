import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, relative, resolve as resolvePath } from "node:path";
import { promisify } from "node:util";

import { configureProvider, registerProvider } from "@flue/sdk/app";
import type { CallHandle } from "@flue/sdk";
import { Type, type FlueEvent, type PromptResponse, type SessionStore, type ToolDef } from "@flue/sdk/client";
import { createFlueContext, resolveModel } from "@flue/sdk/internal";
import { createLocalSessionEnv } from "@flue/sdk/node";
import {
  appendAgentRunEvent,
  applyNanoclawSetup,
  applyOpenclawSetup,
  agentBrowserStatus,
  armorerGuardStatus,
  armorerVaultConnectionsSummary,
  armorerChannelRuntimeStatus,
  armorerChannelsSummary,
  armorerVaultRuntimeSummary,
  armorerVaultSummary,
  ArmorerConfigStore,
  ArmorerCoreStorage,
  createAgentRun,
  createArmorerFlueSessionStore,
  deleteArmorerFlueSessionsForUserSession,
  deleteArmorerVaultCustomSecret,
  deleteArmorerVaultModelCredential,
  ensureArmorerGuard,
  ensureArmorerChannelRuntime,
  fetchProviderModels,
  failureSignalFromSource,
  getInstalledAgentDetails,
  getRecoveryOrchestrator,
  installNanoclawProviderAddon,
  gmailReadMessage,
  gmailSearchMessages,
  gmailSendMessage,
  googleCalendarCreateEvent,
  googleCalendarFreebusy,
  googleCalendarListEvents,
  googleCalendarUpdateEvent,
  googleDriveCreateFile,
  googleDriveExportFile,
  googleDriveGetMetadata,
  googleDriveSearchFiles,
  googleSheetsAppendValues,
  googleSheetsReadValues,
  googleSheetsUpdateValues,
  grantArmorerVaultConnection,
  linkAgentRunJob,
  listArmorerAppSpecs,
  listAgentRunEvents,
  listInstalledAgents,
  nanoclawSetupSummary,
  observabilitySummary,
  syncObservabilityAdapters,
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
  armorerSelfDiagnostics,
  armorerSelfRepair,
  codexAuthStatus,
  readAgentRun,
  readCodexAccessToken,
  runAgentBrowserCommand,
  startChannelPairingForOwner,
  startLifecycleJob,
  testArmorerVaultConnection,
  syncChannelsForOwner,
  syncTelegramSetup,
  syncTelegramShortcuts,
  syncAgentBrowserAuthProfile,
  unpairChannelForOwner,
  updateChannelsForOwner,
  updateArmorerVaultModelCredential,
  updateAgentRun,
  updateAgentRunJobLink,
  upsertArmorerVaultCustomSecret,
  updateSettings,
  verifyLlmConnection,
  writeArmorerVaultSecret
} from "@armorer/core";
import type { JobObservabilityParent } from "@armorer/core";
import type { AgentRunJobLink, CoreResponse, JobRecord, JsonObject, JsonValue } from "@armorer/shared";

import {
  activeArmorerRunStatus,
  approveActiveArmorerRunAction,
  clearActiveArmorerRun,
  consumeAgentRunApproval,
  interruptActiveArmorerRun,
  latestArmorerRunSteering,
  registerActiveArmorerRun,
  steerActiveArmorerRun
} from "./active-runs.js";
import { evaluateAgentPolicy, policyEventPayload } from "./agent-policy.js";
import { routeAgentIntent, selectAgentMode, toolNamesForAgentMode, type AgentMode, type AgentModeName, type AgentThinkingLevel } from "./agent-mode.js";
import type { FlueFallbackAgent, FlueHarnessTurn } from "./index.js";
import {
  applyLearningProposal,
  createLearningProposal,
  dismissLearningProposal,
  listLearningProposals,
  loadArmorerSkills,
  searchArmorerMemories,
  type LearningProposal
} from "./learning-store.js";

const execFileAsync = promisify(execFile);

export {
  activeArmorerRunStatus,
  applyLearningProposal,
  approveActiveArmorerRunAction,
  clearActiveArmorerRun,
  consumeAgentRunApproval,
  createLearningProposal,
  dismissLearningProposal,
  interruptActiveArmorerRun,
  listLearningProposals,
  loadArmorerSkills,
  registerActiveArmorerRun,
  searchArmorerMemories,
  selectAgentMode,
  steerActiveArmorerRun,
  toolNamesForAgentMode
};
export type { AgentMode, AgentModeName, AgentThinkingLevel, LearningProposal };
export { evaluateAgentPolicy } from "./agent-policy.js";
export { routeAgentIntent } from "./agent-mode.js";

type ProviderConfig = {
  provider: string;
  flueProvider: string;
  model: string;
  apiKey: string;
  baseUrl: string;
  authStatus?: {
    present?: boolean;
    usable?: boolean;
    reason?: string;
  };
};

export type LinkedJobSnapshot = {
  link: AgentRunJobLink;
  job: JobRecord;
  status: string;
  purpose: string;
};

export type ResolvedArmorerModelProviderConfig = Omit<ProviderConfig, "apiKey"> & {
  requiredKey: string;
  apiKeyPresent: boolean;
};

interface PromptContext {
  mode: AgentMode;
  memory: JsonObject;
  skills: JsonObject;
  steering: string[];
}

export interface ModelBackedArmorerAgentOptions {
  storage?: ArmorerCoreStorage;
  configStore?: ArmorerConfigStore;
  projectRoot?: string;
  provider?: string;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  maxEvents?: number;
  observabilityParent?: JobObservabilityParent;
  supervisorPollMs?: number;
  promptStallTimeoutMs?: number;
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
  minimax: "MiniMax-M3",
  xiaomi: "mimo-v2-flash"
};

const OPENAI_COMPATIBLE_BASE_URLS: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  groq: "https://api.groq.com/openai/v1",
  xai: "https://api.x.ai/v1",
  mistral: "https://api.mistral.ai/v1",
  cerebras: "https://api.cerebras.ai/v1",
  minimax: "https://api.minimax.io/anthropic",
  xiaomi: "https://api.mini-max.chat/v1"
};

const FLUE_PROVIDER_MAP: Record<string, string> = {
  gemini: "google",
  google: "google"
};

const PROMPT_STALL_ERROR = "armorer_flue_prompt_stalled";
const pausedAgentRunStatuses = new Set(["waiting_permission", "waiting_input", "waiting_for_user", "needs_attention"]);

export function armorerFlueProviderFor(provider: string): string {
  const normalized = String(provider || "").trim().toLowerCase();
  return FLUE_PROVIDER_MAP[normalized] || normalized;
}

export function armorerDefaultBaseUrlFor(provider: string, customBaseUrl = "", ollamaBaseUrl = ""): string {
  const normalized = String(provider || "").trim().toLowerCase();
  if (normalized === "ollama") return String(ollamaBaseUrl || "").trim();
  const custom = String(customBaseUrl || "").trim();
  if (custom && normalized in OPENAI_COMPATIBLE_BASE_URLS) return custom;
  return OPENAI_COMPATIBLE_BASE_URLS[normalized] || "";
}

export async function resolveArmorerModelProviderConfig(options: ModelBackedArmorerAgentOptions = {}): Promise<ResolvedArmorerModelProviderConfig> {
  const storage = options.storage ?? new ArmorerCoreStorage();
  const config = await resolveProviderConfig(options, storage);
  return {
    provider: config.provider,
    flueProvider: config.flueProvider,
    model: config.model,
    baseUrl: config.baseUrl,
    requiredKey: PROVIDER_KEY_MAP[config.provider] || "",
    apiKeyPresent: Boolean(config.apiKey)
  };
}

export const FLUE_BUILTIN_TOOL_NAMES = ["read", "write", "edit", "bash", "grep", "glob", "task"] as const;
const TOOL_NAMES = [
  "armorer_core_status",
  "armorer_jobs_list",
  "armorer_jobs_get",
  "armorer_job_wait",
  "armorer_job_diagnose_context",
  "armorer_self_diagnose",
  "armorer_self_repair",
  "armorer_app_runtime_log",
  "armorer_rebuild_native_deps",
  "armorer_agents_list",
  "armorer_agents_get",
  "armorer_supported_agents",
  "armorer_install_agent",
  "armorer_run_agent",
  "armorer_stop_agent",
  "armorer_uninstall_agent",
  "armorer_settings_get",
  "armorer_settings_update",
  "armorer_guard_status",
  "armorer_guard_ensure",
  "armorer_container_runtime_status",
  "armorer_model_provider_models",
  "armorer_model_verify",
  "armorer_vault_summary",
  "armorer_vault_runtime",
  "armorer_vault_ensure",
  "armorer_vault_write_secret",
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
  "armorer_drive_search",
  "armorer_drive_metadata",
  "armorer_drive_export",
  "armorer_drive_create",
  "armorer_sheets_read",
  "armorer_sheets_append",
  "armorer_sheets_update",
  "armorer_calendar_list",
  "armorer_calendar_freebusy",
  "armorer_calendar_create",
  "armorer_calendar_update",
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
  "armorer_observability_summary",
  "armorer_observability_sync",
  "armorer_memory_search",
  "armorer_skill_load",
  "armorer_learning_propose_memory",
  "armorer_learning_propose_skill",
  "armorer_todo_list",
  "armorer_todo_update",
  "armorer_agent_setup_summary",
  "armorer_agent_setup_workflow",
  "armorer_apply_openclaw_setup",
  "armorer_openclaw_save_secret",
  "armorer_openclaw_provider_auth_status",
  "armorer_openclaw_provider_auth_action",
  "armorer_apply_nanoclaw_setup",
  "armorer_nanoclaw_provider_addon",
  "armorer_nanoclaw_telegram_pair",
  "armorer_agent_browser_status",
  "armorer_agent_browser_run",
  "armorer_agent_browser_auth_sync"
] as const;

export function armorerAgentToolNames(): string[] {
  return [...TOOL_NAMES];
}

const ChannelOwnerSchema = Type.Object({
  type: Type.String({ description: "Use 'armorer' for Armorer's own channels, or 'installed_agent' for a managed app." }),
  alias: Type.String({ description: "Use 'armorer' for Armorer's own channels, or the installed agent alias such as 'nanoclaw'." })
});

export function flueBuiltinToolNames(): string[] {
  return [...FLUE_BUILTIN_TOOL_NAMES];
}

export function flueSandboxForAgentMode(mode: AgentMode): "empty" | "local" {
  return mode.toolset === "operator" || mode.toolset === "diagnostic" || mode.toolset === "research" || mode.toolset === "deep" ? "local" : "empty";
}

export function flueBuiltinToolAllowedForAgentMode(mode: AgentMode, toolName: string): boolean {
  const normalized = String(toolName || "").trim();
  if (!(FLUE_BUILTIN_TOOL_NAMES as readonly string[]).includes(normalized)) return true;
  if (normalized === "task") return mode.toolset === "diagnostic" || mode.toolset === "research" || mode.toolset === "deep";
  if (normalized === "read" || normalized === "grep" || normalized === "bash") return mode.toolset === "operator" || mode.toolset === "diagnostic" || mode.toolset === "research" || mode.toolset === "deep";
  if (normalized === "glob") return mode.toolset === "research" || mode.toolset === "deep";
  return false;
}

export function linkedJobFromToolResult(value: unknown): { jobId: string; jobType: string; agent: string } | null {
  const found = findLinkedJobRecord(value);
  if (!found) return null;
  return {
    jobId: stringValue(found.job_id),
    jobType: stringValue(found.job_type || found.type),
    agent: stringValue(found.agent || found.alias)
  };
}

export function includeFlueEventsInResponse(source: string): boolean {
  return String(source || "").trim().toLowerCase() !== "telegram";
}

export class ModelBackedArmorerAgent implements FlueFallbackAgent {
  private readonly storage: ArmorerCoreStorage;

  constructor(private readonly options: ModelBackedArmorerAgentOptions = {}) {
    this.storage = options.storage ?? new ArmorerCoreStorage();
  }

  async startRun(turn: FlueHarnessTurn): Promise<CoreResponse> {
    const config = await this.providerConfig();
    const validation = this.validateProviderConfig(config);
    if (validation) return validation;
    const routed = routeAgentIntent(String(turn.session.metadata?.display_text || turn.session.metadata?.displayText || turn.prompt), turn.session.metadata || {});
    if (turn.session.source === "web" && Boolean(turn.session.metadata?.display_text || turn.session.metadata?.displayText) && routed.mode === "quick" && routed.expected_duration === "instant") {
      return this.runPrompt(turn, { skipBackgroundReview: true });
    }

    const run = createAgentRun({
      configDir: this.storage.paths.configDir,
      surface: turn.session.source === "web" ? String(turn.session.metadata?.surface || "manager") : turn.session.source,
      sessionId: turn.session.id,
      prompt: turn.prompt,
      metadata: { ...(turn.session.metadata || {}), intent: routed as unknown as JsonValue }
    });

    void this.runAutonomous(turn, run.run_id).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      appendAgentRunEvent({
        configDir: this.storage.paths.configDir,
        runId: run.run_id,
        category: "final",
        message,
        payload: { error: message }
      });
      updateAgentRun({
        configDir: this.storage.paths.configDir,
        runId: run.run_id,
        status: "failed",
        message,
        finalMessage: message,
        completed: true
      });
    });

    return {
      status: "running",
      message: "Armorer Agent started. Follow the workstream for live progress.",
      ui_action: {
        type: "track_agent_run",
        run_id: run.run_id,
        message: "Live progress is available."
      },
      data: { run_id: run.run_id }
    };
  }

  async run(turn: FlueHarnessTurn): Promise<CoreResponse> {
    return this.runPrompt(turn);
  }

  private async runAutonomous(turn: FlueHarnessTurn, runId: string): Promise<void> {
    updateAgentRun({ configDir: this.storage.paths.configDir, runId, status: "running", message: "Starting Flue session." });
    appendAgentRunEvent({
      configDir: this.storage.paths.configDir,
      runId,
      category: "activity",
      message: "Starting Armorer Agent.",
      payload: {}
    });
    const first = await this.runPrompt(turn, { runId });
    if (first.status === "model_unconfigured" || (first.status === "flue_error" && !(readAgentRun(runId, { configDir: this.storage.paths.configDir })?.jobs || []).length)) {
      updateAgentRun({
        configDir: this.storage.paths.configDir,
        runId,
        status: "failed",
        message: first.message,
        finalMessage: first.message,
        completed: true
      });
      appendAgentRunEvent({ configDir: this.storage.paths.configDir, runId, category: "final", message: first.message, payload: first.data || {} });
      return;
    }

    const monitored = await this.monitorLinkedJobs(turn, runId);
    if (monitored) return;

    const current = readAgentRun(runId, { configDir: this.storage.paths.configDir });
    if (current && pausedAgentRunStatuses.has(String(current.status || "").toLowerCase())) {
      const finalPayload = recordLike(first.data);
      updateAgentRun({
        configDir: this.storage.paths.configDir,
        runId,
        status: current.status,
        message: first.message,
        finalMessage: first.message,
        completed: true
      });
      appendAgentRunEvent({
        configDir: this.storage.paths.configDir,
        runId,
        category: "final",
        message: first.message,
        payload: { ...finalPayload, status: current.status }
      });
      return;
    }

    updateAgentRun({
      configDir: this.storage.paths.configDir,
      runId,
      status: "completed",
      message: first.message,
      finalMessage: first.message,
      completed: true
    });
    appendAgentRunEvent({ configDir: this.storage.paths.configDir, runId, category: "final", message: first.message, payload: first.data || {} });
  }

  private async runPrompt(turn: FlueHarnessTurn, options: { runId?: string; overridePrompt?: string; recoveredInvalidEncryptedContent?: boolean; recoveredBlockedBuiltin?: boolean; recoveredPromptStall?: boolean; skipBackgroundReview?: boolean } = {}): Promise<CoreResponse> {
    const startedAt = Date.now();
    const config = await this.providerConfig();
    const cwd = this.cwd();
    const sessionName = safeSessionName(turn.session.id);
    this.appendAgentRunDebugEvent(options.runId, "Resolved Flue provider config.", {
      stage: "provider_config_resolved",
      ...transportDebugContext({
        runId: options.runId,
        turn,
        config,
        cwd,
        startedAt,
        eventsLength: 0
      })
    });
    const validation = this.validateProviderConfig(config);
    if (validation) {
      this.appendAgentRunDebugEvent(options.runId, "Flue provider config failed validation.", {
        stage: "provider_config_validation_failed",
        validation_status: validation.status || "",
        validation_message: validation.message || "",
        ...transportDebugContext({
          runId: options.runId,
          turn,
          config,
          cwd,
          startedAt,
          eventsLength: 0
        })
      });
      return validation;
    }

    const baseMode = selectAgentMode(turn);
    const mode = options.overridePrompt
      ? followUpAgentMode(baseMode)
      : baseMode;
    const promptContext = await this.promptContext(turn, mode, options.runId);
    const sandbox = flueSandboxForAgentMode(mode);
    const includeEventsInResponse = includeFlueEventsInResponse(turn.session.source);
    const captureEvents = includeEventsInResponse || Boolean(options.runId);
    const events: JsonObject[] = [];
    let promptHandle: CallHandle<PromptResponse> | undefined;
    let lastPromptEventAt = 0;
    this.configureFlueProvider(config);
    this.appendAgentRunDebugEvent(options.runId, "Configured Flue provider.", {
      stage: "flue_provider_configured",
      ...transportDebugContext({
        runId: options.runId,
        turn,
        config,
        cwd,
        startedAt,
        eventsLength: events.length
      })
    });
    const context = createFlueContext({
      id: "armorer",
      runId: `run_${Date.now().toString(36)}`,
      payload: { prompt: turn.prompt, session_id: turn.session.id },
      env: {},
      agentConfig: {
        systemPrompt: systemPrompt(mode, promptContext),
        skills: {},
        roles: armorerRoles(),
        model: undefined,
        resolveModel,
        thinkingLevel: mode.thinkingLevel
      },
      createDefaultEnv: async () => createLocalSessionEnv({ cwd: this.cwd() }),
      createLocalEnv: async () => createLocalSessionEnv({ cwd: this.cwd() }),
      defaultStore: createArmorerFlueSessionStore(this.storage.paths.configDir) as unknown as SessionStore
    });
    this.appendAgentRunDebugEvent(options.runId, "Created Flue context.", {
      stage: "flue_context_created",
      ...transportDebugContext({
        runId: options.runId,
        turn,
        config,
        cwd,
        startedAt,
        eventsLength: events.length
      })
    });
    context.subscribeEvent((event) => {
      if (promptHandle) lastPromptEventAt = Date.now();
      if (captureEvents && events.length < (this.options.maxEvents ?? 50)) events.push(toSanitizedJsonObject(event));
      if (options.runId) this.recordFlueEvent(options.runId, event);
      const blockedTool = blockedBuiltinToolName(mode, event);
      if (blockedTool && promptHandle && !promptHandle.signal.aborted) {
        if (options.runId) {
          appendAgentRunEvent({
            configDir: this.storage.paths.configDir,
            runId: options.runId,
            category: "transport_error",
            message: `Blocked ${blockedTool} in ${mode.toolset} mode; continuing through Armorer tools.`,
            payload: {
              tool: blockedTool,
              mode: mode.mode,
              toolset: mode.toolset,
              reason: "local_sandbox_tool_blocked"
            }
          });
        }
        promptHandle.abort(new Error(`Blocked ${blockedTool} in ${mode.toolset} mode`));
      }
    });

    try {
      this.appendAgentRunDebugEvent(options.runId, "Initializing Flue harness.", {
        stage: "flue_harness_init_started",
        ...transportDebugContext({
          runId: options.runId,
          turn,
          config,
          cwd,
          startedAt,
          eventsLength: events.length
        })
      });
      const harness = await context.init({
        name: "armorer",
        model: `${config.flueProvider}/${config.model}`,
        sandbox,
        cwd,
        role: mode.role,
        thinkingLevel: mode.thinkingLevel,
        tools: this.tools(mode, options.runId, turn)
      });
      this.appendAgentRunDebugEvent(options.runId, "Initialized Flue harness.", {
        stage: "flue_harness_initialized",
        ...transportDebugContext({
          runId: options.runId,
          turn,
          config,
          cwd,
          startedAt,
          eventsLength: events.length
        })
      });
      const session = await harness.session(sessionName);
      this.appendAgentRunDebugEvent(options.runId, "Opened Flue session.", {
        stage: "flue_session_opened",
        flue_session_name: sessionName,
        ...transportDebugContext({
          runId: options.runId,
          turn,
          config,
          cwd,
          startedAt,
          eventsLength: events.length
        })
      });
      this.appendAgentRunDebugEvent(options.runId, "Sending prompt to Flue session.", {
        stage: "flue_prompt_send_started",
        flue_session_name: sessionName,
        override_prompt: Boolean(options.overridePrompt),
        ...transportDebugContext({
          runId: options.runId,
          turn,
          config,
          cwd,
          startedAt,
          eventsLength: events.length
        })
      });
      promptHandle = session.prompt(options.overridePrompt || userPrompt(turn, promptContext, options.runId), {
        role: mode.role,
        thinkingLevel: mode.thinkingLevel
      });
      lastPromptEventAt = Date.now();
      if (options.runId) registerActiveArmorerRun(options.runId, promptHandle);
      const response = await this.awaitPromptWithStallTimeout(promptHandle, {
        runId: options.runId,
        mode,
        lastEventAt: () => lastPromptEventAt
      });
      if (options.runId) clearActiveArmorerRun(options.runId, promptHandle);
      this.appendAgentRunDebugEvent(options.runId, "Flue prompt completed.", {
        stage: "flue_prompt_completed",
        flue_session_name: sessionName,
        response_model: response.model.id,
        usage: toJson(response.usage),
        ...transportDebugContext({
          runId: options.runId,
          turn,
          config,
          cwd,
          startedAt,
          eventsLength: events.length
        })
      });
      const data: JsonObject = {
        provider: config.provider,
        flue_provider: config.flueProvider,
        model: response.model.id,
        usage: toJson(response.usage),
        agent_mode: toJson(mode)
      };
      if (includeEventsInResponse) data.flue_events = events as unknown as JsonValue;
      if (!options.skipBackgroundReview && shouldRunBackgroundReview(mode, turn, options)) {
        void this.runBackgroundReview(turn, mode, response.text.trim(), options.runId).catch(() => undefined);
      }
      return {
        message: response.text.trim() || "Armorer agent completed without a text response.",
        data
      };
    } catch (error) {
      if (options.runId) clearActiveArmorerRun(options.runId);
      const message = error instanceof Error ? error.message : String(error);
      const linkedJobs = options.runId ? (readAgentRun(options.runId, { configDir: this.storage.paths.configDir })?.jobs || []) : [];
      const errorPayload: JsonObject = {
        stage: "flue_prompt_failed",
        flue_session_name: sessionName,
        error: errorDebugPayload(error),
        linked_job_count: linkedJobs.length,
        linked_jobs_present: linkedJobs.length > 0,
        linked_jobs: linkedJobs.slice(0, 5).map((link) => ({
          job_id: link.job_id,
          job_type: link.job_type || "",
          agent: link.agent || "",
          status: link.status || ""
        })),
        ...transportDebugContext({
          runId: options.runId,
          turn,
          config,
          cwd,
          startedAt,
          eventsLength: events.length
        })
      };
      this.appendAgentRunDebugEvent(options.runId, "Flue prompt failed.", errorPayload);
      if (options.runId) {
        appendAgentRunEvent({
          configDir: this.storage.paths.configDir,
          runId: options.runId,
          category: "transport_error",
          message: transportErrorMessage(message),
          payload: errorPayload as JsonValue
        });
      }
      if (!options.recoveredInvalidEncryptedContent && isInvalidEncryptedContentError(message)) {
        const deletedSessions = deleteArmorerFlueSessionsForUserSession({
          configDir: this.storage.paths.configDir,
          sessionId: turn.session.id
        });
        if (options.runId) {
          appendAgentRunEvent({
            configDir: this.storage.paths.configDir,
            runId: options.runId,
            category: "repair_attempt",
            message: "Reset corrupted Codex encrypted session state and retrying.",
            payload: {
              reason: "invalid_encrypted_content",
              deleted_sessions: deletedSessions,
              session_id: turn.session.id
            }
          });
        }
        return this.runPrompt(turn, {
          ...options,
          recoveredInvalidEncryptedContent: true
        });
      }
      if (!options.recoveredPromptStall && isPromptStallTimeoutError(message)) {
        const deletedSessions = deleteArmorerFlueSessionsForUserSession({
          configDir: this.storage.paths.configDir,
          sessionId: turn.session.id
        });
        if (options.runId) {
          appendAgentRunEvent({
            configDir: this.storage.paths.configDir,
            runId: options.runId,
            category: "repair_attempt",
            message: "Flue prompt stalled before progress; reset session state and retrying once.",
            payload: {
              reason: "prompt_stall_timeout",
              deleted_sessions: deletedSessions,
              session_id: turn.session.id,
              mode: mode.mode,
              toolset: mode.toolset
            }
          });
        }
        return this.runPrompt(turn, {
          ...options,
          recoveredPromptStall: true
        });
      }
      if (!options.recoveredBlockedBuiltin && isBlockedBuiltinError(message)) {
        const deletedSessions = deleteArmorerFlueSessionsForUserSession({
          configDir: this.storage.paths.configDir,
          sessionId: turn.session.id
        });
        if (options.runId) {
          appendAgentRunEvent({
            configDir: this.storage.paths.configDir,
            runId: options.runId,
            category: "repair_attempt",
            message: "Reset Flue session after a blocked local tool and retrying with Armorer tools only.",
            payload: {
              reason: "blocked_builtin_tool",
              error: message,
              deleted_sessions: deletedSessions,
              session_id: turn.session.id,
              mode: mode.mode,
              toolset: mode.toolset
            }
          });
        }
        return this.runPrompt(turn, {
          ...options,
          overridePrompt: blockedBuiltinRecoveryPrompt(turn, options.overridePrompt, message),
          recoveredBlockedBuiltin: true,
          skipBackgroundReview: true
        });
      }
      const data: JsonObject = {
        provider: config.provider,
        flue_provider: config.flueProvider,
        model: config.model,
        agent_mode: toJson(mode)
      };
      if (includeEventsInResponse) data.flue_events = events as unknown as JsonValue;
      return {
        status: "flue_error",
        message,
        data
      };
    }
  }

  private async awaitPromptWithStallTimeout(
    promptHandle: CallHandle<PromptResponse>,
    options: { runId?: string; mode: AgentMode; lastEventAt: () => number }
  ): Promise<PromptResponse> {
    const timeoutMs = promptStallTimeoutMs(this.options, options.mode);
    if (timeoutMs <= 0) return promptHandle;
    let timer: ReturnType<typeof setInterval> | undefined;
    try {
      return await Promise.race([
        promptHandle,
        new Promise<never>((_resolve, reject) => {
          timer = setInterval(() => {
            const lastEventAt = options.lastEventAt();
            if (!lastEventAt || Date.now() - lastEventAt < timeoutMs) return;
            const seconds = Math.round(timeoutMs / 1000);
            const error = new Error(`${PROMPT_STALL_ERROR}: Flue prompt produced no progress for ${seconds}s.`);
            if (options.runId) {
              appendAgentRunEvent({
                configDir: this.storage.paths.configDir,
                runId: options.runId,
                category: "transport_error",
                message: `Flue prompt stalled for ${seconds}s; aborting this attempt.`,
                payload: {
                  reason: "prompt_stall_timeout",
                  timeout_ms: timeoutMs,
                  mode: options.mode.mode,
                  toolset: options.mode.toolset
                }
              });
            }
            promptHandle.abort(error);
            reject(error);
          }, 1000);
        })
      ]);
    } finally {
      if (timer) clearInterval(timer);
    }
  }

  private appendAgentRunDebugEvent(runId: string | undefined, message: string, payload: JsonObject): void {
    if (!runId) return;
    appendAgentRunEvent({
      configDir: this.storage.paths.configDir,
      runId,
      category: "debug",
      message,
      payload
    });
  }

  private appendSyntheticToolResult(runId: string | undefined, toolName: string, value: unknown): void {
    if (!runId) return;
    const text = typeof value === "string" ? value : toolJson(value);
    appendAgentRunEvent({
      configDir: this.storage.paths.configDir,
      runId,
      category: "tool_result",
      message: `${toolName} finished.`,
      payload: {
        type: "tool_call",
        toolName,
        isError: false,
        result: {
          content: [{ type: "text", text }],
          details: { customTool: toolName }
        }
      }
    });
  }

  private async monitorLinkedJobs(turn: FlueHarnessTurn, runId: string): Promise<boolean> {
    const pollMs = Math.max(500, this.options.supervisorPollMs ?? Number(process.env.ARMORER_AGENT_SUPERVISOR_POLL_MS || 1500));
    const stuckJobMs = Math.max(0, Number(process.env.ARMORER_AGENT_STUCK_JOB_SECONDS || 10 * 60) * 1000);
    const maxNoProgressRepairs = Math.max(3, Number(process.env.ARMORER_AGENT_MAX_NO_PROGRESS_REPAIRS || 6));
    const seen = new Map<string, string>();
    const lastChangedAt = new Map<string, number>();
    let consecutiveRepairsForSameJob = 0;
    let consecutiveNoProgressRepairs = 0;
    let lastRepairedJobId = "";

    while (true) {
      const run = readAgentRun(runId, { configDir: this.storage.paths.configDir });
      const links = run?.jobs || [];
      if (!links.length) return false;
      updateAgentRun({ configDir: this.storage.paths.configDir, runId, status: "monitoring_job", message: "Monitoring linked Armorer jobs." });

      let active = false;
      const jobSnapshots: LinkedJobSnapshot[] = [];
      for (const link of links) {
        const job = await this.storage.readJob(link.job_id);
        if (!job) continue;
        const statusKey = jobProgressKey(job);
        if (seen.get(link.job_id) !== statusKey) {
          seen.set(link.job_id, statusKey);
          lastChangedAt.set(link.job_id, Date.now());
          updateAgentRunJobLink({ configDir: this.storage.paths.configDir, runId, jobId: link.job_id, status: String(job.status || ""), jobType: job.type, agent: link.agent });
          appendAgentRunEvent({
            configDir: this.storage.paths.configDir,
            runId,
            category: "job_progress",
            message: `${job.type} ${job.status}: ${job.message}`,
            payload: compactJobForTool(job)
          });
        }
        const status = String(job.status || "").toLowerCase();
        jobSnapshots.push({
          link,
          job,
          status,
          purpose: linkedJobPurpose(link, job)
        });
        if (["queued", "running"].includes(status)) {
          active = true;
          const unchangedForMs = Date.now() - (lastChangedAt.get(link.job_id) || Date.now());
          if (stuckJobMs > 0 && unchangedForMs >= stuckJobMs) {
            await this.terminateStuckJob(runId, job, unchangedForMs);
            jobSnapshots[jobSnapshots.length - 1] = {
              link,
              job: { ...job, status: "failed", phase: "failed", message: `Job was terminated after no progress for ${Math.round(unchangedForMs / 1000)}s.` },
              status: "failed",
              purpose: linkedJobPurpose(link, job)
            };
          }
        }
      }
      const failedJobId = unresolvedFailedLinkedJobId(jobSnapshots);
      const waitingForUser = jobSnapshots.find((snapshot) =>
        ["queued", "running"].includes(snapshot.status) && nanoclawTelegramPairingWaitingForUser(snapshot.job)
      );
      if (waitingForUser) {
        const message = nanoclawTelegramPairingWaitMessage(waitingForUser.job);
        updateAgentRun({ configDir: this.storage.paths.configDir, runId, status: "waiting_for_user", message, finalMessage: message, completed: true });
        appendAgentRunEvent({
          configDir: this.storage.paths.configDir,
          runId,
          category: "final",
          message,
          payload: compactJobForTool(waitingForUser.job)
        });
        return true;
      }

      if (failedJobId) {
        // Track consecutive repair attempts for the same failed job.
        if (failedJobId === lastRepairedJobId) {
          consecutiveRepairsForSameJob++;
        } else {
          consecutiveRepairsForSameJob = 1;
          lastRepairedJobId = failedJobId;
        }

        const attempts = Number(run?.repair_attempts || 0);
        const job = await this.storage.readJob(failedJobId);
        const nextAttempt = attempts + 1;

        const deterministicRecovery = await this.recoverLinkedJobFailure(turn, runId, failedJobId, job, jobSnapshots);
        if (deterministicRecovery) {
          await sleep(pollMs);
          continue;
        }

        if (consecutiveNoProgressRepairs >= maxNoProgressRepairs) {
          const message = `Repair for job ${failedJobId} stopped because repeated attempts produced no new evidence or state change. The agent needs a specific user action or new evidence before retrying.`;
          updateAgentRun({ configDir: this.storage.paths.configDir, runId, status: "needs_attention", message, finalMessage: message, completed: true });
          appendAgentRunEvent({ configDir: this.storage.paths.configDir, runId, category: "final", message, payload: job ? compactJobForTool(job) : { job_id: failedJobId } });
          return true;
        }

        updateAgentRun({
          configDir: this.storage.paths.configDir,
          runId,
          status: "repairing",
          message: `Repair attempt ${nextAttempt} for job ${failedJobId}.`,
          repairAttempts: nextAttempt
        });
        appendAgentRunEvent({
          configDir: this.storage.paths.configDir,
          runId,
          category: "repair_attempt",
          message: `Repair attempt ${nextAttempt} for job ${failedJobId}.`,
          payload: job ? compactJobForTool(job) : { job_id: failedJobId }
        });

        const jobCountBefore = run?.jobs?.length ?? 0;
        const eventsBefore = listAgentRunEvents({ configDir: this.storage.paths.configDir, runId, limit: 500 });
        const lastEventIdBefore = eventsBefore[eventsBefore.length - 1]?.id || 0;
        const failedJobKeyBefore = job ? jobProgressKey(job) : "";
        const repair = await this.runPrompt(turn, {
          runId,
          overridePrompt: repairPrompt(failedJobId, job ? compactJobForTool(job) : { job_id: failedJobId }, consecutiveRepairsForSameJob)
        });
        appendAgentRunEvent({ configDir: this.storage.paths.configDir, runId, category: "diagnosis", message: repair.message, payload: repair.data || {} });

        const runAfterRepair = readAgentRun(runId, { configDir: this.storage.paths.configDir });
        const jobCountAfter = runAfterRepair?.jobs?.length ?? 0;
        const repairedJobAfter = await this.storage.readJob(failedJobId);
        const progress = repairProgressEvidence(this.storage.paths.configDir, runId, lastEventIdBefore, jobCountAfter > jobCountBefore, failedJobKeyBefore, repairedJobAfter ? jobProgressKey(repairedJobAfter) : "");
        if (!progress.madeProgress) {
          consecutiveNoProgressRepairs++;
          appendAgentRunEvent({
            configDir: this.storage.paths.configDir,
            runId,
            category: "repair",
            message: `Repair attempt ${nextAttempt} did not produce new repair evidence or a tracked state change.`,
            payload: {
              failed_job_id: failedJobId,
              no_progress_repairs: consecutiveNoProgressRepairs,
              evidence: progress
            }
          });
        } else {
          consecutiveNoProgressRepairs = 0;
          appendAgentRunEvent({
            configDir: this.storage.paths.configDir,
            runId,
            category: "repair_evidence",
            message: progress.reason,
            payload: {
              failed_job_id: failedJobId,
              evidence: progress
            }
          });
        }

        await sleep(pollMs);
        continue;
      }

      if (!active) {
        updateAgentRun({ configDir: this.storage.paths.configDir, runId, status: "verifying", message: "Verifying the requested outcome." });
        appendAgentRunEvent({
          configDir: this.storage.paths.configDir,
          runId,
          category: "verification",
          message: "Verifying the requested outcome.",
          payload: { linked_jobs: jobSnapshots.length }
        });
        const verify = await this.runPrompt(turn, {
          runId,
          overridePrompt: [
            "All linked Armorer jobs have reached terminal state.",
            "Verify the requested outcome using Armorer structured tools. Do not call read, grep, glob, bash, write, edit, or task in this operator verification pass.",
            "If any completed linked job was an install_agent job, do not treat install completion as the whole outcome.",
            "For a complete install/setup, verify Armorer Guard/MCP proxy readiness, Armorer Vault runtime readiness, and container runtime readiness when containers are required.",
            "For installed OpenClaw or NanoClaw agents, call armorer_agent_setup_summary for the installed alias.",
            "If setup remains incomplete and the original request supplied provider, model, credential mode, channels, identity, timezone, and explicit proceed/apply authorization, call armorer_agent_setup_workflow with that draft and user_confirmed_review=true, then call the matching apply setup tool and track the returned job.",
            "If setup remains incomplete and the original request did not supply complete values, decide the next setup question yourself from the summary facts and wait for the user instead of applying defaults.",
            "Only report final success after setup is complete and the requested app is verified, or when you are waiting for a specific user setup value.",
            "If the outcome is unhealthy, start the smallest safe repair."
          ].join("\n")
        });
        if (verify.status === "flue_error") {
          updateAgentRun({ configDir: this.storage.paths.configDir, runId, status: "failed", message: verify.message, finalMessage: verify.message, completed: true });
          appendAgentRunEvent({ configDir: this.storage.paths.configDir, runId, category: "final", message: verify.message, payload: verify.data || {} });
          return true;
        }
        const refreshed = readAgentRun(runId, { configDir: this.storage.paths.configDir });
        let hasActiveAfterVerify = false;
        const terminalSnapshots: LinkedJobSnapshot[] = [];
        for (const link of refreshed?.jobs || []) {
          const job = await this.storage.readJob(link.job_id);
          const status = String(job?.status || link.status || "").toLowerCase();
          if (["queued", "running"].includes(status)) hasActiveAfterVerify = true;
          if (job) {
            terminalSnapshots.push({
              link,
              job,
              status,
              purpose: linkedJobPurpose(link, job)
            });
          }
        }
        if (hasActiveAfterVerify) {
          await sleep(pollMs);
          continue;
        }
        const unresolvedFailure = unresolvedFailedLinkedJobId(terminalSnapshots);
        if (unresolvedFailure) {
          const job = await this.storage.readJob(unresolvedFailure);
          const message = `Linked Armorer job ${unresolvedFailure} failed and was not superseded by a successful retry. ${job?.message || verify.message}`;
          updateAgentRun({ configDir: this.storage.paths.configDir, runId, status: "failed", message, finalMessage: message, completed: true });
          appendAgentRunEvent({ configDir: this.storage.paths.configDir, runId, category: "final", message, payload: job ? compactJobForTool(job) : { job_id: unresolvedFailure } });
          return true;
        }
        updateAgentRun({ configDir: this.storage.paths.configDir, runId, status: "completed", message: verify.message, finalMessage: verify.message, completed: true });
        appendAgentRunEvent({ configDir: this.storage.paths.configDir, runId, category: "final", message: verify.message, payload: verify.data || {} });
        return true;
      }

      await sleep(pollMs);
    }
  }

  private async recoverLinkedJobFailure(
    turn: FlueHarnessTurn,
    runId: string,
    failedJobId: string,
    job: JobRecord | null,
    snapshots: LinkedJobSnapshot[]
  ): Promise<boolean> {
    if (!job) return false;
    const link = snapshots.find((snapshot) => snapshot.link.job_id === failedJobId)?.link;
    const alias = stringValue(link?.agent || job.observability_parent?.initiator_session_id || "");
    const subagent = alias || inferSubagentFromJob(job);
    if (!subagent) return false;
    const recoveryRunId = stringValue(turn.session.metadata?.recovery_run_id || turn.session.metadata?.recoveryRunId || runId);
    const signal = failureSignalFromSource(job, {
      runId: recoveryRunId,
      subagent,
      alias: alias || subagent,
      source: "agent_flue_linked_job",
      metadata: {
        armorer_run_id: runId,
        session_id: turn.session.id,
        job_id: failedJobId,
        job_type: job.type
      }
    });
    const result = await getRecoveryOrchestrator({ storage: this.storage }).interceptFailure(signal);
    if (!result.recovered) return false;
    appendAgentRunEvent({
      configDir: this.storage.paths.configDir,
      runId,
      category: "repair_attempt",
      message: `Self-healing recovery completed for job ${failedJobId}.`,
      payload: {
        recovery_run_id: recoveryRunId,
        failure_class: result.failureClass || "",
        strategy_id: result.strategyId || "",
        event_count: result.events.length
      }
    });
    updateAgentRun({
      configDir: this.storage.paths.configDir,
      runId,
      status: "monitoring_job",
      message: "Self-healing recovery completed; monitoring the repaired runtime."
    });
    return true;
  }

  private async terminateStuckJob(runId: string, job: JobRecord, unchangedForMs: number): Promise<void> {
    const pid = Number(job.worker_pid || 0);
    const reason = `Job appears stuck after ${Math.round(unchangedForMs / 1000)}s without progress.`;
    if (pid > 0) {
      try {
        process.kill(pid, "SIGTERM");
        await sleep(2000);
        try {
          process.kill(pid, 0);
          process.kill(pid, "SIGKILL");
        } catch {}
      } catch {}
    }
    const failed: JobRecord = {
      ...job,
      status: "failed",
      phase: "stale",
      message: `${reason}${pid > 0 ? ` Terminated worker pid ${pid}.` : ""}`,
      returncode: job.returncode ?? 1,
      result: {
        ok: false,
        error: "stuck_job",
        stale: true,
        ...(pid > 0 ? { worker_pid: pid } : {})
      }
    };
    await this.storage.writeJob(failed);
    updateAgentRunJobLink({ configDir: this.storage.paths.configDir, runId, jobId: job.job_id, status: "failed", jobType: job.type });
    appendAgentRunEvent({
      configDir: this.storage.paths.configDir,
      runId,
      category: "job_progress",
      message: `${job.type} failed: ${failed.message}`,
      payload: compactJobForTool(failed)
    });
  }

  private recordFlueEvent(runId: string, event: FlueEvent): void {
    let record = toSanitizedJsonObject(event);
    const type = String(record.type || "");
    const category = flueEventCategory(record);
    const message = flueEventMessage(record);
    if (!category || (!message && !["tool_start", "tool_result", "transport_error"].includes(category))) return;
    if (category === "thinking") record = { type };
    appendAgentRunEvent({
      configDir: this.storage.paths.configDir,
      runId,
      category,
      message,
      payload: record as JsonValue
    });
    if (type === "tool_call") {
      const linkedJob = linkedJobFromToolResult(record.result);
      if (linkedJob?.jobId) {
        linkAgentRunJob({
          configDir: this.storage.paths.configDir,
          runId,
          jobId: linkedJob.jobId,
          jobType: linkedJob.jobType,
          agent: linkedJob.agent,
          status: "running"
        });
      }
    }
  }

  private tools(mode: AgentMode, runId?: string, turn?: FlueHarnessTurn): ToolDef[] {
    const todos: JsonObject[] = [];
    const allowed = toolNamesForAgentMode(mode.toolset);
    const tools: ToolDef[] = [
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
        execute: async () => toolJson({ jobs: (await this.storage.listJobs()).map(sanitizeJobForDisplay).map(compactJobForTool) })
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
        name: "armorer_job_wait",
        description: "Wait briefly for one Armorer job to reach a terminal state and return its latest sanitized status.",
        parameters: Type.Object({
          job_id: Type.String(),
          timeout_ms: Type.Optional(Type.Number())
        }),
        execute: async (args) => {
          const jobId = requiredArg(args, "job_id");
          const timeoutMs = Math.min(Math.max(optionalNumber(args, "timeout_ms") || 15000, 1000), 120000);
          const deadline = Date.now() + timeoutMs;
          let job = await this.storage.readJob(jobId);
          while (job && ["queued", "running"].includes(String(job.status || "").toLowerCase()) && Date.now() < deadline) {
            await sleep(750);
            job = await this.storage.readJob(jobId);
          }
          return toolJson(job ? sanitizeJobForDisplay(job) : { ok: false, message: "Job not found.", job_id: jobId });
        }
      },
      {
        name: "armorer_self_diagnose",
        description: "Run an Armorer-owned self-check across LLM readiness, Guard, Vault, observability, Telegram, and channel runtime. Use this first when Armorer itself appears broken.",
        parameters: Type.Object({}),
        execute: async () => toolJson(await armorerSelfDiagnostics(this.configOptions()))
      },
      {
        name: "armorer_self_repair",
        description: "Repair reversible Armorer-owned subsystem failures found by self-diagnosis: Guard, Vault, observability gateway, Telegram sync, and channel runtime. It will not invent credentials or bypass user confirmation.",
        parameters: Type.Object({
          components: Type.Optional(Type.Array(Type.String()))
        }),
        execute: async (args) => toolJson(await armorerSelfRepair({
          ...this.configOptions(),
          runId,
          components: Array.isArray(args.components) ? args.components.map(String) : []
        }))
      },
      {
        name: "armorer_job_diagnose_context",
        description: "Return compact diagnostic context for an Armorer job, including recent output and likely next inspection targets. For host-process app jobs, automatically includes the last 50 lines of the runtime log.",
        parameters: Type.Object({ job_id: Type.String() }),
        execute: async (args) => {
          const jobId = requiredArg(args, "job_id");
          const job = await this.storage.readJob(jobId);
          if (!job) return toolJson({ ok: false, message: "Job not found.", job_id: jobId });
          const output = (job.recent_output || []).join("\n");
          const lower = output.toLowerCase();
          const hints = [];
          if (/docker|colima|container runtime|docker info/.test(lower)) {
            hints.push("inspect docker info", "inspect docker context ls", "check Colima socket", "inspect managed app runtime logs");
          }
          if (/terminated: 15|sigterm|returncode.*143|\\b143\\b/.test(lower)) hints.push("check whether caller timeout or process supervisor killed the command");
          if (/circuit breaker|cli\\.sock|ncl\\.sock/.test(lower)) hints.push("check NanoClaw data/circuit-breaker.json and runtime socket files");
          if (/before the cli socket|exits before opening|armorer-run\.log/.test(lower)) {
            hints.push("read armorer_app_runtime_log for the affected alias to see the actual daemon crash reason");
          }

          // Auto-attach runtime log for host-process app run/setup jobs so the
          // agent can see the actual crash reason without a second tool call.
          let runtimeLog: string[] | undefined;
          const jobAlias = stringValue((job as unknown as Record<string, unknown>).agent_alias || "");
          if (jobAlias && /run_agent|setup_agent/.test(String(job.type || ""))) {
            try {
              const details = await getInstalledAgentDetails(jobAlias, this.storage.paths.configDir);
              if (details?.install_path) {
                const logPath = resolvePath(details.install_path, ".armorer-run.log");
                runtimeLog = tailRuntimeLog(logPath, 50);
              }
            } catch {
              // Non-fatal: skip log attachment if lookup fails.
            }
          }

          return toolJson({
            ok: true,
            job: compactJobForTool(job),
            hints: hints.length ? hints : ["read recent output", "inspect app logs", "verify runtime status through Armorer"],
            ...(runtimeLog !== undefined ? { runtime_log_tail: runtimeLog } : {})
          });
        }
      },
      {
        name: "armorer_app_runtime_log",
        description: "Return the last N lines of a host-process app's runtime log (.armorer-run.log). Use this as the first diagnostic step whenever a run or setup job fails for a host-process app — the log contains the actual daemon crash reason.",
        parameters: Type.Object({
          alias: Type.String({ description: "Agent alias (e.g. 'nanoclaw')" }),
          lines: Type.Optional(Type.Number({ description: "Number of lines to return (default 200, max 500)" }))
        }),
        execute: async (args) => {
          const alias = requiredArg(args, "alias");
          const lineCount = Math.min(500, Math.max(1, Number(args.lines || 200)));
          const details = await getInstalledAgentDetails(alias, this.storage.paths.configDir);
          if (!details) return toolJson({ ok: false, message: `No installed agent found with alias '${alias}'.` });
          const installPath = String(details.install_path || "").trim();
          if (!installPath) return toolJson({ ok: false, message: `Agent '${alias}' has no install_path recorded.` });
          const installRoot = resolvePath(installPath);
          const logPath = resolvePath(installRoot, ".armorer-run.log");
          const relativeLogPath = relative(installRoot, logPath);
          if (relativeLogPath.startsWith("..") || resolvePath(relativeLogPath) === relativeLogPath) {
            return toolJson({ ok: false, message: "Resolved log path escapes the install directory." });
          }
          if (!existsSync(logPath)) return toolJson({ ok: false, message: `No runtime log found at ${logPath}. The app may never have started.` });
          const tail = tailRuntimeLog(logPath, lineCount);
          return toolJson({ ok: true, alias, log_path: logPath, lines: tail, line_count: tail.length });
        }
      },
      {
        name: "armorer_rebuild_native_deps",
        description: "Rebuild native Node.js addons for a host-process app using the resolved managed Node binary. Call this as the first repair action when armorer_app_runtime_log shows a 'bindings file', 'NODE_MODULE_VERSION', or 'better-sqlite3' error. After a successful rebuild, call armorer_run_agent immediately.",
        parameters: Type.Object({
          alias: Type.String({ description: "Agent alias (e.g. 'nanoclaw')" }),
          modules: Type.Optional(Type.Array(Type.String(), { description: "Native modules to rebuild. Defaults to ['better-sqlite3']." }))
        }),
        execute: async (args) => {
          const alias = requiredArg(args, "alias");
          const rawModules = Array.isArray(args.modules) ? args.modules.map(String) : [];
          const modulesToRebuild = rawModules.length ? rawModules : ["better-sqlite3"];
          const details = await getInstalledAgentDetails(alias, this.storage.paths.configDir);
          if (!details) return toolJson({ ok: false, message: `No installed agent found with alias '${alias}'.` });
          const installPath = String(details.install_path || "").trim();
          if (!installPath) return toolJson({ ok: false, message: `Agent '${alias}' has no install_path recorded.` });
          const nodeBin = process.env.ARMORER_NANOCLAW_NODE_RESOLVED || process.env.ARMORER_MANAGED_NODE_RESOLVED || "node";
          const nodeDir = dirname(nodeBin);
          const spawnEnv = { ...process.env, PATH: `${nodeDir}${delimiter}${process.env.PATH || ""}` };
          const rebuilt: string[] = [];
          const errors: string[] = [];
          for (const mod of modulesToRebuild) {
            if (!/^[@a-zA-Z0-9][\w\-./@]*$/.test(mod)) {
              errors.push(`Skipped invalid module name: ${JSON.stringify(mod)}`);
              continue;
            }
            const result = spawnSync("corepack", ["pnpm", "rebuild", mod], {
              cwd: installPath,
              env: spawnEnv,
              encoding: "utf8",
              timeout: 120_000
            });
            if (result.status === 0) {
              rebuilt.push(mod);
            } else {
              const out = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
              errors.push(`${mod}: exit ${result.status ?? "?"}: ${out.slice(0, 500)}`);
            }
          }
          const ok = errors.length === 0 && rebuilt.length > 0;
          return toolJson({
            ok,
            alias,
            rebuilt,
            node_binary: nodeBin,
            errors: errors.length ? errors : undefined,
            message: ok
              ? `Rebuilt ${rebuilt.join(", ")} for '${alias}'. Call armorer_run_agent to start the daemon.`
              : `Rebuild had errors. ${errors.join("; ")}`
          });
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
      lifecycleTool("armorer_install_agent", "Start a tracked install job for a supported agent.", "install", this.storage, () => this.cwd(), (agent) => this.setupState(agent), () => this.options.observabilityParent, runId),
      lifecycleTool("armorer_run_agent", "Start a tracked run job for an installed agent. This refuses to run if setup is incomplete.", "run", this.storage, () => this.cwd(), (agent) => this.setupState(agent), () => this.options.observabilityParent, runId),
      lifecycleTool("armorer_stop_agent", "Start a tracked stop job for an installed agent.", "stop", this.storage, () => this.cwd(), (agent) => this.setupState(agent), () => this.options.observabilityParent, runId),
      lifecycleTool(
        "armorer_uninstall_agent",
        "Start a tracked uninstall job for an installed agent.",
        "uninstall",
        this.storage,
        () => this.cwd(),
        (agent) => this.setupState(agent),
        () => this.options.observabilityParent,
        runId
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
        name: "armorer_guard_status",
        description: "Read Armorer Guard availability, version, enabled state, and MCP proxy setting without installing anything.",
        parameters: Type.Object({}),
        execute: async () => {
          const settings = await settingsSummary(this.configOptions()).catch(() => ({}));
          const sections = recordLike(recordLike(settings).sections);
          const security = recordLike(sections.security);
          return toolJson({
            ok: true,
            guard_status: await armorerGuardStatus({ configDir: this.storage.paths.configDir }),
            mcp_proxy_enabled: security.mcp_proxy_enabled ?? true,
            guard_enabled: security.guard_enabled ?? true
          });
        }
      },
      {
        name: "armorer_guard_ensure",
        description: "Ensure Armorer Guard is installed/enabled and configured for MCP proxy use. May install the external armorer-guard binary through Cargo if missing.",
        parameters: Type.Object({
          install_if_missing: Type.Optional(Type.Boolean()),
          mcp_proxy_enabled: Type.Optional(Type.Boolean())
        }),
        execute: async (args) => {
          const mcpProxyEnabled = args.mcp_proxy_enabled !== false;
          await updateSettings({ security: { guard_enabled: true, mcp_proxy_enabled: mcpProxyEnabled } }, this.configOptions());
          const status = await ensureArmorerGuard({
            configDir: this.storage.paths.configDir,
            installIfMissing: args.install_if_missing !== false
          });
          const settings = await settingsSummary(this.configOptions()).catch(() => ({}));
          const sections = recordLike(recordLike(settings).sections);
          const security = recordLike(sections.security);
          return toolJson({
            ...status,
            mcp_proxy_enabled: security.mcp_proxy_enabled ?? mcpProxyEnabled,
            guard_enabled: security.guard_enabled ?? status.enabled
          });
        }
      },
      {
        name: "armorer_container_runtime_status",
        description: "Read Docker/container runtime readiness and a compact redacted container list for setup verification.",
        parameters: Type.Object({}),
        execute: async () => toolJson(await containerRuntimeStatus())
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
        description: "Read Armorer Vault inventory, redacted secrets, model credentials, custom secret metadata, installed-agent scoped credentials, and channel metadata. Use installed_agent_credentials to check whether NanoClaw or another installed agent has service credentials; custom_secrets/connections/grants are separate inventories.",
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
        name: "armorer_vault_ensure",
        description: "Initialize and verify Armorer Vault encrypted storage/gateway files without exposing secret values.",
        parameters: Type.Object({}),
        execute: async () => {
          const store = new ArmorerConfigStore(this.configOptions());
          await store.armorerVault.ensureFiles();
          return toolJson(await armorerVaultRuntimeSummary(this.configOptions()));
        }
      },
      {
        name: "armorer_vault_write_secret",
        description: "Write a secret to a typed Armorer Vault target without exposing the value. Use installed_agent for NanoClaw/OpenClaw scoped credentials such as MINIMAX_API_KEY; use manager_model for Armorer Manager model credentials; use custom for named custom secrets. Ask/confirm the exact target before saving chat-pasted credentials.",
        parameters: Type.Object({
          target_type: Type.String({ description: "manager_model, installed_agent, or custom." }),
          value: Type.String({ description: "The secret value. Never repeat it in a user-facing message." }),
          provider: Type.Optional(Type.String()),
          model: Type.Optional(Type.String()),
          agent_alias: Type.Optional(Type.String()),
          env_key: Type.Optional(Type.String()),
          service: Type.Optional(Type.String()),
          key: Type.Optional(Type.String()),
          custom_key: Type.Optional(Type.String()),
          name: Type.Optional(Type.String()),
          description: Type.Optional(Type.String()),
          aliases: Type.Optional(Type.Array(Type.String()))
        }),
        execute: async (args) => {
          if (runId) {
            appendAgentRunEvent({
              configDir: this.storage.paths.configDir,
              runId,
              category: "activity",
              message: "Saving scoped Vault credential.",
              payload: sanitizeJsonForDisplay({
                ...recordLike(args),
                value: "[REDACTED_SECRET_VALUE]"
              }) as JsonValue
            });
          }
          const result = await writeArmorerVaultSecret(args, this.configOptions());
          if (runId) {
            appendAgentRunEvent({
              configDir: this.storage.paths.configDir,
              runId,
              category: result.ok === false ? "tool_failed" : "verification",
              message: result.ok === false ? String(result.message || "Vault credential save failed.") : "Credential ready.",
              payload: sanitizeJsonForDisplay(result as unknown as JsonValue) as JsonValue
            });
          }
          return toolJson(result);
        }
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
        name: "armorer_drive_search",
        description: "Search Google Drive files through an explicitly granted Google Workspace connection.",
        parameters: Type.Object({
          connection_id: Type.Optional(Type.String()),
          query: Type.Optional(Type.String()),
          page_size: Type.Optional(Type.Number())
        }),
        execute: async (args) => toolJson(await googleDriveSearchFiles(args, this.configOptions()))
      },
      {
        name: "armorer_drive_metadata",
        description: "Read Google Drive file metadata through an explicitly granted Google Workspace connection.",
        parameters: Type.Object({
          connection_id: Type.Optional(Type.String()),
          file_id: Type.String()
        }),
        execute: async (args) => toolJson(await googleDriveGetMetadata(args, this.configOptions()))
      },
      {
        name: "armorer_drive_export",
        description: "Export a Google Drive file through an explicitly granted Google Workspace connection.",
        parameters: Type.Object({
          connection_id: Type.Optional(Type.String()),
          file_id: Type.String(),
          mime_type: Type.Optional(Type.String())
        }),
        execute: async (args) => toolJson(await googleDriveExportFile(args, this.configOptions()))
      },
      {
        name: "armorer_drive_create",
        description: "Create Drive file metadata only through an explicit Drive write grant.",
        parameters: Type.Object({
          connection_id: Type.Optional(Type.String()),
          name: Type.String(),
          mime_type: Type.Optional(Type.String())
        }),
        execute: async (args) => toolJson(await googleDriveCreateFile(args, this.configOptions()))
      },
      {
        name: "armorer_sheets_read",
        description: "Read Google Sheets values through an explicitly granted Google Workspace connection.",
        parameters: Type.Object({
          connection_id: Type.Optional(Type.String()),
          spreadsheet_id: Type.String(),
          range: Type.String()
        }),
        execute: async (args) => toolJson(await googleSheetsReadValues(args, this.configOptions()))
      },
      {
        name: "armorer_sheets_append",
        description: "Append Google Sheets values only through an explicit Sheets write grant.",
        parameters: Type.Object({
          connection_id: Type.Optional(Type.String()),
          spreadsheet_id: Type.String(),
          range: Type.String(),
          values: Type.Any()
        }),
        execute: async (args) => toolJson(await googleSheetsAppendValues(args, this.configOptions()))
      },
      {
        name: "armorer_sheets_update",
        description: "Update Google Sheets values only through an explicit Sheets write grant.",
        parameters: Type.Object({
          connection_id: Type.Optional(Type.String()),
          spreadsheet_id: Type.String(),
          range: Type.String(),
          values: Type.Any()
        }),
        execute: async (args) => toolJson(await googleSheetsUpdateValues(args, this.configOptions()))
      },
      {
        name: "armorer_calendar_list",
        description: "List Google Calendar events through an explicitly granted Google Workspace connection.",
        parameters: Type.Object({
          connection_id: Type.Optional(Type.String()),
          calendar_id: Type.Optional(Type.String())
        }),
        execute: async (args) => toolJson(await googleCalendarListEvents(args, this.configOptions()))
      },
      {
        name: "armorer_calendar_freebusy",
        description: "Check Google Calendar free/busy through an explicitly granted Google Workspace connection.",
        parameters: Type.Object({
          connection_id: Type.Optional(Type.String()),
          calendar_id: Type.Optional(Type.String())
        }),
        execute: async (args) => toolJson(await googleCalendarFreebusy(args, this.configOptions()))
      },
      {
        name: "armorer_calendar_create",
        description: "Create a Google Calendar event only through an explicit Calendar write grant.",
        parameters: Type.Object({
          connection_id: Type.Optional(Type.String()),
          calendar_id: Type.Optional(Type.String()),
          summary: Type.String(),
          start: Type.Optional(Type.Any()),
          end: Type.Optional(Type.Any())
        }),
        execute: async (args) => toolJson(await googleCalendarCreateEvent(args, this.configOptions()))
      },
      {
        name: "armorer_calendar_update",
        description: "Update a Google Calendar event only through an explicit Calendar write grant.",
        parameters: Type.Object({
          connection_id: Type.Optional(Type.String()),
          calendar_id: Type.Optional(Type.String()),
          event_id: Type.String(),
          event: Type.Optional(Type.Any()),
          summary: Type.Optional(Type.String())
        }),
        execute: async (args) => toolJson(await googleCalendarUpdateEvent(args, this.configOptions()))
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
        description: "Enable implemented channels and save channel credentials. Owner is required; pick installed_agent whenever configuring a managed app like NanoClaw.",
        parameters: Type.Object({
          owner: ChannelOwnerSchema,
          enabled: Type.Optional(Type.Array(Type.String())),
          credentials: Type.Optional(Type.Any())
        }),
        execute: async (args) => toolJson(await updateChannelsForOwner(requiredRecordArg(args, "owner"), args, this.setupOptions()))
      },
      {
        name: "armorer_telegram_start_pairing",
        description: "Start Telegram pairing for the explicit owner after a bot token is configured. Owner is required; pick installed_agent for managed apps like NanoClaw.",
        parameters: Type.Object({
          owner: ChannelOwnerSchema
        }),
        execute: async (args) => {
          const owner = requiredRecordArg(args, "owner");
          if (String(owner.type || "").trim().toLowerCase() === "armorer") ensureArmorerChannelRuntime(this.configOptions());
          return toolJson(await startChannelPairingForOwner(owner, "telegram", this.setupOptions()));
        }
      },
      {
        name: "armorer_telegram_sync",
        description: "Sync Telegram pairing/messages for the explicit owner and report what was consumed or handled. Owner is required; use the same owner used to start pairing.",
        parameters: Type.Object({
          owner: ChannelOwnerSchema
        }),
        execute: async (args) => {
          const owner = requiredRecordArg(args, "owner");
          if (String(owner.type || "").trim().toLowerCase() === "armorer") ensureArmorerChannelRuntime(this.configOptions());
          return toolJson(await syncChannelsForOwner(owner, this.setupOptions()));
        }
      },
      {
        name: "armorer_telegram_unpair",
        description: "Unpair Telegram for the explicit owner. Owner is required; pick installed_agent for managed apps like NanoClaw.",
        parameters: Type.Object({
          owner: ChannelOwnerSchema
        }),
        execute: async (args) => toolJson(await unpairChannelForOwner(requiredRecordArg(args, "owner"), "telegram", this.setupOptions()))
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
          limit: Math.min(optionalNumber(args, "limit") || 20, 25),
          agent: stringArg(args, "agent"),
          eventType: stringArg(args, "event_type")
        }))
      },
      {
        name: "armorer_observability_summary",
        description: "Read stored Armorer-owned observability traces, spans, latency, token/cost signals, and sanitized events.",
        parameters: Type.Object({
          limit: Type.Optional(Type.Number()),
          agent: Type.Optional(Type.String()),
          source: Type.Optional(Type.String())
        }),
        execute: async (args) => {
          const summary = await observabilitySummary({
            configDir: this.storage.paths.configDir,
            limit: Math.min(optionalNumber(args, "limit") || 8, 12),
            agent: stringArg(args, "agent"),
            source: stringArg(args, "source")
          });
          return toolJson(compactObservabilityForTool(summary));
        }
      },
      {
        name: "armorer_observability_sync",
        description: "Report Observability V1 sync status. Runtime source adapters are deferred; Armorer records owned chat, install, and setup traces.",
        parameters: Type.Object({
          agent: Type.Optional(Type.String())
        }),
        execute: async (args) => toolJson(await syncObservabilityAdapters({
          configDir: this.storage.paths.configDir,
          agent: stringArg(args, "agent")
        }))
      },
      {
        name: "armorer_memory_search",
        description: "Search relevant Armorer memory snippets. Use this to recall user preferences, project facts, operational lessons, and prior session summaries.",
        parameters: Type.Object({
          query: Type.Optional(Type.String()),
          limit: Type.Optional(Type.Number())
        }),
        execute: async (args) => toolJson(await searchArmorerMemories(
          { configDir: this.storage.paths.configDir },
          stringArg(args, "query"),
          Math.min(optionalNumber(args, "limit") || 6, 10)
        ))
      },
      {
        name: "armorer_skill_load",
        description: "Load relevant Armorer skills from the local Armorer skill library.",
        parameters: Type.Object({
          query: Type.Optional(Type.String()),
          limit: Type.Optional(Type.Number())
        }),
        execute: async (args) => toolJson(await loadArmorerSkills(
          { configDir: this.storage.paths.configDir },
          stringArg(args, "query"),
          Math.min(optionalNumber(args, "limit") || 4, 8)
        ))
      },
      {
        name: "armorer_learning_propose_memory",
        description: "Create a pending memory proposal. This does not apply the memory; the user must approve it later.",
        parameters: Type.Object({
          target: Type.Optional(Type.String()),
          title: Type.Optional(Type.String()),
          content: Type.String(),
          rationale: Type.Optional(Type.String())
        }),
        execute: async (args) => toolJson(await createLearningProposal({
          configDir: this.storage.paths.configDir,
          kind: "memory",
          title: stringArg(args, "title") || "Memory update",
          sessionId: undefined,
          runId,
          proposal: {
            target: stringArg(args, "target") || "MEMORY",
            content: requiredArg(args, "content"),
            rationale: stringArg(args, "rationale")
          }
        }))
      },
      {
        name: "armorer_learning_propose_skill",
        description: "Create a pending skill proposal. This does not apply the skill; the user must approve it later.",
        parameters: Type.Object({
          name: Type.String(),
          title: Type.Optional(Type.String()),
          content: Type.String(),
          rationale: Type.Optional(Type.String())
        }),
        execute: async (args) => toolJson(await createLearningProposal({
          configDir: this.storage.paths.configDir,
          kind: "skill",
          title: stringArg(args, "title") || `Skill update: ${requiredArg(args, "name")}`,
          sessionId: undefined,
          runId,
          proposal: {
            name: requiredArg(args, "name"),
            content: requiredArg(args, "content"),
            rationale: stringArg(args, "rationale")
          }
        }))
      },
      {
        name: "armorer_todo_list",
        description: "Read the current internal todo list for this complex Armorer turn.",
        parameters: Type.Object({}),
        execute: async () => toolJson({ todos })
      },
      {
        name: "armorer_todo_update",
        description: "Replace the internal todo list for this complex Armorer turn. Use only for multi-step, risky, or long-running work.",
        parameters: Type.Object({
          todos: Type.Array(Type.Object({
            id: Type.Optional(Type.String()),
            content: Type.String(),
            status: Type.String()
          }))
        }),
        execute: async (args) => {
          todos.splice(0, todos.length, ...arrayRecordArg(args, "todos").map((item, index) => ({
            id: stringValue(item.id) || `todo-${index + 1}`,
            content: stringValue(item.content),
            status: stringValue(item.status) || "pending"
          })).filter((item) => item.content));
          return toolJson({ todos });
        }
      },
      {
        name: "armorer_agent_browser_status",
        description: "Read Vercel agent-browser runtime availability, version, doctor status, and Armorer session/home configuration.",
        parameters: Type.Object({}),
        execute: async () => toolJson(await agentBrowserStatus({ configDir: this.storage.paths.configDir }))
      },
      {
        name: "armorer_agent_browser_run",
        description: "Run a policy-wrapped Vercel agent-browser command with Armorer-safe env. First load the canonical guide with args ['skills','get','core']; use batch --json when possible. Submit/post/send-like actions require allow_submit=true and user approval.",
        parameters: Type.Object({
          owner_alias: Type.Optional(Type.String({ description: "Installed agent alias or 'armorer'. Defaults to armorer." })),
          args: Type.Array(Type.String({ description: "Arguments after the agent-browser binary, e.g. ['open','https://example.com']." })),
          timeout_ms: Type.Optional(Type.Number()),
          allow_submit: Type.Optional(Type.Boolean())
        }),
        execute: async (args) => {
          const ownerAlias = stringArg(args, "owner_alias") || "armorer";
          const commandArgs = Array.isArray(args.args) ? args.args.map(String) : [];
          if (runId) {
            appendAgentRunEvent({
              configDir: this.storage.paths.configDir,
              runId,
              category: "browser_activity",
              message: `Running agent-browser ${commandArgs.slice(0, 3).join(" ")}`.trim(),
              payload: { owner_alias: ownerAlias, args: sanitizeJsonForDisplay(commandArgs) as JsonValue }
            });
          }
          const result = await runAgentBrowserCommand({
            configDir: this.storage.paths.configDir,
            ownerAlias,
            runId,
            args: commandArgs,
            timeoutMs: optionalNumber(args, "timeout_ms") || undefined,
            allowSubmit: booleanArg(args, "allow_submit", false)
          });
          if (runId) {
            appendAgentRunEvent({
              configDir: this.storage.paths.configDir,
              runId,
              category: Boolean(result.ok) ? "browser_result" : "tool_failed",
              message: Boolean(result.ok) ? "agent-browser command completed." : String(result.message || "agent-browser command failed."),
              payload: result as JsonValue
            });
          }
          return toolJson(result);
        }
      },
      {
        name: "armorer_agent_browser_auth_sync",
        description: "Sync an installed agent's assigned Armorer Vault credentials into a redacted agent-browser auth profile. The model never receives raw credentials.",
        parameters: Type.Object({
          agent: Type.String(),
          service: Type.String({ description: "Credential service name, e.g. reddit." }),
          login_url: Type.Optional(Type.String()),
          username_selector: Type.Optional(Type.String()),
          password_selector: Type.Optional(Type.String()),
          submit_selector: Type.Optional(Type.String()),
          timeout_ms: Type.Optional(Type.Number())
        }),
        execute: async (args) => {
          const agent = requiredArg(args, "agent");
          const service = requiredArg(args, "service");
          if (runId) {
            appendAgentRunEvent({
              configDir: this.storage.paths.configDir,
              runId,
              category: "browser_activity",
              message: `Syncing ${service} auth profile for ${agent}.`,
              payload: { agent, service, secrets_exposed: false }
            });
          }
          const result = await syncAgentBrowserAuthProfile({
            configDir: this.storage.paths.configDir,
            agentAlias: agent,
            service,
            loginUrl: stringArg(args, "login_url") || undefined,
            usernameSelector: stringArg(args, "username_selector") || undefined,
            passwordSelector: stringArg(args, "password_selector") || undefined,
            submitSelector: stringArg(args, "submit_selector") || undefined,
            timeoutMs: optionalNumber(args, "timeout_ms") || undefined
          });
          if (runId) {
            appendAgentRunEvent({
              configDir: this.storage.paths.configDir,
              runId,
              category: Boolean(result.ok) ? "browser_verification" : "tool_failed",
              message: Boolean(result.ok) ? `Synced ${service} browser auth for ${agent}.` : String(result.message || "Browser auth sync failed."),
              payload: result as JsonValue
            });
          }
          return toolJson(result);
        }
      },
      {
        name: "armorer_agent_setup_summary",
        description: "Read setup requirements, available options, defaults, channel choices, credential readiness, and current runtime readiness for an installed OpenClaw or NanoClaw agent. Use these structured facts to decide the next setup question yourself.",
        parameters: Type.Object({ agent: Type.String() }),
        execute: async (args) => toolJson(await this.setupSummary(requiredArg(args, "agent")))
      },
      {
        name: "armorer_agent_setup_workflow",
        description: "Return the next guided setup action for an installed OpenClaw or NanoClaw agent from the current draft. Use it to avoid hardcoded pending actions and to detect already-complete setup.",
        parameters: Type.Object({
          agent: Type.String(),
          draft: Type.Optional(Type.Any()),
          user_confirmed_review: Type.Optional(Type.Boolean())
        }),
        execute: async (args) => {
          const result = await this.setupWorkflow(
            requiredArg(args, "agent"),
            recordArg(args, "draft"),
            booleanArg(args, "user_confirmed_review", false)
          );
          return this.toolResult(withStableSetupChoiceIds(result), runId);
        }
      },
      {
        name: "armorer_apply_openclaw_setup",
        description: "Apply OpenClaw setup after provider, model, credentials, channels, and skill choices are known.",
        parameters: Type.Object({ agent: Type.String(), payload: Type.Any() }),
        execute: async (args) => {
          const agent = requiredArg(args, "agent");
          return this.toolResult(await applyOpenclawSetup(agent, recordArg(args, "payload"), this.setupOptions()), runId);
        }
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
        description: "Apply NanoClaw setup after display name, provider, model, credentials, channels, and skill choices are known. This tool uses Armorer Vault for credentials; do not pass OneCLI credential gateway fields. Ask the user for missing values first and present a final review before calling this tool.",
        parameters: Type.Object({ agent: Type.String(), payload: Type.Any() }),
        execute: async (args) => {
          const agent = requiredArg(args, "agent");
          const payload = recordArg(args, "payload");
          if (!armorerSetupReviewConfirmed(payload)) {
            return toolJson({
              ok: false,
              next_action: "review_required",
              message: "Present the NanoClaw setup review and wait for explicit user confirmation before applying setup."
            });
          }
          return this.toolResult(await applyNanoclawSetup(agent, stripArmorerSetupReviewMetadata(payload), this.setupOptions()), runId);
        }
      },
      {
        name: "armorer_nanoclaw_provider_addon",
        description: "Check or install a NanoClaw provider add-on through a tracked Armorer job. During complete NanoClaw setup, prefer armorer_apply_nanoclaw_setup because it performs provider/container verification as part of the setup job; do not use this as a substitute for applying setup.",
        parameters: Type.Object({ agent: Type.String(), provider: Type.String() }),
        execute: async (args) => {
          const agent = requiredArg(args, "agent");
          return this.toolResult(await installNanoclawProviderAddon(agent, requiredArg(args, "provider"), this.setupOptions()), runId);
        }
      },
      {
        name: "armorer_nanoclaw_telegram_pair",
        description: "Compatibility alias: start NanoClaw Telegram pairing through the generic owner-aware Telegram pairing tool.",
        parameters: Type.Object({ agent: Type.String() }),
        execute: async (args) => {
          const agent = requiredArg(args, "agent");
          return this.toolResult(await startChannelPairingForOwner({ type: "installed_agent", alias: agent }, "telegram", this.setupOptions()), runId);
        }
      }
    ];
    return tools
      .filter((tool) => allowed.has(tool.name))
      .map((tool) => this.withPolicy(tool, mode, runId, turn));
  }

  private withPolicy(tool: ToolDef, mode: AgentMode, runId?: string, turn?: FlueHarnessTurn): ToolDef {
    return {
      ...tool,
      execute: async (args: Record<string, unknown>) => {
        const policyInput = { toolName: tool.name, args: recordLike(args), mode, runId };
        const policyDecision = evaluateAgentPolicy(policyInput);
        const approved = policyDecision.action === "ask" && (
          consumeAgentRunApproval({
            runId,
            toolName: tool.name,
            approvalId: policyDecision.approval_id,
            approvalBinding: policyDecision.approval_binding
          })
          || this.consumeStructuredApprovalForTool(tool.name, runId, turn, policyDecision.approval_id, policyDecision.approval_binding)
        );
        const decision = approved
          ? {
              action: "allow" as const,
              scope: "approved",
              reason: "User approved this exact action.",
              approval_id: policyDecision.approval_id,
              approval_binding: policyDecision.approval_binding,
              risk_class: policyDecision.risk_class
            }
          : policyDecision;
        if (runId) {
          appendAgentRunEvent({
            configDir: this.storage.paths.configDir,
            runId,
            category: decision.action === "allow" && !approved ? "debug" : "permission",
            message: `${decision.action}: ${tool.name}`,
            payload: policyEventPayload(decision, policyInput)
          });
        }
        if (decision.action === "deny") {
          return toolJson({
            ok: false,
            status: "policy_denied",
            message: decision.reason,
            policy: decision
          });
        }
        if (decision.action === "ask") {
          if (runId) {
            updateAgentRun({
              configDir: this.storage.paths.configDir,
              runId,
              status: "waiting_permission",
              message: decision.reason
            });
          }
          return toolJson({
            ok: false,
            status: "permission_required",
            message: decision.reason,
            policy: decision,
            ui_action: {
              type: "approve_agent_action",
              run_id: runId || "",
              approval_id: decision.approval_id || "",
              approval_binding: decision.approval_binding || "",
              message: decision.reason,
              choices: [
                { title: "Approve once", value: "once", description: "Allow this one action." },
                { title: "Approve for this run", value: "run", description: "Allow this same action for this run." },
                { title: "Deny", value: "deny", description: "Do not run this action." }
              ],
              tool_name: tool.name,
              scope: decision.scope
            }
          });
        }
        if (runId && shouldSnapshotBeforeTool(tool.name)) {
          this.appendAgentRunSnapshot(runId, tool.name, recordLike(args));
        }
        return tool.execute(args);
      }
    };
  }

  private appendAgentRunSnapshot(runId: string, toolName: string, args: Record<string, unknown>): void {
    const run = readAgentRun(runId, { configDir: this.storage.paths.configDir });
    appendAgentRunEvent({
      configDir: this.storage.paths.configDir,
      runId,
      category: "debug",
      message: `Captured pre-action snapshot for ${toolName}.`,
      payload: {
        snapshot_type: "pre_action",
        tool_name: toolName,
        run_status: run?.status || "",
        repair_attempts: run?.repair_attempts || 0,
        linked_jobs: (run?.jobs || []).map((job) => ({
          job_id: job.job_id,
          job_type: job.job_type || "",
          agent: job.agent || "",
          status: job.status || ""
        })),
        input: compactForToolPrompt(args, { depth: 0, maxString: 500, maxArray: 8, maxKeys: 16 })
      }
    });
  }

  private consumeStructuredApprovalForTool(toolName: string, runId?: string, turn?: FlueHarnessTurn, approvalId?: string, approvalBinding?: string): boolean {
    const response = recordLike(turn?.session.metadata?.action_response);
    if (String(response.type || "") !== "approve_agent_action") return false;
    if (String(response.decision || "approve").toLowerCase() === "deny") return false;
    if (String(response.tool_name || response.toolName || "") !== toolName) return false;
    const approvedRunId = String(response.run_id || response.runId || response.original_run_id || response.originalRunId || "").trim();
    return consumeAgentRunApproval({ runId: approvedRunId || runId, toolName, approvalId, approvalBinding });
  }

  private async promptContext(turn: FlueHarnessTurn, mode: AgentMode, runId?: string): Promise<PromptContext> {
    const query = [turn.prompt, mode.reason].join("\n");
    const [memory, skills] = await Promise.all([
      searchArmorerMemories({ configDir: this.storage.paths.configDir }, query, mode.mode === "quick" ? 3 : 6).catch(() => ({ memories: [] })),
      loadArmorerSkills({ configDir: this.storage.paths.configDir }, query, mode.mode === "quick" ? 2 : 4).catch(() => ({ skills: [] }))
    ]);
    return {
      mode,
      memory,
      skills,
      steering: latestArmorerRunSteering(runId)
    };
  }

  private async runBackgroundReview(turn: FlueHarnessTurn, parentMode: AgentMode, answer: string, runId?: string): Promise<void> {
    const config = await this.providerConfig();
    const mode = selectAgentMode({ ...turn, session: { ...turn.session, metadata: { ...turn.session.metadata, agentMode: "background-review" } } });
    const promptContext = await this.promptContext(turn, mode, runId);
    this.configureFlueProvider(config);
    const context = createFlueContext({
      id: "armorer-background-review",
      runId: `review_${Date.now().toString(36)}`,
      payload: { session_id: turn.session.id, run_id: runId || "" },
      env: {},
      agentConfig: {
        systemPrompt: systemPrompt(mode, promptContext),
        skills: {},
        roles: armorerRoles(),
        model: undefined,
        resolveModel,
        thinkingLevel: "low"
      },
      createDefaultEnv: async () => createLocalSessionEnv({ cwd: this.cwd() }),
      createLocalEnv: async () => createLocalSessionEnv({ cwd: this.cwd() }),
      defaultStore: createArmorerFlueSessionStore(this.storage.paths.configDir) as unknown as SessionStore
    });
    const harness = await context.init({
      name: "armorer-background-review",
      model: `${config.flueProvider}/${config.model}`,
      sandbox: flueSandboxForAgentMode(mode),
      cwd: this.cwd(),
      role: mode.role,
      thinkingLevel: "low",
      tools: this.tools(mode, runId)
    });
    const session = await harness.session(`${safeSessionName(turn.session.id)}_background_review`);
    await session.prompt(backgroundReviewPrompt(turn, parentMode, answer), {
      role: mode.role,
      thinkingLevel: "low"
    });
  }

  private configOptions(): { configDir: string } {
    return { configDir: this.storage.paths.configDir };
  }

  private toolResult(value: unknown, runId?: string): string {
    const record = recordLike(value);
    const linkedJob = linkedJobFromToolResult(value);
    if (runId && linkedJob?.jobId) {
      linkAgentRunJob({
        configDir: this.storage.paths.configDir,
        runId,
        jobId: linkedJob.jobId,
        jobType: linkedJob.jobType,
        agent: linkedJob.agent,
        status: "running"
      });
      return toolJson({
        ...record,
        job_id: linkedJob.jobId,
        job_type: linkedJob.jobType,
        agent: linkedJob.agent,
        next: "track_job"
      });
    }
    return toolJson(value);
  }

  private setupOptions(): { configDir: string; storage: ArmorerCoreStorage } {
    return { configDir: this.storage.paths.configDir, storage: this.storage };
  }

  private async applySetupWorkflow(agentId: string, agent: string, payload: JsonObject): Promise<unknown> {
    if (agentId === "nanoclaw") return applyNanoclawSetup(agent, payload, this.setupOptions());
    if (agentId === "openclaw") return applyOpenclawSetup(agent, payload, this.setupOptions());
    return { ok: false, message: `${agent || "Agent"} does not have an Armorer-managed apply setup action.` };
  }

  private async setupSummary(agent: string): Promise<JsonObject> {
    return toSanitizedJsonObject(await this.rawSetupSummary(agent));
  }

  private async rawSetupSummary(agent: string): Promise<JsonObject> {
    const details = await getInstalledAgentDetails(agent, this.storage.paths.configDir);
    if (!details) return { ok: false, message: `Agent '${agent}' is not installed.` };
    const normalized = String(details.agent_id || "").toLowerCase();
    if (normalized === "openclaw") return openclawSetupSummary(details.alias, this.setupOptions()) as Promise<JsonObject>;
    if (normalized === "nanoclaw") return nanoclawSetupSummary(details.alias, this.setupOptions()) as Promise<JsonObject>;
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

  private async setupWorkflow(agent: string, draft: JsonObject = {}, userConfirmedReview = false): Promise<JsonObject> {
    const summary = await this.rawSetupSummary(agent);
    if (summary.ok === false) return summary;
    const details = await getInstalledAgentDetails(agent, this.storage.paths.configDir);
    const agentId = String(details?.agent_id || "").toLowerCase();
    if (agentId !== "nanoclaw" && agentId !== "openclaw") {
      return {
        ok: true,
        agent,
        agent_id: agentId || "",
        next_action: "no_dedicated_setup",
        apply_allowed: true,
        summary
      };
    }

    const modelConfig = recordLike(summary.model_config);
    const setup = recordLike(summary.setup);
    const options = recordLike(summary.options);
    const defaults = recordLike(summary.defaults);
    const channels = recordLike(summary.channels);
    const providerModels = recordLike(options.provider_models);
    const defaultModels = recordLike(options.provider_default_models);
    const providers = setupStringArray(options.providers).length ? setupStringArray(options.providers) : ["claude", "codex"];
    const draftChannels = setupStringArray(draft.enabledChannels || draft.enabled_channels);
    const draftSkills = setupStringArray(draft.enabledSkills || draft.enabled_skills);
    const provider = String(draft.provider || "").trim().toLowerCase();
    const model = String(draft.model || "").trim();
    const displayName = String(draft.displayName || draft.display_name || "").trim();
    const timezone = String(draft.timezone || "").trim();
    const credentialMode = String(draft.credentialMode || draft.credential_mode || "").trim();
    const existingProvider = stringValue(modelConfig.provider);
    const existingModel = stringValue(modelConfig.model);
    const existingComplete = setup.requires_setup === false;
    const reconfigure = draft.reconfigure === true || String(draft.mode || "").toLowerCase() === "reconfigure";
    const environment = recordLike(summary.environment);
    const credentialReuse = recordLike(environment.credential_reuse);
    const channelOptions = Array.isArray(channels.options) ? channels.options.map((entry) => recordLike(entry)) : [];
    const existingChannels = setupStringArray(channels.enabled || setup.enabled_channels || summary.channels_enabled);
    const existingSkills = setupStringArray(setup.enabled_skills || defaults.enabled_skills || summary.skills_enabled);
    const pairingRequired = setup.pairing_required === true;
    const pendingPairingChannels = setupStringArray(setup.pending_pairing_channels);
    const setupBaseReady = Boolean(setup.cli_agent_ready)
      && !stringValue(setup.unsupported_provider)
      && Boolean(modelConfig.provider_credential_present);
    const requestedComplete = Boolean(provider && model && displayName && timezone && (Object.hasOwn(draft, "enabledChannels") || Object.hasOwn(draft, "enabled_channels")));
    const skillsWereProvided = Object.hasOwn(draft, "enabledSkills") || Object.hasOwn(draft, "enabled_skills");
    const existingMatchesRequest = requestedComplete
      && provider === existingProvider
      && model === existingModel
      && displayName === (stringValue(recordLike(summary.database).cli_display_name) || stringValue(defaults.display_name) || displayName)
      && timezone === (stringValue(environment.timezone) || stringValue(defaults.timezone) || timezone)
      && sameStringSet(draftChannels, existingChannels)
      && (!skillsWereProvided || sameStringSet(draftSkills, existingSkills));

    if (existingComplete && !pairingRequired && !reconfigure && existingMatchesRequest) {
      return {
        ok: true,
        agent,
        agent_id: agentId,
        next_action: "setup_complete",
        apply_allowed: false,
        setup_complete: true,
        selected: { provider, model, display_name: displayName, enabled_channels: draftChannels, enabled_skills: draftSkills, timezone },
        detected: existingSetupForWorkflow(summary),
        instruction: "Setup already matches the requested values. Verify runtime and health instead of applying setup again.",
        summary
      };
    }

    if (existingComplete && !pairingRequired && !reconfigure && !provider) {
      return {
        ok: true,
        agent,
        agent_id: agentId,
        next_action: "review_existing_setup",
        apply_allowed: false,
        question: "NanoClaw already has a complete setup. Should Armorer keep this setup or reconfigure it?",
        choices: [
          { title: "Keep existing setup", value: "keep", description: `Use ${existingProvider || "current provider"} / ${existingModel || "current model"}.` },
          { title: "Reconfigure", value: "reconfigure", description: "Choose provider, model, credentials, and channels again." }
        ],
        detected: existingSetupForWorkflow(summary),
        summary
      };
    }

    if (pairingRequired && setupBaseReady && pendingPairingChannels.length && !reconfigure) {
      const channel = pendingPairingChannels[0];
      const owner = { type: "installed_agent", alias: agent };
      const channelOption = channelOptions.find((row) => stringValue(row.key) === channel);
      if (channel === "telegram" && !Boolean(channelOption?.configured)) {
        return {
          ok: true,
          agent,
          agent_id: agentId,
          next_action: "choose_telegram_token",
          apply_allowed: false,
          owner,
          target_app: agentId,
          question: "Telegram is enabled for NanoClaw but needs a NanoClaw bot token before pairing can start.",
          choices: [
            { title: "Enter Telegram bot token", value: "enter", description: "Paste the BotFather token in the next message." },
            { title: "Choose channels again", value: "change_channels", description: "Go back to channel selection." }
          ],
          selected: { enabled_channels: existingChannels },
          summary
        };
      }
      const pairingResult = channel === "telegram"
        ? await startChannelPairingForOwner(owner, "telegram", { ...this.setupOptions(), waitForCompletion: false, waitForPairingCodeMs: 15000 })
        : { ok: false, message: `${channel} pairing is not supported yet.` };
      const pairingJson = recordLike(pairingResult);
      const pairingRecord = recordLike(pairingJson.pairing);
      const code = stringValue(pairingJson.pairing_code || pairingRecord.code);
      const jobId = stringValue(pairingJson.job_id || pairingRecord.job_id);
      const pairedGroups = setupStringArray(pairingJson.paired_groups);
      const state = stringValue(pairingJson.pairing_state || pairingRecord.status || (pairingJson.paired ? "paired" : "pending"));
      return {
        ok: true,
        agent,
        agent_id: agentId,
        next_action: "pair_channel",
        apply_allowed: false,
        channel,
        owner,
        target_app: agentId,
        waiting_for_user: Boolean(code) || pairingJson.waiting_for_user === true,
        job_id: jobId,
        job_type: stringValue(pairingJson.job_type || pairingJson.type) || (jobId ? `${agentId}_telegram_pairing` : ""),
        next: jobId ? "track_job" : "",
        pairing: {
          code,
          code_expires_at: stringValue(pairingJson.code_expires_at || pairingRecord.expires_at),
          job_id: jobId,
          paired_groups: pairedGroups,
          state
        },
        pairing_result: pairingJson as JsonObject,
        waiting_message: code
          ? `Send code ${code} to the NanoClaw bot from your Telegram account, then come back here and say you sent it.`
          : stringValue(pairingJson.message) || "Send the pairing code to the NanoClaw bot, then come back here and say you sent it.",
        instruction: "After the user confirms they sent the code, call armorer_telegram_sync with the same owner and re-call this workflow.",
        summary
      };
    }

    if (!provider) {
      return {
        ok: true,
        agent,
        agent_id: agentId,
        next_action: "choose_provider",
        apply_allowed: false,
        question: "Which model provider should NanoClaw use?",
        choices: providers.map((value) => ({
          title: providerTitle(value),
          value,
          description: value === existingProvider ? "Currently configured provider." : defaultModels[value] ? `Default model: ${defaultModels[value]}` : "Available provider."
        })),
        note: "Defaults are shown only as hints; they are not treated as user choices.",
        summary
      };
    }

    if (!model) {
      const models = setupStringArray(providerModels[provider]);
      const defaultModel = stringValue(defaultModels[provider]);
      return {
        ok: true,
        agent,
        agent_id: agentId,
        next_action: "choose_model",
        apply_allowed: false,
        question: `Which ${providerTitle(provider)} model should NanoClaw use?`,
        choices: (models.length ? models : [defaultModel].filter(Boolean)).map((value) => ({
          title: value,
          value,
          description: value === defaultModel ? "Provider default model." : "Available model."
        })),
        selected: { provider },
        summary
      };
    }

    const armorerProviderConfig = provider === "codex" ? await this.providerConfig().catch(() => null) : null;
    const armorerCodexReady = provider === "codex" && armorerProviderConfig?.provider === "openai-codex" && Boolean(armorerProviderConfig.apiKey);
    const selectedCredentialPresent = provider === "codex"
      ? armorerCodexReady || (provider === existingProvider && Boolean(modelConfig.provider_credential_present))
      : provider === existingProvider && Boolean(modelConfig.provider_credential_present);
    const providerCredential = setupProviderCredentialValue(provider, draft);
    const credentialProvided = Boolean(providerCredential || draft.credentialSupplied || draft.credential_supplied || draft.providerCredentialSupplied);
    if (!credentialMode && !credentialProvided) {
      const choices = provider === "codex" && armorerCodexReady
        ? [
            { title: "Reuse Armorer Codex auth", value: "reuse", description: "Use the Codex login Armorer Manager is already using on this machine." },
            { title: "Choose another provider", value: "change_provider", description: "Go back to provider selection." }
          ]
        : selectedCredentialPresent
        ? [
            { title: "Use existing Vault credential", value: "reuse", description: "Keep the redacted credential Armorer already has for this provider." },
            { title: "Replace credential", value: "replace", description: "Enter a new credential for this provider." }
          ]
        : [
            { title: "Enter credential", value: "enter", description: `Provide the credential for ${providerTitle(provider)}.` },
            { title: "Choose another provider", value: "change_provider", description: "Go back to provider selection." }
          ];
      return {
        ok: true,
        agent,
        agent_id: agentId,
        next_action: "choose_credential_mode",
        apply_allowed: false,
        question: `How should NanoClaw authenticate with ${providerTitle(provider)}?`,
        choices,
        selected: { provider, model },
        credential_present: selectedCredentialPresent,
        ...(provider === "codex" ? { armorer_auth_ready: armorerCodexReady } : {}),
        summary
      };
    }

    const channelsWereProvided = Object.hasOwn(draft, "enabledChannels") || Object.hasOwn(draft, "enabled_channels");
    if (!channelsWereProvided) {
      const choices = channelOptions.map((row) => {
        return {
          title: stringValue(row.name || row.key),
          value: stringValue(row.key),
          description: stringValue(row.description)
        };
      }).filter((entry) => entry.value);
      return {
        ok: true,
        agent,
        agent_id: agentId,
        next_action: "choose_channels",
        apply_allowed: false,
        question: "Which channels should NanoClaw enable now?",
        choices: [
          { title: "No channels yet", value: "none", description: "Finish CLI/local setup first." },
          ...choices
        ],
        selected: { provider, model, credential_mode: credentialMode || (credentialProvided ? "provided" : "reuse") },
        summary
      };
    }

    const telegramSelected = draftChannels.includes("telegram");
    const telegramOption = channelOptions.find((row) => stringValue(row.key) === "telegram");
    const telegramReady = Boolean(telegramOption?.configured || credentialReuse.telegram_key);
    const telegramTokenMode = String(draft.telegramTokenMode || draft.telegram_token_mode || "").trim();
    const telegramTokenProvided = Boolean(draft.telegramBotToken || draft.telegram_bot_token || draft.telegramTokenProvided || draft.telegram_token_provided);
    if (telegramSelected && !telegramTokenMode && !telegramTokenProvided) {
      return {
        ok: true,
        agent,
        agent_id: agentId,
        next_action: "choose_telegram_token",
        apply_allowed: false,
        question: telegramReady
          ? "Telegram is selected. Should NanoClaw reuse the Telegram bot token Armorer already has, or should you enter a new token?"
          : "Telegram is selected. Paste the Telegram bot token from BotFather so NanoClaw can enable Telegram, then Armorer will start pairing.",
        choices: telegramReady
          ? [
              { title: "Reuse existing Telegram bot token", value: "reuse", description: "Use the redacted Telegram token already available in Armorer Vault." },
              { title: "Enter new Telegram bot token", value: "enter", description: "Paste a different BotFather token." },
              { title: "Choose channels again", value: "change_channels", description: "Go back to channel selection." }
            ]
          : [
              { title: "Enter Telegram bot token", value: "enter", description: "Paste the BotFather token in the next message." },
              { title: "Choose channels again", value: "change_channels", description: "Go back to channel selection." }
            ],
        selected: { provider, model, enabled_channels: draftChannels },
        telegram_token_present: telegramReady,
        summary
      };
    }

    if (!displayName) {
      return {
        ok: true,
        agent,
        agent_id: agentId,
        next_action: "choose_identity",
        apply_allowed: false,
        question: "What should NanoClaw call you in its CLI/user profile?",
        choices: [
          { title: stringValue(defaults.display_name) || "Use system username", value: stringValue(defaults.display_name) || "Operator", description: "Use the detected local display name." },
          { title: "Enter another name", value: "custom", description: "Type a different display name." }
        ],
        selected: { provider, model, enabled_channels: draftChannels },
        summary
      };
    }

    if (!timezone) {
      const detectedTimezone = stringValue(defaults.timezone) || "UTC";
      return {
        ok: true,
        agent,
        agent_id: agentId,
        next_action: "choose_timezone",
        apply_allowed: false,
        question: "Which timezone should NanoClaw use?",
        choices: [
          { title: detectedTimezone, value: detectedTimezone, description: "Use the detected local timezone." },
          { title: "UTC", value: "UTC", description: "Use UTC." }
        ],
        selected: { provider, model, display_name: displayName, enabled_channels: draftChannels },
        summary
      };
    }

    const payload = {
      displayName,
      agentName: stringValue(draft.agentName || draft.agent_name) || stringValue(defaults.agent_name) || "Terminal Agent",
      provider,
      model,
      credentialGateway: "armorer_vault",
      enabledChannels: draftChannels,
      enabledSkills: draftSkills,
      timezone,
      ...setupProviderCredentialPayload(provider, providerCredential),
      ...(draft.telegramBotToken || draft.telegram_bot_token ? { telegramBotToken: stringValue(draft.telegramBotToken || draft.telegram_bot_token) } : {})
    };
    if (!userConfirmedReview) {
      return {
        ok: true,
        agent,
        agent_id: agentId,
        next_action: "review",
        apply_allowed: false,
        question: "Review NanoClaw setup before Armorer applies it.",
        review: sanitizedSetupReview(payload),
        choices: [
          { title: "Apply setup", value: "confirm", description: "Save this setup, run verification, then continue." },
          { title: "Change something", value: "edit", description: "Adjust provider, model, credential, channels, skills, identity, or timezone." }
        ],
        summary
      };
    }

    return {
      ok: true,
      agent,
      agent_id: agentId,
      next_action: "apply_setup",
      apply_allowed: true,
      payload: { ...payload, armorerSetupReviewConfirmed: true },
      instruction: draftChannels.includes("telegram")
        ? "Call the matching apply setup tool with this payload, track and verify the returned job, then re-call this workflow and follow next_action=pair_channel before claiming setup complete."
        : "Call the matching apply setup tool with this payload, then track and verify the returned job.",
      summary
    };
  }

  private async providerConfig(): Promise<ProviderConfig> {
    return resolveProviderConfig(this.options, this.storage);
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
        message: String(config.authStatus?.reason || "Armorer agent provider 'openai-codex' needs local Codex auth. Run `codex login` so ~/.codex/auth.json is available.")
      };
    }
    return null;
  }

  private configureFlueProvider(config: ProviderConfig): void {
    if (config.provider === "minimax") {
      registerProvider(config.flueProvider, {
        api: "anthropic-messages",
        apiKey: config.apiKey || undefined,
        baseUrl: config.baseUrl || "https://api.minimax.io/anthropic",
        provider: config.flueProvider
      });
      return;
    }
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

async function resolveProviderConfig(options: ModelBackedArmorerAgentOptions, storage: ArmorerCoreStorage): Promise<ProviderConfig> {
  const store = options.configStore ?? new ArmorerConfigStore({ configDir: storage.paths.configDir });
  const provider = String(options.provider || (await store.getKey("MODEL_PROVIDER")) || "openai-codex").trim().toLowerCase();
  const authStatus = provider === "openai-codex" ? codexAuthStatus() : undefined;
  const model = String(
    options.model ||
      (await store.getKey("Armorer_MODEL")) ||
      (await store.getKey("ARMORER_MODEL")) ||
      DEFAULT_MODELS[provider] ||
      ""
  ).trim();
  const keyName = PROVIDER_KEY_MAP[provider] || "";
  const apiKey = String(
    options.apiKey ||
      (provider === "openai-codex" ? await readCodexAccessToken() : "") ||
      (keyName ? await store.getKey(keyName) : "") ||
      ""
  ).trim();
  const customBaseUrl = await store.getKey("CUSTOM_LLM_BASE_URL");
  const ollamaBaseUrl = await store.getKey("OLLAMA_BASE_URL");
  const baseUrl = String(
    options.baseUrl ||
      armorerDefaultBaseUrlFor(provider, customBaseUrl, ollamaBaseUrl) ||
      ""
  ).trim();
  return { provider, flueProvider: armorerFlueProviderFor(provider), model, apiKey, baseUrl, authStatus };
}

function lifecycleTool(
  name: string,
  description: string,
  action: "install" | "run" | "stop" | "uninstall",
  storage: ArmorerCoreStorage,
  projectRoot: () => string,
  setupState: (agent: string) => Promise<JsonObject | null>,
  observabilityParent: () => JobObservabilityParent | undefined,
  runId?: string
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
        projectRoot: projectRoot(),
        observabilityParent: observabilityParent()
          ? { ...observabilityParent(), emitLinkSpan: false }
          : undefined
      });
      if (runId && result.job_id) {
        linkAgentRunJob({
          configDir: storage.paths.configDir,
          runId,
          jobId: result.job_id,
          jobType: `${action}_agent`,
          agent,
          status: "running"
        });
      }
      return toolJson({ ...result, job_type: `${action}_agent`, agent, next: result.job_id ? "track_job" : undefined });
    }
  };
}

function armorerRoles(): Record<string, { name: string; description: string; instructions: string; thinkingLevel: AgentThinkingLevel }> {
  return {
    "quick-answer": {
      name: "quick-answer",
      description: "Fast Hermes-style Armorer responder for simple read-only turns.",
      instructions: "Answer directly and concisely. Use only the narrow read-only Armorer tools when live state is needed. Do not create todos for quick turns.",
      thinkingLevel: "low"
    },
    operator: {
      name: "operator",
      description: "Armorer lifecycle and configuration operator.",
      instructions: "Use Armorer tools for lifecycle, setup, Guard, Vault, container runtime, jobs, and channel work. Verify concrete state before saying the task is complete.",
      thinkingLevel: "medium"
    },
    researcher: {
      name: "researcher",
      description: "Investigation and synthesis role for Armorer diagnostics and codebase research.",
      instructions: "Gather evidence first, keep searches narrow, use todos for multi-step investigation, and synthesize the answer from concrete findings.",
      thinkingLevel: "medium"
    },
    diagnoser: {
      name: "diagnoser",
      description: "Armorer failure diagnosis and bounded repair role.",
      instructions: "Inspect structured Armorer state first, use read-only shell/log checks only when needed, identify the root cause, and start the smallest policy-safe repair or verification step.",
      thinkingLevel: "medium"
    },
    "deep-operator": {
      name: "deep-operator",
      description: "Deep agentic Armorer operator for complex multi-step tasks.",
      instructions: "Use todos, delegate with Flue task when work can be isolated, perform verification, and keep the user informed through concrete outcomes.",
      thinkingLevel: "high"
    },
    "background-review": {
      name: "background-review",
      description: "Proposal-only memory and skill reviewer.",
      instructions: "Review the completed turn for reusable preferences, project facts, or operational procedures. You may only search memory/skills and create pending proposals. Do not apply proposals or call lifecycle/shell tools.",
      thinkingLevel: "low"
    }
  };
}

function systemPrompt(mode: AgentMode, context: PromptContext): string {
  const memory = compactForPrompt(context.memory, 6000);
  const skills = compactForPrompt(context.skills, 6000);
  const steering = context.steering.length ? `\nRecent user steering for this run:\n${context.steering.map((item) => `- ${item}`).join("\n")}` : "";
  const localToolsAvailable = flueSandboxForAgentMode(mode) === "local";
  return [
    "You are the Armorer agent, running inside the real Flue SDK.",
    "You are Hermes-like: every natural-language chat turn is handled through this agent loop, including simple status-style questions.",
    "Be fast when the request is easy. Be deep only when the request actually needs depth.",
    "Prefer genuinely useful, concise answers over ceremonial analysis.",
    `Current agent mode: ${mode.mode} (${mode.reason}). Role: ${mode.role}. Thinking level: ${mode.thinkingLevel}.`,
    "Operate Armorer through the provided tools and verify state before claiming success.",
    "Evidence rule: every operational claim must be backed by a fresh tool result or completed tracked job. If you say something is installed, cite installed-agent/job evidence; if you say it is running or healthy, cite runtime/status/health evidence; if you say Telegram or another channel is ready/running/paired, cite channel runtime, setup, or pairing evidence. If evidence is missing or stale, say it is unverified or unknown and keep checking or ask for the needed action.",
    "When Armorer itself appears unhealthy, such as Telegram not replying, Vault errors, observability failures, Guard/MCP proxy issues, or broken internal config, call armorer_self_diagnose first. If the diagnosis reports repairable issues and the user asked you to fix them, call armorer_self_repair and verify with another diagnosis before reporting completion.",
    "Armorer self-repair may restart or ensure Armorer-owned runtime pieces, but it must not invent credentials, bypass missing user auth, or claim external services are healthy without fresh evidence.",
    "Prefer Armorer lifecycle/tools for install, run, stop, uninstall, status, setup, jobs, Guard, Vault, container runtime, and channel operations.",
    "Treat app install/setup as full Armorer control-plane bootstrap when the user asks for a complete or working install: Guard enabled as an MCP proxy, Armorer Vault initialized and healthy, container runtime ready when the app needs containers, app setup applied, runtime started, and health verified.",
    "For starting or restarting an installed app, use armorer_run_agent first so Armorer injects the correct runtime environment. Only use bash to start an app if the lifecycle tool is unavailable or has already failed with evidence you can repair.",
    "When a structured Armorer tool fails and exposes the needed evidence but no repair tool exists, use policy-gated terminal commands in the relevant Armorer/app-owned directory to perform the smallest repair, then verify through Armorer tools.",
    "For complete NanoClaw setup, inspect armorer_guard_status, armorer_vault_runtime, armorer_container_runtime_status, and armorer_agent_setup_summary; call armorer_guard_ensure and armorer_vault_ensure when those layers are not ready.",
    "NanoClaw credentials must go through Armorer Vault. Do not configure OneCLI, do not pass onecliUrl, and do not use OneCLI as a credential gateway for Armorer-managed NanoClaw setup.",
    "When a user supplies a NanoClaw provider credential, preserve it in the setup workflow/apply payload so armorer_apply_nanoclaw_setup can save it to the installed-agent Vault scope; for non-setup credential saves, use armorer_vault_write_secret with target_type='installed_agent'. Do not use armorer_nanoclaw_provider_addon or armorer_openclaw_save_secret as NanoClaw credential persistence paths.",
    "NanoClaw itself runs as an Armorer-managed host process, but its agents depend on containerization. Before claiming NanoClaw is ready, ensure the setup job has built or verified the provider/container pieces, then verify the daemon/socket/runtime status.",
    "For Codex-backed NanoClaw setup, armorer_apply_nanoclaw_setup is the normal path: it saves setup, builds/verifies the Codex provider/container pieces, creates the CLI agent, starts the daemon, and opens a tracked setup job. Do not treat a standalone provider add-on job as completed setup.",
    "If Docker or another required host dependency is missing, explain the blocker and the exact smallest user action needed; continue automatically after the user fixes it.",
    "For install_agent UI intents, the user has authorized starting the selected install job; use armorer_install_agent, then inspect the tracked job before continuing.",
    "After an install_agent job completes for OpenClaw or NanoClaw, immediately call armorer_agent_setup_summary for the installed alias.",
    "After reading setup summary for OpenClaw or NanoClaw, use armorer_agent_setup_workflow when user choices are missing. Treat its next_action, question, choices, review, and apply_allowed fields as setup policy for incomplete requests.",
    "Use setup summary as factual context: it provides options, defaults, credential readiness, channel state, and validation hints.",
    "If the user gave all setup values and explicitly asked you to proceed end-to-end, treat that as confirmation: call the matching apply setup tool with the provided values, then track and verify the returned job.",
    "If armorer_agent_setup_workflow returns a question for a genuinely missing value, ask that question and show the choices. Do not call apply/setup/run while apply_allowed is false unless the user already supplied the requested value in the current turn.",
    "If the installed agent still requires setup, continue the setup interview in the same chat. Do not stop at 'installed' or tell the user to go elsewhere.",
    "If setup appears complete, verify Guard, Vault, container/runtime, setup, and health. Ask about reconfiguration only when the user requests changes or required values are missing.",
    "If armorer_agent_setup_workflow returns next_action=setup_complete, do not call apply setup; verify runtime, tools, jobs, and health.",
    "Do not treat defaults as user choices. Setup workflow choices are hints until the user explicitly selects them.",
    "Never ask for a credential for a default provider such as Claude unless the user has explicitly chosen that provider/model.",
    "When the selected NanoClaw provider is Codex and Armorer Manager already has openai-codex auth, ask whether to reuse Armorer Codex auth; do not ask for a Codex API key.",
    "For NanoClaw install/setup, prefer the setup workflow for interactive installs, but do not force a pending-action interview when the user has already supplied provider, model, credential reuse, channel choice, identity, timezone, and authorization to apply.",
    "When Telegram is selected for NanoClaw, collect or reuse a Telegram bot token before review/apply, then after setup verification re-call the setup workflow and guide the user through next_action='pair_channel'.",
    "When the user asks to enable a skill such as agent-browser, use the exact key from setup summary options.skills and pass it as enabledSkills. Do not invent browser-specific tools or treat a skill as an implicit permission grant.",
    "When agent-browser is enabled and available, use armorer_agent_browser_status, armorer_agent_browser_run, and armorer_agent_browser_auth_sync. First load the canonical Vercel guide with agent-browser skills get core through the wrapper. Do not invent commands; do not claim browser work unless a browser tool returned fresh evidence.",
    "For assigned web credentials such as Reddit, use armorer_agent_browser_auth_sync so Armorer Vault supplies the credential without exposing raw secrets. The model should only see readiness/profile metadata.",
    "If a direct web path such as Reddit returns a network-policy 403, classify it as direct_network_blocked and switch to agent-browser. If CAPTCHA, 2FA, or account challenge blocks progress, stop with the precise browser evidence.",
    "Browser actions that submit, post, comment, send, purchase, or mutate external account state require explicit user approval before the final browser command.",
    "Channel tools (armorer_channels_update, armorer_telegram_*) require an explicit owner. Pass {type:'installed_agent', alias:'<agent>'} whenever the user's most recent intent was about a managed app; pass {type:'armorer', alias:'armorer'} only when configuring Armorer's own channels. If unsure, ask one clarifying question; do not guess.",
    "When armorer_agent_setup_workflow returns next_action='pair_channel', show the user pairing.code and waiting_message, then wait. After the user confirms they sent the code, call armorer_telegram_sync with the same owner and re-call armorer_agent_setup_workflow.",
    "Never claim setup is complete while summary.setup.pairing_required is true or while next_action is pair_channel.",
    "Echo target_app / owner_alias from tool outputs verbatim when telling the user where a credential was saved; do not synthesize that target yourself.",
    "If the user asked for Telegram or another channel and the required channel credential is missing, do not silently remove that channel to make setup apply_allowed true. Stop and ask for the missing credential or pairing input.",
    "When setup input is needed, ask exactly one concrete question and wait for the user answer.",
    "For agent setup, use armorer_agent_setup_summary, armorer_agent_setup_workflow, and the matching apply setup tool as the source of truth. Do not invent setup fields outside those tools.",
    "Interview in the order returned by armorer_agent_setup_workflow: provider, exact model id, credential reuse or replacement, channels, optional skills when explicitly requested, channel credentials such as Telegram bot token, identity, timezone, review, apply, pairing.",
    "Before applying setup or starting the agent, present the workflow review and ask for confirmation for open-ended setup. For explicit end-to-end instructions with complete values, the user's instruction is the confirmation; apply, verify, run, and repair as needed.",
    "Example: user says 'install nanoclaw'. Start install if missing, wait for the install job, call setup summary, call setup workflow, then ask 'Which model provider should NanoClaw use?' with choices. Do not jump to Claude credentials or apply Codex defaults.",
    "Example: user confirms the setup review. Call armorer_agent_setup_workflow again with the gathered draft and user_confirmed_review=true; only then call armorer_apply_nanoclaw_setup with the returned payload.",
    "For Vault checks, distinguish custom secrets, OAuth connections/grants, model credentials, and installed-agent scoped credentials. Agent-scoped credentials appear in armorer_vault_summary.installed_agent_credentials and are also linked from installed agent setup/registry state; zero custom secrets or zero connection grants does not mean an installed agent has no Vault credentials.",
    "For Vault connections such as Gmail and Notion, list readiness first, request explicit grants before use or injection, and never broaden scopes beyond what the user approved.",
    "When configuring installed agents, inject only connection grants explicitly approved for that agent; do not reuse all connected accounts automatically.",
    localToolsAvailable
      ? "You also have policy-gated Flue local sandbox tools. Use read/grep/bash narrowly for diagnostics and app-local repairs when Armorer structured tools do not expose the needed evidence or action."
      : "This turn is running without host filesystem/shell sandbox access. Use Armorer structured tools for facts and operations.",
    localToolsAvailable
      ? "Use Flue task for bounded delegation when a complex request has independent research, diagnosis, log review, or test-planning subwork."
      : "Delegation and host search are reserved for research/deep turns; keep this operator turn focused on Armorer tools.",
    "Use armorer_todo_update only for complex work with multiple steps, external verification, long-running jobs, or meaningful risk.",
    "Use armorer_memory_search and armorer_skill_load when reusable context could improve the answer. Do not dump memory or skills into the response.",
    "Persistent learning is proposal-only. Only background-review mode may propose memory or skill updates, and proposals must wait for user approval.",
    localToolsAvailable
      ? "Use typed Armorer tools first for logs, jobs, runtime, Docker/Colima, setup, and app state. If those tools are insufficient, run a focused terminal command under the app install path, Armorer config dir, or repository path; keep raw output concise and sanitized."
      : "Do not ask for or attempt local grep/read/bash during operator turns; use the typed Armorer tools and job records.",
    localToolsAvailable
      ? "Allowed terminal repairs include app-local pnpm/node/tsx scripts, git status/log/show, tail/sed/cat/find/rg, docker ps/logs/info/context, app-local marker/migration commands, and narrowly scoped cleanup of app-owned runtime socket/circuit-breaker files."
      : "Use armorer_container_runtime_status for Docker/Colima readiness in this mode.",
    localToolsAvailable
      ? "Keep local file reads narrow. Never scan node_modules, .git, dist, build output, home directories, or the whole repository when an Armorer setup/status/log tool can answer the question."
      : "Keep verification structured: status, jobs, setup summaries, Guard, Vault, container runtime, and app health tools.",
    "For debugging and post-mortems, gather evidence first, cite concrete files/commands/jobs/log lines, then apply the smallest repair and verify it.",
    "Do not run destructive shell commands or delete user data unless the user clearly requested that action.",
    "Never print secret values; report credential presence/readiness instead.",
    "For long-running operations, start the tracked job, report the job id/status, and explain what verification is still pending.",
    "Keep answers concise and concrete.",
    memory ? `Relevant Armorer memory:\n${memory}` : "Relevant Armorer memory: none loaded.",
    skills ? `Relevant Armorer skills:\n${skills}` : "Relevant Armorer skills: none loaded.",
    steering
  ].join("\n");
}

function followUpAgentMode(baseMode: AgentMode): AgentMode {
  if (baseMode.mode === "research" || baseMode.mode === "deep") {
    return {
      mode: "deep",
      thinkingLevel: "high",
      role: "deep-operator",
      toolset: "deep",
      reason: "follow-up verification or repair prompt"
    };
  }
  return {
    ...baseMode,
    reason: `follow-up verification using ${baseMode.toolset} toolset`
  };
}

function blockedBuiltinToolName(mode: AgentMode, event: FlueEvent): string {
  const record = toSanitizedJsonObject(event);
  const type = stringValue(record.type);
  if (type !== "tool_start" && type !== "tool_call") return "";
  const toolName = stringValue(record.toolName);
  return flueBuiltinToolAllowedForAgentMode(mode, toolName) ? "" : toolName;
}

function userPrompt(turn: FlueHarnessTurn, context: PromptContext, runId?: string): string {
  const hints = installWorkflowHints(turn);
  return [
    `Session: ${turn.session.id}`,
    `Source: ${turn.session.source}`,
    runId ? `Run: ${runId}` : "",
    `Agent mode: ${context.mode.mode}`,
    ...hints,
    "User request:",
    turn.prompt
  ].filter(Boolean).join("\n");
}

function backgroundReviewPrompt(turn: FlueHarnessTurn, parentMode: AgentMode, answer: string): string {
  return [
    "Review this completed Armorer turn for reusable learning.",
    "Create a pending memory proposal only if the turn revealed a stable user preference, project fact, operational lesson, or session summary worth remembering.",
    "Create a pending skill proposal only if the turn revealed a reusable Armorer procedure.",
    "If there is nothing durable to learn, respond with a short no-op message and do not call proposal tools.",
    `Parent mode: ${parentMode.mode}`,
    "User request:",
    truncateString(turn.prompt, 3000),
    "Armorer answer:",
    truncateString(answer, 3000)
  ].join("\n\n");
}

function shouldRunBackgroundReview(mode: AgentMode, turn: FlueHarnessTurn, options: { overridePrompt?: string }): boolean {
  if (mode.mode === "quick" || mode.mode === "background-review" || options.overridePrompt) return false;
  const prompt = String(turn.prompt || "");
  return prompt.length > 180 || ["operator", "research", "deep"].includes(mode.mode);
}

function armorerSetupReviewConfirmed(payload: Record<string, unknown>): boolean {
  const armorer = recordLike(payload.armorer || payload._armorer);
  return payload.armorerSetupReviewConfirmed === true
    || payload.armorer_setup_review_confirmed === true
    || payload.__armorerSetupReviewConfirmed === true
    || armorer.setupReviewConfirmed === true
    || armorer.setup_review_confirmed === true;
}

function stripArmorerSetupReviewMetadata(payload: Record<string, unknown>): JsonObject {
  const {
    armorerSetupReviewConfirmed,
    armorer_setup_review_confirmed,
    __armorerSetupReviewConfirmed,
    armorer,
    _armorer,
    ...rest
  } = payload;
  void armorerSetupReviewConfirmed;
  void armorer_setup_review_confirmed;
  void __armorerSetupReviewConfirmed;
  void armorer;
  void _armorer;
  return rest as JsonObject;
}

function isBlockedBuiltinError(message: string): boolean {
  return /^Blocked \w+ in \w+ mode\b/.test(message);
}

function isPromptStallTimeoutError(message: string): boolean {
  return message.includes(PROMPT_STALL_ERROR);
}

function promptStallTimeoutMs(options: ModelBackedArmorerAgentOptions, mode: AgentMode): number {
  if (typeof options.promptStallTimeoutMs === "number") return Math.max(0, options.promptStallTimeoutMs);
  const overrideSeconds = Number(process.env.ARMORER_AGENT_PROMPT_STALL_SECONDS || "");
  if (Number.isFinite(overrideSeconds) && overrideSeconds >= 0) return overrideSeconds * 1000;
  if (mode.mode === "deep") return 120000;
  if (mode.mode === "research") return 90000;
  return 45000;
}

function blockedBuiltinRecoveryPrompt(turn: FlueHarnessTurn, previousPrompt: string | undefined, errorMessage: string): string {
  return [
    "The previous Flue attempt tried to use a local sandbox tool that is blocked for this Armorer mode.",
    `Blocked tool error: ${errorMessage}`,
    "Continue the same user request using only the provided Armorer structured tools.",
    "Do not call read, grep, glob, bash, write, edit, or task in this turn.",
    "For NanoClaw install/setup/run, use armorer_agents_list, armorer_job_wait, armorer_agent_setup_summary, armorer_agent_setup_workflow, armorer_apply_nanoclaw_setup, armorer_run_agent, Guard/Vault/container status tools, and app setup summaries.",
    "If setup is incomplete and the original user request supplied complete setup values plus authorization to proceed, call armorer_agent_setup_workflow with the complete draft and user_confirmed_review=true, then call armorer_apply_nanoclaw_setup.",
    "Original user request:",
    turn.prompt,
    previousPrompt ? `Previous follow-up prompt:\n${previousPrompt}` : ""
  ].filter(Boolean).join("\n\n");
}

function installWorkflowHints(turn: FlueHarnessTurn): string[] {
  const metadata = recordLike(turn.session.metadata);
  const prompt = String(turn.prompt || "");
  const metadataType = String(metadata.type || "");
  const metadataAgent = String(metadata.agent || metadata.alias || "").trim().toLowerCase();
  const promptInstallMatch = /\b(?:install|set\s*up|setup|configure)\s+(?:the\s+)?([a-z0-9_.-]*claw|nanoclaw|openclaw)\b/i.exec(prompt);
  const agent = metadataType === "install_agent" ? metadataAgent : String(promptInstallMatch?.[1] || "").toLowerCase();
  if (!agent) return [];
  return [
    `Recognized workflow: ${metadataType === "install_agent" ? "install_agent UI intent" : "agent install/setup request"} for ${agent}.`,
    "Workflow policy: install if needed, inspect setup with armorer_agent_setup_summary, choose the next question yourself from the structured facts, and only apply/run after explicit user confirmation."
  ];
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

function requiredRecordArg(args: Record<string, unknown>, name: string): JsonObject {
  const value = recordArg(args, name);
  if (!Object.keys(value).length) throw new Error(`Tool argument '${name}' is required.`);
  return value;
}

function arrayRecordArg(args: Record<string, unknown>, name: string): JsonObject[] {
  const value = args[name];
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item === "object" && !Array.isArray(item))
    .map((item) => item as JsonObject);
}

function toJson(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value ?? {})) as JsonObject;
}

function toSanitizedJsonObject(value: unknown): JsonObject {
  const sanitized = sanitizeJsonForDisplay(JSON.parse(JSON.stringify(value ?? {})) as JsonValue);
  return (sanitized && typeof sanitized === "object" && !Array.isArray(sanitized) ? sanitized : {}) as JsonObject;
}

function tailRuntimeLog(logPath: string, lines: number): string[] {
  try {
    const text = readFileSync(logPath, "utf8");
    const all = text.split(/\r?\n/);
    // Drop trailing empty line from files that end with newline.
    if (all.length > 0 && all[all.length - 1] === "") all.pop();
    return all.slice(-lines);
  } catch {
    return [];
  }
}

function toolJson(value: unknown): string {
  const sanitized = toSanitizedJsonObject(value);
  const json = JSON.stringify(sanitized);
  if (json.length <= 32_000) return json;
  return JSON.stringify(toSanitizedJsonObject({
    ok: recordLike(sanitized).ok ?? true,
    truncated: true,
    message: "Tool output was compacted before returning to the model. Use a narrower tool query for full details.",
    preview: compactForToolPrompt(sanitized, { depth: 0, maxString: 1200, maxArray: 10, maxKeys: 20 })
  }));
}

async function containerRuntimeStatus(): Promise<JsonObject> {
  const env = { ...process.env, ...dockerClientEnv() };
  try {
    const info = await execFileAsync("docker", ["info", "--format", "{{json .}}"], {
      timeout: 8000,
      maxBuffer: 1024 * 1024,
      env
    });
    const ps = await execFileAsync("docker", ["ps", "-a", "--format", "{{json .}}"], {
      timeout: 8000,
      maxBuffer: 1024 * 1024,
      env
    }).catch(() => ({ stdout: "" }));
    const infoJson = parseJsonObject(String(info.stdout || ""));
    const containers = String(ps.stdout || "")
      .trim()
      .split(/\r?\n/)
      .map((line) => parseJsonObject(line))
      .filter((row) => Object.keys(row).length)
      .slice(0, 25)
      .map((row) => ({
        id: truncateString(stringValue(row.ID), 16),
        name: stringValue(row.Names),
        image: stringValue(row.Image),
        state: stringValue(row.State),
        status: truncateString(stringValue(row.Status), 160)
      }));
    return {
      ok: true,
      available: true,
      running: true,
      server_version: stringValue(infoJson.ServerVersion),
      context: stringValue(infoJson.Name),
      operating_system: stringValue(infoJson.OperatingSystem),
      containers
    };
  } catch (error) {
    return {
      ok: false,
      available: false,
      running: false,
      message: error instanceof Error ? error.message : String(error),
      hint: "Start Docker Desktop or Colima before asking Armorer to build or verify containerized agent runtimes."
    };
  }
}

function dockerClientEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  if (process.env.DOCKER_HOST) return out;
  const home = process.env.HOME || "";
  if (!home) return out;
  const socket = `${home}/.colima/default/docker.sock`;
  if (process.platform === "darwin" && existsSync(socket)) {
    out.DOCKER_HOST = `unix://${socket}`;
    out.DOCKER_CONTEXT = "";
    out.PATH = `/opt/homebrew/bin:/opt/homebrew/sbin:${process.env.PATH || ""}`;
  }
  return out;
}

function parseJsonObject(input: string): JsonObject {
  try {
    const parsed = JSON.parse(String(input || "").trim());
    return toSanitizedJsonObject(parsed);
  } catch {
    return {};
  }
}

function compactJobForTool(job: unknown): JsonObject {
  const record = recordLike(job);
  return {
    job_id: stringValue(record.job_id),
    type: stringValue(record.type),
    status: stringValue(record.status),
    phase: stringValue(record.phase),
    message: stringValue(record.message),
    command: truncateString(stringValue(record.command), 240),
    cwd: truncateString(stringValue(record.cwd), 180),
    started_at: jsonScalar(record.started_at),
    updated_at: jsonScalar(record.updated_at),
    returncode: jsonScalar(record.returncode),
    recent_output: Array.isArray(record.recent_output)
      ? record.recent_output.slice(-8).map((line) => truncateString(String(line || ""), 320))
      : [],
    result: compactForToolPrompt(record.result, { depth: 0, maxString: 800, maxArray: 6, maxKeys: 12 })
  };
}

export function unresolvedFailedLinkedJobId(jobs: LinkedJobSnapshot[]): string {
  for (let index = jobs.length - 1; index >= 0; index -= 1) {
    const current = jobs[index];
    if (!["failed", "stale", "cancelled"].includes(current.status)) continue;
    const superseded = jobs.slice(index + 1).some((candidate) => linkedJobSupersedes(candidate, current));
    if (!superseded) return current.link.job_id;
  }
  return "";
}

function isCompletedLinkedJobStatus(status: string): boolean {
  return ["completed", "done", "success", "succeeded"].includes(status);
}

function linkedJobSupersedes(candidate: LinkedJobSnapshot, current: LinkedJobSnapshot): boolean {
  if (!isCompletedLinkedJobStatus(candidate.status)) return false;
  if (candidate.purpose === current.purpose) return true;
  return linkedJobOutcomeGroup(candidate) === linkedJobOutcomeGroup(current) && linkedSnapshotAgent(candidate) === linkedSnapshotAgent(current);
}

function linkedJobOutcomeGroup(snapshot: LinkedJobSnapshot): string {
  const jobType = String(snapshot.link.job_type || snapshot.job.type || "").toLowerCase();
  if (jobType === "nanoclaw_setup" || jobType === "nanoclaw_provider_addon") return "nanoclaw_setup";
  return jobType || String(snapshot.purpose || "").split(":")[0] || "";
}

function linkedSnapshotAgent(snapshot: LinkedJobSnapshot): string {
  return String(snapshot.link.agent || "").toLowerCase();
}

function linkedJobPurpose(link: AgentRunJobLink, job: JobRecord): string {
  const jobType = String(link.job_type || job.type || "").toLowerCase();
  const agent = String(link.agent || "").toLowerCase();
  return `${jobType}:${agent}`;
}

export function nanoclawTelegramPairingWaitingForUser(job: JobRecord): boolean {
  return String(job.type || "") === "nanoclaw_telegram_pairing" && Boolean(nanoclawTelegramPairingCode(job));
}

export function nanoclawTelegramPairingWaitMessage(job: JobRecord): string {
  const code = nanoclawTelegramPairingCode(job);
  const username = nanoclawTelegramBotUsername(job);
  const target = username ? `@${username}` : "the Telegram bot";
  return [
    "NanoClaw Telegram setup is waiting for you.",
    "",
    `Send this code to ${target} in a private chat:`,
    "",
    code,
    "",
    "After you send the code, NanoClaw should finish pairing automatically."
  ].join("\n");
}

function nanoclawTelegramPairingCode(job: JobRecord): string {
  let inCodeBlock = false;
  for (const rawLine of job.recent_output || []) {
    const line = String(rawLine || "").trim();
    if (line === "=== NANOCLAW SETUP: PAIR_TELEGRAM_CODE ===") {
      inCodeBlock = true;
      continue;
    }
    if (inCodeBlock && line.startsWith("CODE:")) return line.slice("CODE:".length).trim();
    if (inCodeBlock && line === "=== END ===") inCodeBlock = false;
  }
  return "";
}

function nanoclawTelegramBotUsername(job: JobRecord): string {
  for (const rawLine of job.recent_output || []) {
    const line = String(rawLine || "").trim();
    if (line.startsWith("BOT_USERNAME:")) return line.slice("BOT_USERNAME:".length).trim().replace(/^@+/, "");
  }
  return "";
}

function compactObservabilityForTool(summary: unknown): JsonObject {
  const record = recordLike(summary);
  const traces = Array.isArray(record.traces) ? record.traces.map(compactTraceForTool).slice(0, 12) : [];
  const events = Array.isArray(record.events) ? record.events.map(compactEventForTool).slice(0, 20) : [];
  const spans = Array.isArray(record.spans) ? record.spans.map(compactSpanForTool).slice(0, 30) : [];
  return {
    ok: record.ok !== false,
    message: stringValue(record.message),
    metrics: compactForToolPrompt(record.metrics, { depth: 0, maxString: 500, maxArray: 12, maxKeys: 20 }),
    traces,
    span_count_returned: spans.length,
    spans,
    events,
    note: "Observability tool output is summarized for model context. The UI/API retain full local trace detail."
  };
}

function compactTraceForTool(value: unknown): JsonObject {
  const row = recordLike(value);
  return {
    trace_id: stringValue(row.trace_id),
    trace_type: stringValue(row.trace_type || row.kind),
    session_id: stringValue(row.session_id),
    agent_alias: stringValue(row.agent_alias || row.agent_id),
    source: stringValue(row.source),
    name: stringValue(row.name),
    status: stringValue(row.status),
    latency_ms: jsonScalar(row.latency_ms),
    created_at: jsonScalar(row.created_at)
  };
}

function compactSpanForTool(value: unknown): JsonObject {
  const row = recordLike(value);
  return {
    trace_id: stringValue(row.trace_id),
    span_type: stringValue(row.span_type),
    name: stringValue(row.name),
    status: stringValue(row.status),
    latency_ms: jsonScalar(row.latency_ms),
    input: compactForToolPrompt(row.input, { depth: 0, maxString: 300, maxArray: 3, maxKeys: 6 }),
    output: compactForToolPrompt(row.output, { depth: 0, maxString: 300, maxArray: 3, maxKeys: 6 }),
    payload: compactForToolPrompt(row.payload, { depth: 0, maxString: 300, maxArray: 3, maxKeys: 6 })
  };
}

function compactEventForTool(value: unknown): JsonObject {
  const row = recordLike(value);
  return {
    trace_id: stringValue(row.trace_id),
    event_type: stringValue(row.event_type),
    subtype: stringValue(row.subtype),
    severity: stringValue(row.severity),
    message: truncateString(stringValue(row.message), 500),
    ts: jsonScalar(row.ts),
    source: stringValue(row.source)
  };
}

function compactForToolPrompt(value: unknown, options: { depth: number; maxString: number; maxArray: number; maxKeys: number }): JsonValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return truncateString(value, options.maxString);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (options.depth >= 4) return "[nested data omitted]";
  if (Array.isArray(value)) {
    const items = value.slice(0, options.maxArray).map((item) =>
      compactForToolPrompt(item, { ...options, depth: options.depth + 1, maxString: Math.max(160, Math.floor(options.maxString / 2)) })
    );
    if (value.length > options.maxArray) items.push(`[${value.length - options.maxArray} more item(s) omitted]`);
    return items as JsonValue;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const out: Record<string, JsonValue> = {};
    for (const [key, entry] of entries.slice(0, options.maxKeys)) {
      out[key] = compactForToolPrompt(entry, { ...options, depth: options.depth + 1, maxString: Math.max(160, Math.floor(options.maxString / 2)) });
    }
    if (entries.length > options.maxKeys) out.__omitted_keys = entries.length - options.maxKeys;
    return out as JsonObject;
  }
  return String(value);
}

function compactForPrompt(value: unknown, max = 4000): string {
  const compacted = compactForToolPrompt(value, { depth: 0, maxString: 900, maxArray: 8, maxKeys: 16 });
  const text = JSON.stringify(compacted, null, 2);
  return truncateString(text, max);
}

function recordLike(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function findLinkedJobRecord(value: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > 4 || !value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findLinkedJobRecord(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  if (stringValue(record.job_id)) return record;
  for (const candidate of Object.values(record)) {
    const found = findLinkedJobRecord(candidate, depth + 1);
    if (found) return found;
  }
  return null;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
}

function inferSubagentFromJob(job: JobRecord): string {
  const text = [job.type, job.cwd, job.command, ...(job.recent_output || [])].join("\n").toLowerCase();
  if (text.includes("nanoclaw")) return "nanoclaw";
  if (text.includes("openclaw")) return "openclaw";
  return "";
}

function jsonScalar(value: unknown): JsonValue {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null ? value : null;
}

function truncateString(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, Math.max(0, max - 24))}... [${value.length - max} more chars]` : value;
}

function errorDebugPayload(error: unknown): JsonObject {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: truncateString(error.message, 1200),
      stack_head: truncateString(String(error.stack || "").split("\n").slice(0, 8).join("\n"), 2400)
    };
  }
  return {
    name: typeof error,
    message: truncateString(String(error), 1200),
    stack_head: ""
  };
}

function transportDebugContext(input: {
  runId?: string;
  turn: FlueHarnessTurn;
  config: ProviderConfig;
  cwd: string;
  startedAt: number;
  eventsLength: number;
}): JsonObject {
  return {
    run_id: input.runId || "",
    session_id: input.turn.session.id,
    session_source: input.turn.session.source,
    surface: stringValue(recordLike(input.turn.session.metadata).surface),
    provider: input.config.provider,
    flue_provider: input.config.flueProvider,
    model: input.config.model,
    base_url_present: Boolean(input.config.baseUrl),
    api_key_present: Boolean(input.config.apiKey),
    cwd: input.cwd,
    pid: process.pid,
    node_version: process.version,
    elapsed_ms: Date.now() - input.startedAt,
    captured_flue_event_count: input.eventsLength
  };
}

function transportErrorMessage(message: string): string {
  return `Flue transport failed: ${truncateString(message, 500)}`;
}

function shouldSnapshotBeforeTool(toolName: string): boolean {
  return [
    "armorer_apply_nanoclaw_setup",
    "armorer_apply_openclaw_setup",
    "armorer_self_repair",
    "armorer_rebuild_native_deps",
    "armorer_settings_update",
    "armorer_channels_update",
    "armorer_telegram_start_pairing",
    "armorer_telegram_sync"
  ].includes(toolName);
}

function withStableSetupChoiceIds(value: unknown): unknown {
  const record = recordLike(value);
  if (!record.choices || !Array.isArray(record.choices)) return value;
  const prefix = stringValue(record.agent_id || record.agent || "agent");
  const action = stringValue(record.next_action || "choice");
  return {
    ...record,
    choices: record.choices.map((choice, index) => {
      const row = recordLike(choice);
      if (!Object.keys(row).length) return choice;
      const rawValue = stringValue(row.value || row.title || row.label || index);
      return {
        id: stringValue(row.id) || stableChoiceId(prefix, action, rawValue, index),
        ...row
      };
    })
  };
}

function stableChoiceId(prefix: string, action: string, value: string, index: number): string {
  const source = `${prefix}:${action}:${value}:${index}`;
  let hash = 0;
  for (let i = 0; i < source.length; i += 1) {
    hash = ((hash << 5) - hash + source.charCodeAt(i)) | 0;
  }
  return `${prefix}_${action}_${Math.abs(hash).toString(36)}`.replaceAll("-", "_");
}

function isInvalidEncryptedContentError(message: string): boolean {
  return /invalid_encrypted_content|encrypted content could not be decrypted or parsed/i.test(message);
}

function flueEventCategory(record: Record<string, unknown>): string {
  const type = stringValue(record.type);
  const toolName = stringValue(record.toolName);
  if (isFlueDiagnosticError(record)) return "transport_error";
  if (type === "text_delta") return "assistant_text";
  if (type === "thinking_start" || type === "thinking_delta" || type === "thinking_end") return "thinking";
  if (toolName === "bash" && type === "tool_start") return "terminal_command";
  if (toolName === "bash" && type === "tool_call") return "terminal_result";
  if (type === "tool_start") return "tool_start";
  if (type === "tool_call") return "tool_result";
  if (type === "task_start") return "tool_start";
  if (type === "task") return "tool_result";
  if (type === "operation" || type === "turn" || type === "log") return "status_change";
  return "";
}

function flueEventMessage(record: Record<string, unknown>): string {
  const type = stringValue(record.type);
  const toolName = stringValue(record.toolName);
  if (type === "text_delta") return stringValue(record.text);
  if (type === "thinking_delta") return "";
  if (type === "thinking_start") return "Thinking started.";
  if (type === "thinking_end") return "Thinking finished.";
  if (toolName === "bash" && type === "tool_start") return "Running terminal command.";
  if (toolName === "bash" && type === "tool_call") return record.isError ? "Terminal command needs attention." : "Terminal command finished.";
  if (type === "tool_start") return `Starting tool ${stringValue(record.toolName)}.`;
  if (type === "tool_call") return `${stringValue(record.toolName)} ${record.isError ? "failed" : "finished"}.`;
  if (type === "task_start") return `Starting task ${stringValue(record.taskId)}.`;
  if (type === "task") return `Task ${stringValue(record.taskId)} ${record.isError ? "failed" : "finished"}.`;
  if (type === "operation") return `${stringValue(record.operationKind)} ${record.isError ? "failed" : "finished"}.`;
  if (type === "turn") return record.isError ? "Model turn failed." : "Model turn finished.";
  if (type === "log") return stringValue(record.message);
  if (type === "run_end" && record.isError) return `Flue run failed${flueEventErrorMessage(record) ? `: ${flueEventErrorMessage(record)}` : "."}`;
  return "";
}

function isFlueDiagnosticError(record: Record<string, unknown>): boolean {
  const type = stringValue(record.type);
  if (type === "log") return stringValue(record.level).toLowerCase() === "error";
  return ["turn", "operation", "run_end"].includes(type) && Boolean(record.isError);
}

function flueEventErrorMessage(record: Record<string, unknown>): string {
  const error = record.error;
  if (error instanceof Error) return truncateString(error.message, 500);
  if (typeof error === "string") return truncateString(error, 500);
  const errorRecord = recordLike(error);
  return truncateString(stringValue(errorRecord.message || errorRecord.error || errorRecord.code), 500);
}

function repairPrompt(jobId: string, job: JsonObject, attemptNumber = 1): string {
  return [
    `Armorer job ${jobId} failed while handling the user's request. This is repair attempt ${attemptNumber}.`,

    // On every attempt: require reading the actual log before acting.
    "REQUIRED FIRST STEP: If this is a host-process app failure (NanoClaw or any future host-process app), call armorer_app_runtime_log for the affected alias immediately. The log contains the actual crash reason. Do not speculate without reading it.",

    "If the repair is safe and bounded, perform it and start the smallest retry/verification job.",
    "Continue only when you produce new evidence, change state, or start a tracked repair/verification job.",
    "For host-process app failures (exits before CLI socket): read armorer_app_runtime_log first, then decide whether the root cause is a native module ABI mismatch, a missing config file, a credentials error, or something else. Only attempt a repair that directly addresses what the log shows.",
    "If the log contains 'bindings file', 'NODE_MODULE_VERSION', 'better-sqlite3', or 'native' module errors: call armorer_rebuild_native_deps for the affected alias as the ONLY repair action. Do NOT reinstall. If the rebuild succeeds, immediately call armorer_run_agent.",
    "If the NanoClaw log says the update did not go through the supported path, recorded version is none/missing, or upgrade-state is stale: verify setup already completed, then use a policy-gated terminal command in the NanoClaw install directory to run `pnpm exec tsx scripts/upgrade-state.ts set`, call armorer_run_agent, and verify the CLI socket/setup summary.",
    "For Docker/Colima failures, inspect docker info, docker context ls, Colima socket state before retrying.",
    "For stale socket or circuit-breaker crashes, only clean app-owned runtime files inside the app's install directory.",
    "Do not delete user data or credentials. Ask for user input if a credential or destructive action is required.",
    "If after reading the log you cannot start a safe bounded repair or verification job, post one specific user-actionable question and stop. Do not restate the previous diagnosis without a concrete next step for the user.",

    `Failed job context:\n${JSON.stringify(job, null, 2)}`
  ].join("\n\n");
}

function jobProgressKey(job: JobRecord): string {
  const recent = Array.isArray(job.recent_output) ? job.recent_output.slice(-3).join("\n") : "";
  return [
    job.status,
    job.phase,
    job.message,
    job.returncode ?? "",
    recent
  ].join(":");
}

function repairProgressEvidence(
  configDir: string,
  runId: string,
  afterEventId: number,
  startedNewJob: boolean,
  failedJobKeyBefore: string,
  failedJobKeyAfter: string
): { madeProgress: boolean; reason: string; new_event_categories: string[]; started_new_job: boolean; failed_job_changed: boolean } {
  const events = listAgentRunEvents({ configDir, runId, after: afterEventId, limit: 500 });
  const categories = Array.from(new Set(events.map((event) => String(event.category || "")).filter(Boolean)));
  const evidenceCategories = new Set([
    "terminal_command",
    "terminal_result",
    "repair_evidence",
    "diagnosis",
    "repair",
    "verification",
    "tool_result",
    "job_progress",
    "job_linked"
  ]);
  const sawEvidence = categories.some((category) => evidenceCategories.has(category));
  const failedJobChanged = Boolean(failedJobKeyAfter && failedJobKeyAfter !== failedJobKeyBefore);
  if (startedNewJob) {
    return { madeProgress: true, reason: "Repair started a new tracked Armorer job.", new_event_categories: categories, started_new_job: true, failed_job_changed: failedJobChanged };
  }
  if (failedJobChanged) {
    return { madeProgress: true, reason: "Repair changed the failed job evidence.", new_event_categories: categories, started_new_job: false, failed_job_changed: true };
  }
  if (sawEvidence) {
    return { madeProgress: true, reason: "Repair produced new diagnostic or terminal evidence.", new_event_categories: categories, started_new_job: false, failed_job_changed: false };
  }
  return { madeProgress: false, reason: "No new tracked job, terminal command, diagnosis, verification, or job-state change was observed.", new_event_categories: categories, started_new_job: false, failed_job_changed: false };
}

function setupStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((entry) => String(entry || "").trim()).filter(Boolean).filter((entry) => entry.toLowerCase() !== "none");
  const text = String(value ?? "").trim();
  if (!text || text.toLowerCase() === "none") return [];
  return text.split(",").map((entry) => entry.trim()).filter(Boolean).filter((entry) => entry.toLowerCase() !== "none");
}

function setupProviderCredentialValue(provider: string, draft: JsonObject): string {
  const providerKeyCandidates: Record<string, string[]> = {
    claude: ["anthropicApiKey", "anthropic_api_key"],
    opencode: ["openrouterApiKey", "openrouter_api_key"],
    minimax: ["minimaxApiKey", "minimax_api_key"]
  };
  const keys = [
    ...(providerKeyCandidates[provider] || []),
    "providerApiKey",
    "provider_api_key",
    "apiKey",
    "api_key",
    "credentialValue",
    "credential_value"
  ];
  for (const key of keys) {
    const value = stringValue(draft[key]);
    if (value) return value;
  }
  return "";
}

function setupProviderCredentialPayload(provider: string, credential: string): JsonObject {
  const value = String(credential || "").trim();
  if (!value) return {};
  const payload: JsonObject = { providerApiKey: value };
  if (provider === "claude") payload.anthropicApiKey = value;
  if (provider === "opencode") payload.openrouterApiKey = value;
  if (provider === "minimax") payload.minimaxApiKey = value;
  return payload;
}

function sanitizedSetupReview(payload: JsonObject): JsonObject {
  const out: JsonObject = { ...payload };
  const providerSecretPresent = [
    "providerApiKey",
    "provider_api_key",
    "apiKey",
    "api_key",
    "anthropicApiKey",
    "anthropic_api_key",
    "openrouterApiKey",
    "openrouter_api_key",
    "minimaxApiKey",
    "minimax_api_key"
  ].some((key) => stringValue(payload[key]));
  const telegramSecretPresent = Boolean(stringValue(payload.telegramBotToken || payload.telegram_bot_token));
  for (const key of [
    "providerApiKey",
    "provider_api_key",
    "apiKey",
    "api_key",
    "anthropicApiKey",
    "anthropic_api_key",
    "openrouterApiKey",
    "openrouter_api_key",
    "minimaxApiKey",
    "minimax_api_key",
    "telegramBotToken",
    "telegram_bot_token"
  ]) {
    delete out[key];
  }
  if (providerSecretPresent) out.providerCredential = "provided";
  if (telegramSecretPresent) out.telegramBotToken = "provided";
  return out;
}

function sameStringSet(left: string[], right: string[]): boolean {
  const normalize = (items: string[]) => [...new Set(items.map((item) => String(item || "").trim()).filter(Boolean))].sort();
  const a = normalize(left);
  const b = normalize(right);
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function providerTitle(provider: string): string {
  const normalized = String(provider || "").trim().toLowerCase();
  if (normalized === "codex") return "Codex";
  if (normalized === "claude" || normalized === "anthropic") return "Claude";
  return normalized ? normalized[0].toUpperCase() + normalized.slice(1) : "Provider";
}

function existingSetupForWorkflow(summary: JsonObject): JsonObject {
  const modelConfig = recordLike(summary.model_config);
  const channels = recordLike(summary.channels);
  const setup = recordLike(summary.setup);
  return {
    provider: stringValue(modelConfig.provider),
    model: stringValue(modelConfig.model),
    assistant_name: stringValue(modelConfig.assistant_name),
    provider_credential_present: Boolean(modelConfig.provider_credential_present),
    enabled_channels: setupStringArray(channels.enabled),
    cli_agent_ready: Boolean(setup.cli_agent_ready),
    requires_setup: Boolean(setup.requires_setup)
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
