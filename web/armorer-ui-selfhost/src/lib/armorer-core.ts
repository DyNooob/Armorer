import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import {
  ArmorerConfigStore,
  ArmorerCoreStorage,
  ArmorerJobRunner,
  armorerRecoveryEnabled,
  armorerGuardAlertsPayload,
  armorerGuardFeedbackRecord,
  ensureArmorerGuard,
  appendChatMessages,
  applianceHealthPayload,
  applyNanoclawSetup,
  applyOpenclawSetup,
  agentBrowserStatus,
  completeArmorerVaultConnectionOAuth,
  deleteArmorerVaultConnectionById,
  deleteArmorerVaultConnectionOAuthClient,
  armorerVaultRuntimeSummary,
  armorerVaultSummary,
  armorerChannelRuntimeStatus,
  deleteArmorerVaultCustomSecret,
  deleteChatSession,
  deleteArmorerVaultModelCredential,
  codexAuthStatus,
  ensureArmorerChannelRuntime,
  ensureAgentRunTables,
  fetchProviderModels,
  getInstalledAgentDetails,
  installNanoclawProviderAddon,
  listInstalledAgents,
  nanoclawSetupSummary,
  observabilityAdapterSnapshot,
  observabilityGatewayStatus,
  observabilitySummary,
  emitObservabilityEvent,
  emitObservabilitySpan,
  emitObservabilityTrace,
  syncObservabilityAdapters,
  openclawProviderAuthAction,
  openclawProviderAuthStatus,
  openclawSetupSummary,
  latestIncompleteAgentRunForSession,
  readAgentRun,
  recoveryAlertsPayload as coreRecoveryAlertsPayload,
  recoveryEventsForRun,
  recordTrainingTrace,
  getRecoveryOrchestrator,
  listAgentRunEvents,
  listChatSessions,
  listArmorerAppSpecs,
  readChatSession,
  renameChatSession,
  runtimeEventsSummary,
  saveOpenclawSecret,
  sanitizeJobForDisplay,
  settingsSummary,
  startArmorerVaultConnectionOAuth,
  startNanoclawTelegramPairing,
  startArmorerChannelPairing,
  startArmorerVaultTelegramPairing,
  syncArmorerChannelPairings,
  startLifecycleJob,
  syncTelegramSetup,
  syncTelegramShortcuts,
  unpairArmorerVaultTelegram,
  grantArmorerVaultConnectionAccess,
  revokeArmorerVaultConnectionAccess,
  testArmorerVaultConnectionById,
  updateArmorerVaultChannels,
  updateArmorerVaultModelCredential,
  upsertArmorerVaultConnectionOAuthClient,
  upsertArmorerVaultConnectionToken,
  upsertArmorerVaultCustomSecret,
  upsertChatSession,
  updateSettings,
  verifyLlmConnection,
  runWithRecovery,
} from "@armorer/core";
import type { JsonObject } from "@armorer/shared";

const execFileAsync = promisify(execFile);

type ActionName = "install" | "run" | "stop" | "uninstall";

const INSTALLABLE_AGENT_IDS = new Set(["nanoclaw"]);

type SetupState = {
  requires_setup?: boolean;
  [key: string]: unknown;
};

const STATUS_PROVIDER_KEYS: Record<string, string> = {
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
  xiaomi: "XIAOMI_API_KEY",
};

export const runtime = "nodejs";

const MANAGER_CHAT_TIMEOUT_MS = Number(process.env.ARMORER_MANAGER_CHAT_TIMEOUT_MS || 120000);

export function coreStorage(): ArmorerCoreStorage {
  return new ArmorerCoreStorage();
}

export async function statusPayload() {
  ensureArmorerChannelRuntime();
  const storage = coreStorage();
  await storage.ensureDirs();
  const agents = await listInstalledAgents(storage.paths.configDir);
  const jobs = await storage.listJobs();
  const config = new ArmorerConfigStore({ configDir: storage.paths.configDir });
  const llmProvider = String((await config.getKey("MODEL_PROVIDER")) || process.env.MODEL_PROVIDER || "openai-codex").trim().toLowerCase();
  const llmModel = String((await config.getKey("Armorer_MODEL")) || (await config.getKey("ARMORER_MODEL")) || process.env.ARMORER_MODEL || "").trim();
  const requiredKey = STATUS_PROVIDER_KEYS[llmProvider] || "";
  const codexStatus = codexAuthStatus();
  const llmCredentialPresent = Boolean(
    llmProvider &&
      (llmProvider === "openai-codex" ? codexStatus.usable : !requiredKey || (await config.getKey(requiredKey)))
  );
  return {
    ok: true,
    core_running: true,
    runtime_mode: "TypeScript Core",
    core: {
      backend: "typescript",
      config_dir: storage.paths.configDir,
      inbox_dir: storage.paths.inboxDir,
      outbox_dir: storage.paths.outboxDir,
      jobs_dir: storage.paths.jobsDir,
    },
    llm: {
      configured: llmCredentialPresent,
      credential_present: llmCredentialPresent,
      provider: llmProvider || "unconfigured",
      model: llmModel,
      ...(llmProvider === "openai-codex" ? {
        codex_auth_present: codexStatus.present,
        codex_auth_usable: codexStatus.usable,
        codex_auth_status: codexStatus.usable ? "usable" : codexStatus.present ? "stale" : "missing",
        codex_auth_reason: codexStatus.reason,
        codex_auth_source: codexStatus.source,
        codex_auth_expires_at: codexStatus.expires_at
      } : {}),
    },
    telegram: {
      enabled: Boolean(process.env.TELEGRAM_BOT_TOKEN),
      setup_complete: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
    },
    telegram_gateway_running: false,
    channels: {
      runtime: armorerChannelRuntimeStatus(),
    },
    installed_agents: {
      count: agents.length,
      agents,
    },
    jobs: {
      count: jobs.length,
      active: jobs.filter((job) => ["queued", "running"].includes(String(job.status).toLowerCase())).length,
    },
  };
}

export async function healthzPayload() {
  const storage = coreStorage();
  return applianceHealthPayload({ configDir: storage.paths.configDir });
}

export async function readyzPayload() {
  const storage = coreStorage();
  await storage.ensureDirs();
  const checks: Record<string, JsonObject> = {};
  const warnings: JsonObject[] = [];
  try {
    const status = await statusPayload();
    checks.status = { ok: Boolean(status.ok), status: status.ok ? "ready" : "error", message: "Status payload loaded." };
  } catch (error) {
    checks.status = { ok: false, status: "error", message: error instanceof Error ? error.message : String(error) };
  }
  try {
    const runtime = await armorerVaultRuntimeSummary({ configDir: storage.paths.configDir });
    const storageReady = Boolean((runtime.storage as JsonObject | undefined)?.healthy);
    const gatewayReady = Boolean((runtime.gateway as JsonObject | undefined)?.ready);
    checks.runtime = {
      ok: storageReady && gatewayReady,
      status: storageReady && gatewayReady ? "ready" : "degraded",
      message: "Vault storage and gateway runtime loaded.",
      model_ready: Boolean((runtime.model as JsonObject | undefined)?.ready)
    };
    if (!(runtime.model as JsonObject | undefined)?.ready) {
      warnings.push({ check: "model", ok: false, status: "setup_required", message: "Model auth is not ready; UI can show first-run setup." });
    }
  } catch (error) {
    checks.runtime = { ok: false, status: "error", message: error instanceof Error ? error.message : String(error) };
  }
  try {
    ensureAgentRunTables(storage.paths.configDir);
    checks.database = { ok: true, status: "ready", message: "Armorer database is ready." };
  } catch (error) {
    checks.database = { ok: false, status: "error", message: error instanceof Error ? error.message : String(error) };
  }
  checks.bootstrap = {
    ok: true,
    status: "ready",
    message: "UI token bootstrap route is available in this process.",
    configured: Boolean(String(process.env.ARMORER_UI_API_TOKEN || process.env.ARMORER_UI_DEFAULT_TOKEN || "").trim())
  };
  try {
    const agentBrowser = await agentBrowserStatus({ configDir: storage.paths.configDir });
    const agentBrowserReady = Boolean(agentBrowser.available && agentBrowser.doctor_ok);
    checks.agent_browser = {
      ok: true,
      status: agentBrowserReady ? "ready" : agentBrowser.available ? "degraded" : "missing",
      message: String(agentBrowserReady ? "agent-browser is available." : agentBrowser.message || "agent-browser is not ready."),
      available: Boolean(agentBrowser.available),
      version: String(agentBrowser.version || ""),
      expected_version: String(agentBrowser.expected_version || ""),
      doctor_ok: Boolean(agentBrowser.doctor_ok),
      browser_ready: Boolean(agentBrowser.browser_ready)
    };
    if (!agentBrowserReady) {
      warnings.push({
        check: "agent_browser",
        ok: false,
        status: checks.agent_browser.status,
        message: checks.agent_browser.message
      });
    }
  } catch (error) {
    checks.agent_browser = {
      ok: true,
      status: "error",
      message: error instanceof Error ? error.message : String(error),
      available: false,
      doctor_ok: false,
      browser_ready: false
    };
    warnings.push({
      check: "agent_browser",
      ok: false,
      status: "error",
      message: checks.agent_browser.message
    });
  }
  return {
    ok: Object.values(checks).every((check) => check.ok !== false),
    checks,
    warnings
  };
}

export async function installedAgentsPayload(origin?: string) {
  const storage = coreStorage();
  const agents = await Promise.all(
    (await listInstalledAgents(storage.paths.configDir)).map(async (agent) => {
      const details = await getInstalledAgentDetails(agent.alias, storage.paths.configDir);
      const setup = await installedAgentSetupState(agent.alias, agent.agent_id, storage);
      const enriched = {
        ...agent,
        run_commands: details?.run_commands || [],
        dashboard_url: dashboardUrl(origin || "", agent.agent_id, agent.alias),
        dashboard_ready: false,
        dashboard_secure: false,
        ...(setup ? { setup } : {}),
      };
      return enriched;
    }),
  );
  return { ok: true, count: agents.length, agents };
}

export async function supportedAgentsPayload(projectRoot = repoRoot()) {
  const agents = listArmorerAppSpecs(projectRoot).map((spec) => ({
    id: spec.id,
    aliases: [spec.id],
    repo_url: spec.repo_url,
    runtime_kind: spec.runtime_kind || "docker-compose",
    source_kind: spec.source_kind || "playbook",
    availability: INSTALLABLE_AGENT_IDS.has(spec.id) ? "available" : "coming_soon",
  }));
  return { ok: true, count: agents.length, agents };
}

export async function jobsPayload() {
  const jobs = await coreStorage().listJobs();
  const redacted = jobs.map(sanitizeJobForDisplay).sort((a, b) => Number(b.updated_at || b.started_at || 0) - Number(a.updated_at || a.started_at || 0));
  return { ok: true, count: redacted.length, jobs: redacted };
}

export async function jobPayload(jobId: string) {
  const job = await coreStorage().readJob(jobId);
  if (!job) return null;
  return sanitizeJobForDisplay(job);
}

export async function agentRunPayload(runId: string) {
  const run = readAgentRun(runId, { configDir: coreStorage().paths.configDir });
  if (!run) return null;
  const { activeArmorerRunStatus } = await import("@armorer/agent-flue");
  return { ok: true, run, active: activeArmorerRunStatus(runId) };
}

export async function activeAgentRunForSessionPayload(searchParams: URLSearchParams) {
  const surface = String(searchParams.get("surface") || "manager").trim() || "manager";
  const sessionId = String(searchParams.get("sessionId") || searchParams.get("session_id") || "").trim();
  if (!sessionId) return { ok: false, message: "Missing session id.", run: null, active: null };
  const run = latestIncompleteAgentRunForSession({ configDir: coreStorage().paths.configDir, surface, sessionId });
  if (!run) return { ok: true, run: null, active: null };
  const { activeArmorerRunStatus } = await import("@armorer/agent-flue");
  const active = activeArmorerRunStatus(run.run_id);
  if (!active.active) return { ok: true, run: null, active: null };
  return { ok: true, run, active };
}

export async function agentRunEventsPayload(runId: string, searchParams: URLSearchParams) {
  const after = Number(searchParams.get("after") || 0);
  const limit = Number(searchParams.get("limit") || 200);
  const events = listAgentRunEvents({ configDir: coreStorage().paths.configDir, runId, after, limit });
  const run = readAgentRun(runId, { configDir: coreStorage().paths.configDir });
  if (!run) return { ok: false, message: "Agent run not found.", events: [] };
  return { ok: true, run_id: runId, status: run.status, completed_at: run.completed_at, terminal: Boolean(run.completed_at), events };
}

export async function activeAgentRunPayload(runId: string) {
  const run = readAgentRun(runId, { configDir: coreStorage().paths.configDir });
  if (!run) return null;
  const { activeArmorerRunStatus } = await import("@armorer/agent-flue");
  return { ok: true, run, active: activeArmorerRunStatus(runId) };
}

export async function interruptAgentRunPayload(runId: string, body: Record<string, unknown>) {
  const { interruptActiveArmorerRun } = await import("@armorer/agent-flue");
  return interruptActiveArmorerRun({
    configDir: coreStorage().paths.configDir,
    runId,
    reason: String(body.reason || "").trim() || undefined,
  });
}

export async function steerAgentRunPayload(runId: string, body: Record<string, unknown>) {
  const { steerActiveArmorerRun } = await import("@armorer/agent-flue");
  return steerActiveArmorerRun({
    configDir: coreStorage().paths.configDir,
    runId,
    guidance: String(body.guidance || body.message || "").trim(),
  });
}

export async function approveAgentRunPayload(runId: string, body: Record<string, unknown>) {
  const { approveActiveArmorerRunAction } = await import("@armorer/agent-flue");
  return approveActiveArmorerRunAction({
    configDir: coreStorage().paths.configDir,
    runId,
    approvalId: String(body.approval_id || body.approvalId || "").trim(),
    approvalBinding: String(body.approval_binding || body.approvalBinding || "").trim(),
    toolName: String(body.tool_name || body.toolName || "").trim(),
    scope: String(body.scope || "once").trim(),
    decision: String(body.decision || "approve").trim(),
  });
}

export async function learningProposalsPayload(searchParams: URLSearchParams) {
  const { listLearningProposals } = await import("@armorer/agent-flue");
  const status = String(searchParams.get("status") || "pending").trim() as "pending" | "applied" | "dismissed" | "all";
  const proposals = await listLearningProposals({ configDir: coreStorage().paths.configDir, status });
  return { ok: true, proposals };
}

export async function createLearningProposalPayload(body: Record<string, unknown>) {
  const { createLearningProposal } = await import("@armorer/agent-flue");
  const kind = String(body.kind || "").trim() === "skill" ? "skill" : "memory";
  const proposalPayload = (recordValue(body.proposal) || {
    ...(kind === "skill"
      ? { name: String(body.name || "").trim(), content: String(body.content || "").trim() }
      : { target: String(body.target || "MEMORY").trim(), content: String(body.content || "").trim() }),
    rationale: String(body.rationale || "").trim(),
  }) as JsonObject;
  const proposal = await createLearningProposal({
    configDir: coreStorage().paths.configDir,
    kind,
    title: String(body.title || `${kind} proposal`).trim(),
    sessionId: String(body.sessionId || body.session_id || "").trim() || undefined,
    runId: String(body.runId || body.run_id || "").trim() || undefined,
    proposal: proposalPayload,
  });
  return { ok: true, proposal };
}

export async function relevantMemoryPayload(searchParams: URLSearchParams) {
  const { searchArmorerMemories } = await import("@armorer/agent-flue");
  const payload = await searchArmorerMemories(
    { configDir: coreStorage().paths.configDir },
    String(searchParams.get("query") || ""),
    Number(searchParams.get("limit") || 6)
  );
  return { ok: true, ...payload };
}

export async function relevantSkillsPayload(searchParams: URLSearchParams) {
  const { loadArmorerSkills } = await import("@armorer/agent-flue");
  const payload = await loadArmorerSkills(
    { configDir: coreStorage().paths.configDir },
    String(searchParams.get("query") || ""),
    Number(searchParams.get("limit") || 4)
  );
  return { ok: true, ...payload };
}

export async function applyLearningProposalPayload(id: string) {
  const { applyLearningProposal } = await import("@armorer/agent-flue");
  const proposal = await applyLearningProposal({ configDir: coreStorage().paths.configDir, id });
  if (!proposal) return { ok: false, message: "Learning proposal not found." };
  return { ok: true, proposal };
}

export async function dismissLearningProposalPayload(id: string) {
  const { dismissLearningProposal } = await import("@armorer/agent-flue");
  const proposal = await dismissLearningProposal({ configDir: coreStorage().paths.configDir, id });
  if (!proposal) return { ok: false, message: "Learning proposal not found." };
  return { ok: true, proposal };
}

export async function actionPayload(action: ActionName, body: Record<string, unknown>) {
  const agent = String(body.agent || body.alias || "").trim();
  if (!agent) return { ok: false, message: "Missing agent." };
  if (action === "install" && !INSTALLABLE_AGENT_IDS.has(agent.toLowerCase())) {
    return { ok: false, message: `${agent} is coming soon and is not installable yet.` };
  }
  const storage = coreStorage();
  try {
    const startedAt = Date.now();
    const uiTraceId = stableTraceId("ui-action", action, agent, String(startedAt));
    const uiRootSpanId = stableTraceId(uiTraceId, "ui-action-root");
    await emitObservabilityTrace({
      configDir: storage.paths.configDir,
      trace_id: uiTraceId,
      trace_type: "ui_action",
      session_id: `ui:${action}:${agent}:${startedAt}`,
      agent_id: agent,
      agent_alias: typeof body.alias === "string" ? body.alias : agent,
      source: "armorer-ui",
      kind: "ui_action",
      name: `UI ${action} ${agent}`,
      status: "observed",
      started_at: startedAt / 1000,
      attributes: {
        action,
        agent,
        initiator: "ui"
      },
    }).catch(() => undefined);
    await emitObservabilitySpan({
      configDir: storage.paths.configDir,
      trace_id: uiTraceId,
      span_id: uiRootSpanId,
      session_id: `ui:${action}:${agent}:${startedAt}`,
      agent_id: agent,
      agent_alias: typeof body.alias === "string" ? body.alias : agent,
      source: "armorer-ui",
      span_type: "ui_action",
      name: `Clicked ${action}`,
      status: "observed",
      started_at: startedAt / 1000,
      input: {
        action,
        agent,
        alias: typeof body.alias === "string" ? body.alias : undefined,
      },
    }).catch(() => undefined);
    if (action === "run") {
      const details = await getInstalledAgentDetails(agent, storage.paths.configDir);
      const setup = details ? await installedAgentSetupState(details.alias, details.agent_id, storage) : null;
      if (setup?.requires_setup) {
        return {
          ok: false,
          message: `Finish ${details?.agent_id || agent} setup before starting the agent.`,
        };
      }
    }
    const result = await startLifecycleJob({
      action,
      agent,
      alias: typeof body.alias === "string" ? body.alias : undefined,
      mode: typeof body.mode === "string" ? body.mode : undefined,
      command: Array.isArray(body.command) ? body.command.map(String) : undefined,
      force: typeof body.force === "boolean" ? body.force : undefined,
      skipScan: typeof body.skipScan === "boolean" ? body.skipScan : undefined,
      yes: typeof body.yes === "boolean" ? body.yes : true,
      waitForCompletion: false,
      storage,
      projectRoot: repoRoot(),
      observabilityParent: {
        parentTraceId: uiTraceId,
        parentSpanId: uiRootSpanId,
        initiator: "ui",
        initiatorSessionId: `ui:${action}:${agent}:${startedAt}`,
      },
    });
    return {
      ok: result.ok,
      job_id: result.job_id,
      returncode: result.returncode,
      message: `${action} job ${result.ok ? "completed" : "finished"} for ${agent}.`,
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

async function installedAgentSetupState(alias: string, agentId: string, storage: ArmorerCoreStorage): Promise<SetupState | null> {
  const normalized = String(agentId || "").toLowerCase();
  if (normalized === "openclaw") {
    const payload = await openclawSetupSummary(alias, { configDir: storage.paths.configDir, storage });
    return setupStateFromPayload(payload);
  }
  if (normalized === "nanoclaw") {
    const payload = await nanoclawSetupSummary(alias, { configDir: storage.paths.configDir, storage });
    return setupStateFromPayload(payload);
  }
  return null;
}

function setupStateFromPayload(payload: unknown): SetupState | null {
  if (!payload || typeof payload !== "object" || !("setup" in payload)) return null;
  const setup = (payload as { setup?: unknown }).setup;
  return setup && typeof setup === "object" && !Array.isArray(setup) ? setup as SetupState : null;
}

export async function alertsPayload() {
  return armorerGuardAlertsPayload({ configDir: coreStorage().paths.configDir, limit: 100 });
}

export async function recoveryAlertsPayload() {
  return coreRecoveryAlertsPayload({ configDir: coreStorage().paths.configDir, limit: 100 });
}

export async function runtimeEventsPayload(searchParams: URLSearchParams) {
  return runtimeEventsSummary({
    limit: Number(searchParams.get("limit") || 100),
    agent: searchParams.get("agent") || "",
    eventType: searchParams.get("event_type") || "",
  });
}

export async function observabilityPayload(searchParams: URLSearchParams) {
  const [summary, gateway, adapters] = await Promise.all([
    observabilitySummary({
      limit: Number(searchParams.get("limit") || 100),
      agent: searchParams.get("agent") || "",
      source: searchParams.get("source") || "",
    }),
    observabilityGatewayStatus(),
    observabilityAdapterSnapshot(),
  ]);
  return { ...summary, gateway, adapters };
}

export async function observabilitySyncPayload(body: Record<string, unknown>) {
  return syncObservabilityAdapters({
    agent: String(body.agent || ""),
  });
}

export async function settingsPayload() {
  ensureArmorerChannelRuntime();
  return settingsSummary();
}

export async function updateSettingsPayload(body: Record<string, unknown>) {
  const payload = await updateSettings(body);
  ensureArmorerChannelRuntime();
  return payload;
}

export async function guardEnsurePayload() {
  const storage = coreStorage();
  return ensureArmorerGuard({ configDir: storage.paths.configDir });
}

export async function guardFeedbackPayload(body: Record<string, unknown>) {
  const storage = coreStorage();
  const label = String(body.label || "").trim();
  const desiredAction = String(body.desired_action || body.desiredAction || "").trim();
  if (!["false_positive", "false_negative", "correct_block", "correct_allow"].includes(label)) {
    return { ok: false, message: "Feedback label is required." };
  }
  if (!["allow", "warn", "require_review", "block", "redact"].includes(desiredAction)) {
    return { ok: false, message: "Desired action is required." };
  }
  const record = {
    label,
    desired_action: desiredAction,
    scan_id: String(body.scan_id || "").trim(),
    reason: String(body.reason || "").trim(),
    sanitized_excerpt: String(body.sanitized_excerpt || body.sanitizedText || "").slice(0, 1000),
    source: "armorer-ui-alerts",
    can_train: false,
    reviewed: false,
  };
  const output = await armorerGuardFeedbackRecord(JSON.stringify(record), { configDir: storage.paths.configDir });
  return { ok: true, output };
}

export async function channelPairPayload(body: Record<string, unknown>) {
  if (body.channels && typeof body.channels === "object") {
    const updated = await updateSettings({ channels: body.channels as Record<string, unknown> });
    if (updated.ok === false) return updated;
  }
  const payload = await startArmorerChannelPairing(String(body.channel || ""));
  ensureArmorerChannelRuntime();
  return payload;
}

export async function channelSyncPayload() {
  ensureArmorerChannelRuntime();
  const sync = await syncArmorerChannelPairings();
  return { ...(await settingsSummary()), sync };
}

export async function settingsSecretPayload(searchParams: URLSearchParams) {
  const key = String(searchParams.get("key") || "").trim();
  if (!key) return { ok: false, message: "Secret key is required." };
  const summary = await settingsSummary();
  const secrets = Array.isArray(summary.secret_settings) ? summary.secret_settings as Record<string, unknown>[] : [];
  const secret = secrets.find((entry) => String(entry.key || "") === key);
  if (!secret) return { ok: true, key, configured: false, masked: "", source: "" };
  return {
    ok: true,
    key,
    configured: Boolean(secret.configured),
    masked: secret.configured ? "••••••••" : "",
    source: String(secret.source || ""),
    description: String(secret.description || ""),
    aliases: Array.isArray(secret.aliases) ? secret.aliases.map(String) : [],
  };
}

export async function settingsModelsPayload(searchParams: URLSearchParams) {
  return fetchProviderModels(searchParams.get("provider") || "");
}

export async function verifyLlmPayload(body: Record<string, unknown>) {
  return verifyLlmConnection(body);
}

export async function startCodexLoginPayload() {
  const storage = new ArmorerCoreStorage();
  const loginHome = String(process.env.ARMORER_CODEX_LOGIN_HOME || process.env.HOME || homedir()).trim() || homedir();
  const codexHome = String(process.env.ARMORER_CODEX_DIR || join(loginHome, ".codex")).trim();
  const codexBin = String(process.env.ARMORER_CODEX_BIN || "codex").trim() || "codex";
  try {
    await execFileAsync(codexBin, ["--version"], {
      env: { ...process.env, HOME: loginHome, CODEX_HOME: codexHome },
      timeout: 5000
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      auth_url: "https://auth.openai.com/codex/device",
      message: `Codex CLI is not available in this Armorer appliance. Reinstall the latest beta image and try again. (${message})`
    };
  }
  const result = await new ArmorerJobRunner(storage).runCommandJob({
    type: "codex_login",
    command: [codexBin, "login", "--device-auth"],
    description: "Starting Codex device authentication.",
    env: { HOME: loginHome, CODEX_HOME: codexHome },
    waitForCompletion: false,
  });
  return {
    ok: result.ok,
    job_id: result.job_id,
    returncode: result.returncode,
    auth_url: "https://auth.openai.com/codex/device",
    message: "Codex login started. Open the job output for the device code, then complete sign-in in your browser.",
  };
}

export async function vaultPayload() {
  ensureArmorerChannelRuntime();
  return armorerVaultSummary();
}

export async function vaultRuntimePayload() {
  ensureArmorerChannelRuntime();
  return armorerVaultRuntimeSummary();
}

export async function vaultModelCredentialPayload(body: Record<string, unknown>) {
  return updateArmorerVaultModelCredential(body);
}

export async function vaultDeleteModelCredentialPayload(searchParams: URLSearchParams) {
  return deleteArmorerVaultModelCredential(searchParams.get("provider") || "");
}

export async function vaultCustomSecretPayload(body: Record<string, unknown>) {
  return upsertArmorerVaultCustomSecret(body);
}

export async function vaultDeleteCustomSecretPayload(searchParams: URLSearchParams) {
  return deleteArmorerVaultCustomSecret(searchParams.get("key") || "");
}

export async function vaultChannelsPayload(body: Record<string, unknown>) {
  return updateArmorerVaultChannels(body);
}

export async function vaultConnectionOAuthClientPayload(body: Record<string, unknown>) {
  return upsertArmorerVaultConnectionOAuthClient(body);
}

export async function vaultConnectionTokenPayload(body: Record<string, unknown>) {
  return upsertArmorerVaultConnectionToken(body);
}

export async function vaultDeleteConnectionOAuthClientPayload(searchParams: URLSearchParams) {
  return deleteArmorerVaultConnectionOAuthClient(searchParams.get("oauth_client_id") || searchParams.get("id") || searchParams.get("provider") || "");
}

export async function vaultConnectionOAuthStartPayload(body: Record<string, unknown>) {
  return startArmorerVaultConnectionOAuth(body);
}

export async function vaultConnectionOAuthCallbackPayload(searchParams: URLSearchParams) {
  return completeArmorerVaultConnectionOAuth({
    code: searchParams.get("code") || "",
    state: searchParams.get("state") || "",
  });
}

export async function vaultConnectionTestPayload(searchParams: URLSearchParams, body: Record<string, unknown>) {
  return testArmorerVaultConnectionById(searchParams.get("id") || String(body.id || body.connection_id || ""));
}

export async function vaultDeleteConnectionPayload(searchParams: URLSearchParams) {
  return deleteArmorerVaultConnectionById(searchParams.get("id") || "");
}

export async function vaultConnectionGrantPayload(body: Record<string, unknown>) {
  return grantArmorerVaultConnectionAccess(body);
}

export async function vaultDeleteConnectionGrantPayload(searchParams: URLSearchParams) {
  return revokeArmorerVaultConnectionAccess(searchParams.get("grant_id") || searchParams.get("id") || "");
}

export async function vaultTelegramPairPayload() {
  const payload = await startArmorerVaultTelegramPairing();
  ensureArmorerChannelRuntime();
  return payload;
}

export async function vaultTelegramUnpairPayload() {
  return unpairArmorerVaultTelegram();
}

export async function telegramSyncPayload() {
  return syncTelegramSetup();
}

export async function telegramCommandSyncPayload() {
  return syncTelegramShortcuts();
}

export async function openclawSetupPayload(searchParams: URLSearchParams) {
  return openclawSetupSummary(searchParams.get("agent") || "");
}

export async function applyOpenclawSetupPayload(searchParams: URLSearchParams, body: Record<string, unknown>) {
  const agent = searchParams.get("agent") || "";
  const startedAt = Date.now();
  try {
    const result = await applyOpenclawSetup(agent, body);
    await recordManagedSetupTrace({ agent, agentId: "openclaw", operation: "apply_setup", startedAt, result });
    return result;
  } catch (error) {
    await recordManagedSetupTrace({ agent, agentId: "openclaw", operation: "apply_setup", startedAt, error });
    throw error;
  }
}

export async function openclawSecretPayload(searchParams: URLSearchParams, body: Record<string, unknown>) {
  const agent = searchParams.get("agent") || "";
  const startedAt = Date.now();
  try {
    const result = await saveOpenclawSecret(agent, String(body.key || ""), String(body.value || ""));
    await recordManagedSetupTrace({ agent, agentId: "openclaw", operation: "credential_save", startedAt, result, input: { key: body.key } });
    return result;
  } catch (error) {
    await recordManagedSetupTrace({ agent, agentId: "openclaw", operation: "credential_save", startedAt, error, input: { key: body.key } });
    throw error;
  }
}

export async function openclawProviderAuthPayload(searchParams: URLSearchParams) {
  return openclawProviderAuthStatus(searchParams.get("agent") || "", searchParams.get("provider") || "");
}

export async function openclawProviderAuthActionPayload(searchParams: URLSearchParams, body: Record<string, unknown>) {
  const agent = searchParams.get("agent") || "";
  const provider = String(body.provider || searchParams.get("provider") || "");
  const startedAt = Date.now();
  try {
    const result = await openclawProviderAuthAction(agent, provider, body);
    await recordManagedSetupTrace({ agent, agentId: "openclaw", operation: "provider_auth_check", startedAt, result, input: { provider, action: body.action } });
    return result;
  } catch (error) {
    await recordManagedSetupTrace({ agent, agentId: "openclaw", operation: "provider_auth_check", startedAt, error, input: { provider, action: body.action } });
    throw error;
  }
}

export async function nanoclawSetupPayload(searchParams: URLSearchParams) {
  return nanoclawSetupSummary(searchParams.get("agent") || "");
}

export async function applyNanoclawSetupPayload(searchParams: URLSearchParams, body: Record<string, unknown>) {
  const agent = searchParams.get("agent") || "";
  const startedAt = Date.now();
  try {
    const result = await applyNanoclawSetup(agent, body, { storage: coreStorage() });
    await recordManagedSetupTrace({ agent, agentId: "nanoclaw", operation: "apply_setup", startedAt, result });
    return result;
  } catch (error) {
    await recordManagedSetupTrace({ agent, agentId: "nanoclaw", operation: "apply_setup", startedAt, error });
    throw error;
  }
}

export async function nanoclawProviderAddonPayload(searchParams: URLSearchParams, body: Record<string, unknown>) {
  const agent = searchParams.get("agent") || "";
  const provider = String(body.provider || "");
  const startedAt = Date.now();
  try {
    const result = await installNanoclawProviderAddon(agent, provider, { storage: coreStorage() });
    await recordManagedSetupTrace({ agent, agentId: "nanoclaw", operation: "provider_addon_install", startedAt, result, input: { provider } });
    return result;
  } catch (error) {
    await recordManagedSetupTrace({ agent, agentId: "nanoclaw", operation: "provider_addon_install", startedAt, error, input: { provider } });
    throw error;
  }
}

export async function nanoclawTelegramPairPayload(searchParams: URLSearchParams) {
  const agent = searchParams.get("agent") || "";
  const startedAt = Date.now();
  try {
    const result = await startNanoclawTelegramPairing(agent, { storage: coreStorage() });
    await recordManagedSetupTrace({ agent, agentId: "nanoclaw", operation: "telegram_pairing", startedAt, result });
    return result;
  } catch (error) {
    await recordManagedSetupTrace({ agent, agentId: "nanoclaw", operation: "telegram_pairing", startedAt, error });
    throw error;
  }
}

async function recordManagedSetupTrace(options: {
  agent: string;
  agentId: "openclaw" | "nanoclaw" | string;
  operation: string;
  startedAt: number;
  result?: unknown;
  error?: unknown;
  input?: Record<string, unknown>;
}) {
  const storage = coreStorage();
  const endedAt = Date.now();
  const ok = !options.error && (recordValue(options.result)?.ok !== false);
  const traceId = stableTraceId("managed-setup", options.agentId, options.agent || options.agentId, options.operation, String(options.startedAt));
  const rootSpanId = stableTraceId(traceId, "setup-root");
  const agentAlias = options.agent || options.agentId;
  const redactedResult = redactUnknown(options.result || {}, "") as Record<string, unknown>;
  const redactedInput = redactUnknown(options.input || {}, "") as Record<string, unknown>;
  const errorMessage = options.error instanceof Error ? options.error.message : options.error ? String(options.error) : "";
  await emitObservabilityTrace({
    configDir: storage.paths.configDir,
    trace_id: traceId,
    trace_type: "managed_app_setup",
    session_id: traceId,
    agent_id: options.agentId,
    agent_alias: agentAlias,
    source: "armorer-setup",
    kind: "managed_app_setup",
    name: `${displayAgentLabel(options.agentId)} ${setupOperationLabel(options.operation)}`,
    status: ok ? "success" : "error",
    started_at: options.startedAt / 1000,
    ended_at: endedAt / 1000,
    latency_ms: endedAt - options.startedAt,
    attributes: {
      operation: options.operation,
      agent: agentAlias,
      error: errorMessage || undefined
    }
  }).catch(() => undefined);
  await emitObservabilitySpan({
    configDir: storage.paths.configDir,
    trace_id: traceId,
    span_id: rootSpanId,
    session_id: traceId,
    agent_id: options.agentId,
    agent_alias: agentAlias,
    source: "armorer-setup",
    span_type: "setup",
    name: setupOperationLabel(options.operation),
    status: ok ? "success" : "error",
    started_at: options.startedAt / 1000,
    ended_at: endedAt / 1000,
    latency_ms: endedAt - options.startedAt,
    input: redactedInput,
    output: redactedResult,
    payload: {
      operation: options.operation,
      error: errorMessage || undefined
    }
  }).catch(() => undefined);
  const status = recordValue(options.result)?.status || recordValue(options.result)?.message || (ok ? "completed" : "failed");
  await emitObservabilitySpan({
    configDir: storage.paths.configDir,
    trace_id: traceId,
    span_id: stableTraceId(traceId, "result"),
    parent_span_id: rootSpanId,
    session_id: traceId,
    agent_id: options.agentId,
    agent_alias: agentAlias,
    source: "armorer-setup",
    span_type: options.operation,
    name: "Setup result",
    status: ok ? "success" : "error",
    started_at: endedAt / 1000,
    ended_at: endedAt / 1000,
    latency_ms: 0,
    output: redactedResult,
    payload: {
      status,
      error: errorMessage || undefined
    }
  }).catch(() => undefined);
  const jobId = typeof recordValue(options.result)?.job_id === "string" ? String(recordValue(options.result)?.job_id) : "";
  if (jobId) {
    await emitObservabilitySpan({
      configDir: storage.paths.configDir,
      trace_id: traceId,
      span_id: stableTraceId(traceId, "linked-job", jobId),
      parent_span_id: rootSpanId,
      session_id: traceId,
      agent_id: options.agentId,
      agent_alias: agentAlias,
      source: "armorer-setup",
      span_type: "linked_job",
      name: `Job: ${setupOperationLabel(options.operation)}`,
      status: ok ? "observed" : "error",
      started_at: endedAt / 1000,
      ended_at: endedAt / 1000,
      latency_ms: 0,
      output: {
        job_id: jobId,
        status: recordValue(options.result)?.status || (ok ? "started" : "failed"),
        message: recordValue(options.result)?.message,
      },
      payload: {
        job_id: jobId,
        job_trace_id: `job:${jobId}`,
        job_type: options.operation,
        initiator: "ui",
      },
    }).catch(() => undefined);
  }
}

function displayAgentLabel(agentId: string): string {
  const lowered = String(agentId || "").toLowerCase();
  if (lowered === "openclaw") return "OpenClaw";
  if (lowered === "nanoclaw") return "NanoClaw";
  return agentId || "Managed app";
}

function setupOperationLabel(operation: string): string {
  return String(operation || "setup")
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function chatHistoryLines(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.slice(-10).flatMap((entry) => {
    const record = recordValue(entry);
    if (!record) return [];
    const role = String(record.role || "").trim();
    const text = String(record.text || "").trim();
    if (!role || !text) return [];
    return [`${role}: ${redactLikelySecrets(text)}`];
  });
}

function redactLikelySecrets(text: string, explicitSecret = ""): string {
  let next = String(text || "");
  if (explicitSecret) next = next.split(explicitSecret).join("[secret redacted]");
  next = next.replace(/(api[_-]?key|token|secret|password)\s*[:=]\s*([^\s,;]+)/gi, "$1=[secret redacted]");
  next = next.replace(/\b(sk-[a-zA-Z0-9_-]{12,}|xox[baprs]-[a-zA-Z0-9-]{12,}|[0-9]{8,10}:[A-Za-z0-9_-]{20,})\b/g, "[secret redacted]");
  return next;
}

function redactUnknown(value: unknown, explicitSecret = ""): unknown {
  if (typeof value === "string") return redactLikelySecrets(value, explicitSecret);
  if (Array.isArray(value)) return value.map((entry) => redactUnknown(entry, explicitSecret));
  const record = recordValue(value);
  if (!record) return value;
  return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, redactUnknown(entry, explicitSecret)]));
}

function installIntentLines(value: unknown): string[] {
  const intent = recordValue(value);
  if (!intent || String(intent.type || "") !== "install_agent") return [];
  const agent = String(intent.agent || "").trim();
  const alias = String(intent.alias || agent).trim();
  if (!agent) return [];
  return [
    "Armorer UI intent: install_agent.",
    `Selected agent: ${agent}.`,
    `Requested alias: ${alias || agent}.`,
    "The user clicked Install with Armorer, which authorizes starting the install job for this selected agent.",
    "Use Armorer setup summary tools for facts about readiness, options, defaults, and credentials; do not invent unsupported setup fields.",
    "After the install job completes, immediately inspect setup for the installed alias.",
    "If setup is required, continue into an agent-led setup interview in chat instead of reporting that install alone is done.",
    "Do not treat setup defaults as user choices; decide the next useful setup question from the structured setup summary.",
    "Only ask for a provider credential after the user has explicitly selected that provider and model.",
    "Ask one setup question at a time and explain what value is needed.",
    "Before applying setup or starting the agent, present a final review and ask for confirmation. Only apply setup after explicit user confirmation.",
  ];
}

function sensitiveInput(value: unknown): { label: string; value: string } | null {
  const record = recordValue(value);
  if (!record) return null;
  const secret = String(record.value || "").trim();
  if (!secret) return null;
  return {
    label: String(record.label || "requested secret").trim() || "requested secret",
    value: secret,
  };
}

export async function chatPayload(body: Record<string, unknown>) {
  const startedAt = Date.now();
  const prompt = String(body.prompt || "").trim();
  if (!prompt) return { ok: false, message: "Missing prompt." };
  const sessionId = String(body.sessionId || body.session_id || "web").trim() || "web";
  const surface = String(body.surface || "manager").trim() || "manager";
  const storage = coreStorage();
  const secret = sensitiveInput(body.sensitiveInput);
  const history = chatHistoryLines(body.history);
  const displayText = String(body.displayText || prompt).trim();
  const intentLines = installIntentLines(body.intent);
  const actionResponse = recordValue(body.actionResponse);
  const effectivePrompt = [
    ...intentLines,
    history.length ? `Recent redacted Manager transcript:\n${history.join("\n")}` : "",
    actionResponse ? `Structured UI action response:\n${JSON.stringify(actionResponse)}` : "",
    secret
      ? [
          `Sensitive input supplied for ${secret.label}.`,
          "Use it only for the requested credential or setup tool call.",
          "Never repeat or print this value in the response, logs, review summary, or tool output.",
          `Sensitive value: ${secret.value}`,
        ].join("\n")
      : "",
    "Current user message:",
    prompt,
  ].filter(Boolean).join("\n\n");
  const redactedEffectivePrompt = redactLikelySecrets(effectivePrompt, secret?.value || "");
  const traceId = stableTraceId("armorer-chat", surface, sessionId, String(startedAt));
  const rootSpanId = stableTraceId(traceId, "agent-turn");
  const recoveryRunId = String(body.runId || body.run_id || stableTraceId("recovery", sessionId, String(startedAt))).trim();
  const { armorerAgentToolNames, createArmorerFlueHarness } = await import("@armorer/agent-flue");
  const harness = createArmorerFlueHarness({
    storage,
    observabilityParent: {
      parentTraceId: traceId,
      parentSpanId: rootSpanId,
      initiator: "armorer-agent",
      initiatorSessionId: sessionId,
      emitLinkSpan: false,
    },
  });
  const sessionMetadata = JSON.parse(JSON.stringify({
    ...(recordValue(body.intent) || {}),
    ...(actionResponse ? { action_response: actionResponse } : {}),
    surface,
    display_text: displayText,
    recovery_run_id: recoveryRunId
  }));
  const startRun = () => harness.startRun({
    session: {
      id: sessionId,
      source: "web",
      metadata: sessionMetadata,
    },
    prompt: effectivePrompt,
  });
  const response = armorerRecoveryEnabled()
    ? await runWithRecovery(
        getRecoveryOrchestrator({ storage }),
        recoveryRunId,
        "nanoclaw",
        startRun,
        {
          alias: "nanoclaw",
          source: "chatPayload",
          metadata: { surface, session_id: sessionId }
        }
      )
    : await startRun();
  const message = redactLikelySecrets(String(response.message || "").trim(), secret?.value || "");
  const safeResponse = redactUnknown({
    ...response,
    message,
  }, secret?.value || "") as typeof response;
  const latencyMs = Date.now() - startedAt;
  await emitObservabilityTrace({
    configDir: storage.paths.configDir,
    trace_id: traceId,
    trace_type: "armorer_agent_chat",
    session_id: sessionId,
    agent_id: "armorer",
    agent_alias: "armorer",
    source: "armorer-agent",
    kind: "chat_turn",
    name: surface.startsWith("agent:") ? `Armorer agent chat: ${surface.slice("agent:".length)}` : "Armorer Agent chat",
    status: message ? "observed" : "error",
    started_at: startedAt / 1000,
    ended_at: Date.now() / 1000,
    latency_ms: latencyMs,
    provider: "flue",
    model: "armorer-flue-harness",
    attributes: {
      surface,
      turn_source: "web",
      tool_count: armorerAgentToolNames().length,
      message_count: 2,
    },
  }).catch(() => undefined);
  await recordArmorerChatSpans({
    storage,
    traceId,
    sessionId,
    startedAt,
    latencyMs,
    surface,
    userText: redactLikelySecrets(displayText, secret?.value || ""),
    effectivePrompt: redactedEffectivePrompt,
    response: safeResponse,
    message,
  });
  await emitObservabilityEvent({
    configDir: storage.paths.configDir,
    trace_id: traceId,
    session_id: sessionId,
    agent_id: "armorer",
    agent_alias: "armorer",
    source: "armorer-agent",
    event_type: "message",
    subtype: "user",
    severity: "info",
    message: redactLikelySecrets(displayText, secret?.value || ""),
    ts: startedAt / 1000,
    provider: "flue",
    model: "armorer-flue-harness",
    payload: {
      surface,
      role: "user",
    },
  }).catch(() => undefined);
  await emitObservabilityEvent({
    configDir: storage.paths.configDir,
    trace_id: traceId,
    session_id: sessionId,
    agent_id: "armorer",
    agent_alias: "armorer",
    source: "armorer-agent",
    event_type: "message",
    subtype: "assistant",
    severity: message ? "info" : "warning",
    message: message || "Armorer Agent returned an empty response.",
    ts: Date.now() / 1000,
    latency_ms: latencyMs,
    provider: "flue",
    model: "armorer-flue-harness",
    payload: {
      surface,
      role: "assistant",
    },
  }).catch(() => undefined);
  await recordTrainingTrace({
    session_id: sessionId,
    messages: [
      { role: "user", content: redactLikelySecrets(prompt, secret?.value || "") },
      { role: "assistant", content: message },
    ],
    provider: "flue",
    model: "armorer-flue-harness",
    system_prompt: "Armorer TypeScript Flue manager chat harness",
    task_type: "manager_chat",
    tool_names_exposed: armorerAgentToolNames(),
    attempts: [{ attempt: 1, input: redactedEffectivePrompt, response_payload: safeResponse, backend: "flue" }],
    final_response: message,
    outcome: message ? "success" : "empty_final",
    failure_labels: message ? [] : ["empty_final"],
    configDir: storage.paths.configDir,
  });
  await appendChatMessages({
    storage,
    surface,
    sessionId,
    messages: [
      { role: "user", text: redactLikelySecrets(displayText, secret?.value || "") },
      { role: "assistant", text: message },
    ],
    metadata: JSON.parse(JSON.stringify({
      ...(recordValue(body.intent) || {}),
      ...(actionResponse ? { action_response: actionResponse } : {}),
    })),
  });
  const recoveryEvents = armorerRecoveryEnabled()
    ? await recoveryEventsForRun(recoveryRunId, storage.paths.configDir).catch(() => [])
    : [];
  const recoveryChain = recoveryEvents.length
    ? {
        triggered: true,
        run_id: recoveryRunId,
        events: recoveryEvents,
        finalStatus: recoveryEvents[recoveryEvents.length - 1]?.status || "observed",
      }
    : undefined;
  return {
    ok: true,
    task_id: `ts-chat:${sessionId}`,
    ...(recoveryChain ? { recovery_chain: recoveryChain } : {}),
    ...safeResponse,
  };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | null = null;
  return Promise.race([
    promise,
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), timeoutMs);
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function recordArmorerChatSpans(options: {
  storage: ArmorerCoreStorage;
  traceId: string;
  sessionId: string;
  startedAt: number;
  latencyMs: number;
  surface: string;
  userText: string;
  effectivePrompt: string;
  response: unknown;
  message: string;
}) {
  const endedAt = options.startedAt + options.latencyMs;
  const rootSpanId = stableTraceId(options.traceId, "agent-turn");
  const common = {
    configDir: options.storage.paths.configDir,
    trace_id: options.traceId,
    session_id: options.sessionId,
    agent_id: "armorer",
    agent_alias: "armorer",
    source: "armorer-agent",
    provider: "flue",
    model: "armorer-flue-harness",
  };
  await emitObservabilitySpan({
    ...common,
    span_id: rootSpanId,
    span_type: "agent_turn",
    name: "Armorer Agent turn",
    status: options.message ? "success" : "error",
    started_at: options.startedAt / 1000,
    ended_at: endedAt / 1000,
    latency_ms: options.latencyMs,
    input: { user: options.userText },
    output: { assistant: options.message },
    attributes: { surface: options.surface },
  }).catch(() => undefined);
  await emitObservabilitySpan({
    ...common,
    span_id: stableTraceId(options.traceId, "input"),
    parent_span_id: rootSpanId,
    span_type: "input",
    name: "User input",
    status: "observed",
    started_at: options.startedAt / 1000,
    ended_at: options.startedAt / 1000,
    latency_ms: 0,
    input: { text: options.userText },
  }).catch(() => undefined);
  await emitObservabilitySpan({
    ...common,
    span_id: stableTraceId(options.traceId, "prompt-context"),
    parent_span_id: rootSpanId,
    span_type: "prompt_context",
    name: "Prompt context",
    status: "observed",
    started_at: (options.startedAt + 1) / 1000,
    ended_at: (options.startedAt + 1) / 1000,
    latency_ms: 0,
    input: { prompt: options.effectivePrompt },
  }).catch(() => undefined);
  await emitObservabilitySpan({
    ...common,
    span_id: stableTraceId(options.traceId, "model-call"),
    parent_span_id: rootSpanId,
    span_type: "model_call",
    name: "Flue model turn",
    status: options.message ? "success" : "error",
    started_at: options.startedAt / 1000,
    ended_at: endedAt / 1000,
    latency_ms: options.latencyMs,
    output: { response: options.message },
    payload: { response: redactUnknown(options.response, "") },
  }).catch(() => undefined);
  const flueEvents = compactFlueEventsForTimeline(extractFlueEvents(options.response));
  for (const [index, event] of flueEvents.entries()) {
    const spanTime = (options.startedAt + Math.min(options.latencyMs, 10 + index * 25)) / 1000;
    const label = flueEventLabel(event, index);
    const spanId = stableTraceId(options.traceId, "flue", String(index), JSON.stringify(event).slice(0, 200));
    await emitObservabilitySpan({
      ...common,
      span_id: spanId,
      parent_span_id: rootSpanId,
      span_type: flueSpanType(event),
      name: label,
      status: flueEventHasError(event) ? "error" : "observed",
      started_at: spanTime,
      ended_at: spanTime + 0.001,
      latency_ms: 1,
      input: flueEventInput(event),
      output: flueEventOutput(event),
      payload: { raw_event: event },
    }).catch(() => undefined);
    const linkedJob = linkedJobFromFlueEvent(event);
    if (linkedJob) {
      await emitObservabilitySpan({
        ...common,
        span_id: stableTraceId(options.traceId, "linked-job", linkedJob.job_id, spanId),
        parent_span_id: spanId,
        span_type: "linked_job",
        name: `Job: ${linkedJob.type || linkedJob.job_id}`,
        status: linkedJob.ok === false ? "error" : "observed",
        started_at: spanTime + 0.002,
        ended_at: spanTime + 0.003,
        latency_ms: 1,
        input: {
          tool: String(event.toolName || event.tool_name || ""),
          job_id: linkedJob.job_id,
        },
        output: {
          job_id: linkedJob.job_id,
          status: linkedJob.status || (linkedJob.ok === false ? "failed" : "started"),
          returncode: linkedJob.returncode,
          message: linkedJob.message,
        },
        payload: {
          job_id: linkedJob.job_id,
          job_trace_id: `job:${linkedJob.job_id}`,
          job_type: linkedJob.type || "",
          initiator: "armorer-agent",
        },
      }).catch(() => undefined);
    }
  }
  await emitObservabilitySpan({
    ...common,
    span_id: stableTraceId(options.traceId, "output"),
    parent_span_id: rootSpanId,
    span_type: "output",
    name: "Assistant output",
    status: options.message ? "success" : "warning",
    started_at: endedAt / 1000,
    ended_at: endedAt / 1000,
    latency_ms: 0,
    output: { text: options.message || "Armorer Agent returned an empty response." },
  }).catch(() => undefined);
}

function linkedJobFromFlueEvent(event: Record<string, unknown>): { job_id: string; type?: string; status?: string; ok?: boolean; returncode?: number | null; message?: string } | null {
  if (String(event.armorer_span_type || "") !== "tool_call") return null;
  const candidates: unknown[] = [event.result, event.output_text, recordValue(event.result_event)?.result];
  for (const candidate of candidates) {
    const parsed = parseMaybeJson(candidate);
    const job = extractJobRecordLike(parsed);
    if (job) return job;
  }
  return null;
}

function extractJobRecordLike(value: unknown): { job_id: string; type?: string; status?: string; ok?: boolean; returncode?: number | null; message?: string } | null {
  const record = recordValue(value);
  if (!record) return null;
  if (typeof record.job_id === "string" && record.job_id.trim()) {
    return {
      job_id: record.job_id.trim(),
      type: typeof record.type === "string" ? record.type : undefined,
      status: typeof record.status === "string" ? record.status : undefined,
      ok: typeof record.ok === "boolean" ? record.ok : undefined,
      returncode: typeof record.returncode === "number" ? record.returncode : record.returncode === null ? null : undefined,
      message: typeof record.message === "string" ? record.message : undefined,
    };
  }
  for (const key of ["data", "result", "payload"]) {
    const nested = extractJobRecordLike(record[key]);
    if (nested) return nested;
  }
  return null;
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  let text = value.trim();
  const fenced = text.match(/^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i);
  if (fenced) text = fenced[1].trim();
  if (!/^[\[{]/.test(text)) return value;
  try {
    return JSON.parse(text);
  } catch {
    return value;
  }
}

function extractFlueEvents(response: unknown): Record<string, unknown>[] {
  const record = recordValue(response);
  const candidates = [
    record?.flue_events,
    record?.events,
    recordValue(record?.data)?.flue_events,
    recordValue(record?.data)?.events,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate.flatMap((event) => recordValue(event) ? [redactUnknown(event, "") as Record<string, unknown>] : []);
  }
  return [];
}

function flueSpanType(event: Record<string, unknown>): string {
  const explicit = String(event.armorer_span_type || "").trim();
  if (explicit) return explicit;
  const eventType = flueEventType(event).toLowerCase();
  if (/thinking|reasoning/.test(eventType)) return "thinking";
  if (/^tool_(call|start|result)$|function_call|function call/.test(eventType)) return "tool_call";
  if (eventType === "turn") return "model_event";
  if (/model|llm|completion|provider|text_stream|message_delta|content_delta|output_delta|response_delta/.test(eventType)) return "model_event";
  if (/error|exception|failed/.test(eventType)) return "error";
  if (flueEventHasError(event)) return "error";
  return "raw_flue_event";
}

function flueEventHasError(event: Record<string, unknown>): boolean {
  if (event.isError === true || event.error === true) return true;
  for (const key of ["error", "exception", "failure", "failed", "message", "status"]) {
    const value = event[key];
    if (typeof value === "string" && /error|exception|failed/.test(value.toLowerCase())) return true;
  }
  return false;
}

function flueEventLabel(event: Record<string, unknown>, index: number): string {
  const explicit = String(event.armorer_label || "").trim();
  if (explicit) return explicit.length > 72 ? `${explicit.slice(0, 69)}...` : explicit;
  const label = String(event.type || event.event || event.name || event.kind || "").trim();
  if (label) return label.length > 72 ? `${label.slice(0, 69)}...` : label;
  return `Raw Flue event ${index + 1}`;
}

function compactFlueEventsForTimeline(events: Record<string, unknown>[]): Record<string, unknown>[] {
  const compacted: Record<string, unknown>[] = [];
  const pendingTools = new Map<string, Record<string, unknown>>();
  let stream: {
    kind: "thinking" | "text";
    label: string;
    spanType: string;
    eventTypes: string[];
    chunks: string[];
    count: number;
    first: Record<string, unknown>;
    last: Record<string, unknown>;
  } | null = null;

  const flush = () => {
    if (!stream) return;
    const text = stream.chunks.join("");
    compacted.push({
      armorer_compacted: true,
      armorer_label: stream.label,
      armorer_span_type: stream.spanType,
      type: stream.kind === "thinking" ? "thinking_stream" : "text_stream",
      event_count: stream.count,
      event_types: Array.from(new Set(stream.eventTypes.filter(Boolean))),
      text,
      preview: text.length > 1600 ? `${text.slice(0, 1600)}...` : text,
      first_event: stream.first,
      last_event: stream.last,
    });
    stream = null;
  };

  for (const event of events) {
    const type = flueEventType(event).toLowerCase();
    const toolCallId = String(event.toolCallId || event.tool_call_id || "").trim();
    if (type === "tool_start" && toolCallId) {
      flush();
      pendingTools.set(toolCallId, event);
      continue;
    }
    if ((type === "tool_call" || type === "tool_result") && toolCallId) {
      flush();
      const start = pendingTools.get(toolCallId);
      if (start) pendingTools.delete(toolCallId);
      compacted.push(compactToolEvent(start, event));
      continue;
    }

    const deltaKind = flueDeltaKind(event);
    if (!deltaKind) {
      flush();
      compacted.push(event);
      continue;
    }
    const eventType = flueEventType(event);
    const chunk = flueEventTextChunk(event);
    if (!stream || stream.kind !== deltaKind) {
      flush();
      stream = {
        kind: deltaKind,
        label: deltaKind === "thinking" ? "Thinking" : "Assistant text stream",
        spanType: deltaKind === "thinking" ? "thinking" : "model_event",
        eventTypes: [],
        chunks: [],
        count: 0,
        first: event,
        last: event,
      };
    }
    stream.count += 1;
    stream.last = event;
    stream.eventTypes.push(eventType);
    if (chunk) stream.chunks.push(chunk);
  }
  flush();
  for (const start of pendingTools.values()) {
    compacted.push(compactToolEvent(start, null));
  }
  return compacted;
}

function flueDeltaKind(event: Record<string, unknown>): "thinking" | "text" | null {
  const type = flueEventType(event).toLowerCase();
  if (/thinking|reasoning/.test(type)) return "thinking";
  if (/text_delta|message_delta|content_delta|output_delta|response_delta/.test(type)) return "text";
  return null;
}

function flueEventType(event: Record<string, unknown>): string {
  return String(event.type || event.event || event.name || event.kind || "").trim();
}

function flueEventTextChunk(event: Record<string, unknown>): string {
  for (const key of ["delta", "text", "content", "message", "value", "chunk"]) {
    const value = event[key];
    if (typeof value === "string") return value;
  }
  const nested = recordValue(event.delta) || recordValue(event.data) || recordValue(event.message) || recordValue(event.content);
  if (nested) {
    for (const key of ["text", "content", "message", "value"]) {
      const value = nested[key];
      if (typeof value === "string") return value;
    }
  }
  return "";
}

function compactToolEvent(start: Record<string, unknown> | undefined, result: Record<string, unknown> | null): Record<string, unknown> {
  const source = result || start || {};
  const toolName = String(source.toolName || source.tool_name || start?.toolName || start?.tool_name || "tool").trim();
  const toolCallId = String(source.toolCallId || source.tool_call_id || start?.toolCallId || start?.tool_call_id || "").trim();
  const args = start && "args" in start ? start.args : source.args;
  const resultPayload = result ? result.result ?? result.output ?? result.response ?? result : null;
  const outputText = result ? flueToolResultText(resultPayload) : "Tool started, but no result event was captured.";
  const isError = Boolean(result?.isError || result?.error || resultPayload && typeof resultPayload === "object" && !Array.isArray(resultPayload) && (resultPayload as Record<string, unknown>).isError);
  return {
    armorer_compacted: true,
    armorer_label: `Tool: ${toolName}`,
    armorer_span_type: "tool_call",
    type: "tool_call_compact",
    toolName,
    toolCallId,
    isError,
    args: args ?? {},
    result: resultPayload ?? {},
    input_text: [`Tool: ${toolName}`, "", "Arguments:", fencedJson(args ?? {})].join("\n"),
    output_text: outputText,
    start_event: start || {},
    result_event: result || {},
  };
}

function flueEventInput(event: Record<string, unknown>): unknown {
  const type = String(event.armorer_span_type || flueSpanType(event)).toLowerCase();
  if (type === "tool_call") {
    return { text: String(event.input_text || ["Tool call", "", fencedJson(event.args ?? {})].join("\n")) };
  }
  if (type === "thinking") {
    return {};
  }
  if (String(event.type || "") === "operation_start") {
    return { text: `Operation: ${String(event.operationKind || "prompt")}\nRun: ${String(event.runId || "")}`.trim() };
  }
  return {};
}

function flueEventOutput(event: Record<string, unknown>): unknown {
  const type = String(event.armorer_span_type || flueSpanType(event)).toLowerCase();
  if (type === "thinking") {
    const text = String(event.preview || event.text || event.content || "").trim();
    return text ? { text } : {};
  }
  if (type === "tool_call") {
    return { text: String(event.output_text || flueToolResultText(event.result)) };
  }
  if (String(event.type || "") === "text_stream") {
    const text = String(event.preview || event.text || "").trim();
    return text ? { text } : {};
  }
  if (String(event.type || "") === "turn") {
    const usage = recordValue(event.usage);
    const cost = recordValue(usage?.cost);
    const lines = [
      `Model: ${String(event.model || "unknown")}`,
      `Stop reason: ${String(event.stopReason || "unknown")}`,
      `Duration: ${Number(event.durationMs || 0)}ms`,
      usage?.input !== undefined ? `Input tokens: ${String(usage.input)}` : "",
      usage?.output !== undefined ? `Output tokens: ${String(usage.output)}` : "",
      cost?.total !== undefined ? `Cost: $${Number(cost.total).toFixed(6)}` : "",
    ].filter(Boolean);
    return { text: lines.join("\n") };
  }
  if (event.error) {
    return { text: typeof event.error === "string" ? event.error : fencedJson(event.error) };
  }
  return {};
}

function flueToolResultText(value: unknown): string {
  const record = recordValue(value);
  const content = record?.content;
  if (Array.isArray(content)) {
    const text = content.flatMap((entry) => {
      const item = recordValue(entry);
      if (!item) return [];
      return typeof item.text === "string" ? [item.text] : [];
    }).join("\n\n").trim();
    if (text) return formatMaybeJsonText(text);
  }
  for (const key of ["text", "message", "output", "response", "result"]) {
    const entry = record?.[key];
    if (typeof entry === "string") return formatMaybeJsonText(entry);
  }
  if (typeof value === "string") return formatMaybeJsonText(value);
  return fencedJson(value ?? {});
}

function fencedJson(value: unknown): string {
  return `\`\`\`json\n${JSON.stringify(value ?? {}, null, 2)}\n\`\`\``;
}

function formatMaybeJsonText(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (!/^[\[{]/.test(trimmed)) return value;
  try {
    return fencedJson(JSON.parse(trimmed));
  } catch {
    return value;
  }
}

function stableTraceId(...parts: string[]) {
  return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);
}

function storedChatMessagePayload(message: { role: string; text: string; ts?: number }) {
  return {
    role: message.role,
    text: message.text,
    ts: message.ts,
  };
}

function storedChatSessionPayload(session: Awaited<ReturnType<typeof readChatSession>> extends infer T ? NonNullable<T> : never) {
  return {
    id: session.id,
    session_id: session.id,
    surface: session.surface,
    title: session.title,
    updated_at: session.updated_at,
    created_at: session.created_at,
    messages: session.messages.map(storedChatMessagePayload),
    metadata: session.metadata || {},
  };
}

export async function chatHistoryPayload(searchParams: URLSearchParams) {
  const storage = coreStorage();
  const surface = String(searchParams.get("surface") || "manager").trim() || "manager";
  const sessionId = String(searchParams.get("sessionId") || searchParams.get("session_id") || "").trim();
  const limit = Number(searchParams.get("limit") || 20);
  const sessions = await listChatSessions(storage, surface, Number.isFinite(limit) ? limit : 20);
  const session = sessionId ? await readChatSession(storage, surface, sessionId) : null;
  return {
    ok: true,
    surface,
    session_id: sessionId || "",
    messages: session?.messages.map(storedChatMessagePayload) || [],
    session: session ? storedChatSessionPayload(session) : null,
    sessions: sessions.map(storedChatSessionPayload),
  };
}

export async function saveChatHistoryPayload(body: Record<string, unknown>) {
  const storage = coreStorage();
  const surface = String(body.surface || "manager").trim() || "manager";
  const sessionId = String(body.sessionId || body.session_id || "web").trim() || "web";
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  const messages = rawMessages.flatMap((entry) => {
    const record = recordValue(entry);
    if (!record) return [];
    return [{
      role: String(record.role || "system"),
      text: redactLikelySecrets(String(record.text || "")),
      ts: Number(record.ts || 0) || undefined,
    }];
  });
  const session = await upsertChatSession({
    storage,
    surface,
    sessionId,
    messages,
    title: String(body.title || "").trim(),
    metadata: recordValue(body.metadata) || {},
  });
  return {
    ok: true,
    session: storedChatSessionPayload(session),
  };
}

export async function renameChatHistoryPayload(body: Record<string, unknown>) {
  const storage = coreStorage();
  const surface = String(body.surface || "manager").trim() || "manager";
  const sessionId = String(body.sessionId || body.session_id || "").trim();
  const title = String(body.title || "").trim();
  if (!sessionId) return { ok: false, message: "Missing session id." };
  if (!title) return { ok: false, message: "Missing chat title." };
  const session = await renameChatSession({ storage, surface, sessionId, title });
  if (!session) return { ok: false, message: "Chat not found." };
  return {
    ok: true,
    session: storedChatSessionPayload(session),
  };
}

export async function deleteChatHistoryPayload(searchParams: URLSearchParams) {
  const storage = coreStorage();
  const surface = String(searchParams.get("surface") || "manager").trim() || "manager";
  const sessionId = String(searchParams.get("sessionId") || searchParams.get("session_id") || "").trim();
  if (!sessionId) return { ok: false, message: "Missing session id." };
  const deleted = await deleteChatSession(storage, surface, sessionId);
  return {
    ok: true,
    deleted,
    session_id: sessionId,
  };
}

function dashboardUrl(origin: string, agentId: string, alias: string): string {
  const normalized = String(agentId || "").toLowerCase();
  if (!origin) return "";
  if (normalized === "openclaw") return `${origin.replace(/\/+$/, "")}/native/openclaw/${encodeURIComponent(alias)}/`;
  if (normalized === "influencerpy") return `${origin.replace(/\/+$/, "")}/native/influencerpy/${encodeURIComponent(alias)}/`;
  return "";
}

function repoRoot(): string {
  let current = process.cwd();
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(join(current, "catalog", "playbooks"))) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return resolve(process.cwd(), "..", "..");
}
