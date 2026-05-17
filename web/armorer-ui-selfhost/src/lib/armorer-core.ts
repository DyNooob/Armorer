import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  ArmorerConfigStore,
  ArmorerCoreStorage,
  ArmorerJobRunner,
  appendChatMessages,
  applyNanoclawSetup,
  applyOpenclawSetup,
  armorerVaultRuntimeSummary,
  armorerVaultSummary,
  armorerChannelRuntimeStatus,
  deleteArmorerVaultCustomSecret,
  deleteChatSession,
  deleteArmorerVaultModelCredential,
  ensureArmorerChannelRuntime,
  fetchProviderModels,
  getInstalledAgentDetails,
  installNanoclawProviderAddon,
  listInstalledAgents,
  nanoclawSetupSummary,
  openclawProviderAuthAction,
  openclawProviderAuthStatus,
  openclawSetupSummary,
  recordTrainingTrace,
  revealSecretValue,
  listChatSessions,
  listArmorerAppSpecs,
  readChatSession,
  renameChatSession,
  runtimeEventsSummary,
  saveOpenclawSecret,
  sanitizeJobForDisplay,
  settingsSummary,
  startNanoclawTelegramPairing,
  startArmorerChannelPairing,
  startArmorerVaultTelegramPairing,
  syncArmorerChannelPairings,
  startLifecycleJob,
  syncTelegramSetup,
  syncTelegramShortcuts,
  unpairArmorerVaultTelegram,
  updateArmorerVaultChannels,
  updateArmorerVaultModelCredential,
  upsertArmorerVaultCustomSecret,
  upsertChatSession,
  updateSettings,
  verifyLlmConnection,
} from "@armorer/core";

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
  const llmProvider = String((await config.getKey("MODEL_PROVIDER")) || process.env.MODEL_PROVIDER || "").trim().toLowerCase();
  const llmModel = String((await config.getKey("Armorer_MODEL")) || (await config.getKey("ARMORER_MODEL")) || process.env.ARMORER_MODEL || "").trim();
  const requiredKey = STATUS_PROVIDER_KEYS[llmProvider] || "";
  const codexAuthPresent = Boolean(
    existsSync(join(homedir(), ".codex", "auth.json"))
    || (process.env.ARMORER_HOST_CODEX_DIR && existsSync(join(String(process.env.ARMORER_HOST_CODEX_DIR), "auth.json")))
    || (process.env.ARMORER_HOST_CODEX_LOGIN_HOME && existsSync(join(String(process.env.ARMORER_HOST_CODEX_LOGIN_HOME), ".codex", "auth.json")))
    || String(process.env.CODEX_ACCESS_TOKEN || "").trim()
    || String(process.env.OPENAI_API_KEY || "").trim()
  );
  const llmCredentialPresent = Boolean(
    llmProvider &&
      (llmProvider === "openai-codex" ? codexAuthPresent : !requiredKey || (await config.getKey(requiredKey)))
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

export async function actionPayload(action: ActionName, body: Record<string, unknown>) {
  const agent = String(body.agent || body.alias || "").trim();
  if (!agent) return { ok: false, message: "Missing agent." };
  if (action === "install" && !INSTALLABLE_AGENT_IDS.has(agent.toLowerCase())) {
    return { ok: false, message: `${agent} is coming soon and is not installable yet.` };
  }
  const storage = coreStorage();
  try {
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
  const alerts: unknown[] = [];
  return { ok: true, recent_alert_count: 0, alerts, items: alerts };
}

export async function runtimeEventsPayload(searchParams: URLSearchParams) {
  return runtimeEventsSummary({
    limit: Number(searchParams.get("limit") || 100),
    agent: searchParams.get("agent") || "",
    eventType: searchParams.get("event_type") || "",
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

export async function channelPairPayload(body: Record<string, unknown>) {
  if (body.channels && typeof body.channels === "object") {
    await updateSettings({ channels: body.channels as Record<string, unknown> });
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
  return revealSecretValue(searchParams.get("key") || "");
}

export async function settingsModelsPayload(searchParams: URLSearchParams) {
  return fetchProviderModels(searchParams.get("provider") || "");
}

export async function verifyLlmPayload(body: Record<string, unknown>) {
  return verifyLlmConnection(body);
}

export async function startCodexLoginPayload() {
  const storage = new ArmorerCoreStorage();
  const loginHome = String(process.env.ARMORER_HOST_CODEX_LOGIN_HOME || process.env.HOME || homedir()).trim() || homedir();
  const codexBin = String(process.env.ARMORER_CODEX_BIN || "codex").trim() || "codex";
  const result = await new ArmorerJobRunner(storage).runCommandJob({
    type: "codex_login",
    command: [codexBin, "login", "--device-auth"],
    description: "Starting Codex device authentication.",
    env: { HOME: loginHome },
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
  return applyOpenclawSetup(searchParams.get("agent") || "", body);
}

export async function openclawSecretPayload(searchParams: URLSearchParams, body: Record<string, unknown>) {
  return saveOpenclawSecret(searchParams.get("agent") || "", String(body.key || ""), String(body.value || ""));
}

export async function openclawProviderAuthPayload(searchParams: URLSearchParams) {
  return openclawProviderAuthStatus(searchParams.get("agent") || "", searchParams.get("provider") || "");
}

export async function openclawProviderAuthActionPayload(searchParams: URLSearchParams, body: Record<string, unknown>) {
  return openclawProviderAuthAction(searchParams.get("agent") || "", String(body.provider || searchParams.get("provider") || ""), body);
}

export async function nanoclawSetupPayload(searchParams: URLSearchParams) {
  return nanoclawSetupSummary(searchParams.get("agent") || "");
}

export async function applyNanoclawSetupPayload(searchParams: URLSearchParams, body: Record<string, unknown>) {
  return applyNanoclawSetup(searchParams.get("agent") || "", body, { storage: coreStorage() });
}

export async function nanoclawProviderAddonPayload(searchParams: URLSearchParams, body: Record<string, unknown>) {
  return installNanoclawProviderAddon(searchParams.get("agent") || "", String(body.provider || ""), { storage: coreStorage() });
}

export async function nanoclawTelegramPairPayload(searchParams: URLSearchParams) {
  return startNanoclawTelegramPairing(searchParams.get("agent") || "", { storage: coreStorage() });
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
    "Use the existing Armorer setup summary/apply tools as the source of truth; do not invent a separate setup schema.",
    "Before applying setup or starting the agent, present a final review and ask for confirmation.",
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
  const prompt = String(body.prompt || "").trim();
  if (!prompt) return { ok: false, message: "Missing prompt." };
  const sessionId = String(body.sessionId || body.session_id || "web").trim() || "web";
  const surface = String(body.surface || "manager").trim() || "manager";
  const storage = coreStorage();
  const secret = sensitiveInput(body.sensitiveInput);
  const history = chatHistoryLines(body.history);
  const displayText = String(body.displayText || prompt).trim();
  const intentLines = installIntentLines(body.intent);
  const effectivePrompt = [
    ...intentLines,
    history.length ? `Recent redacted Manager transcript:\n${history.join("\n")}` : "",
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
  const { armorerAgentToolNames, createArmorerFlueHarness } = await import("@armorer/agent-flue");
  const harness = createArmorerFlueHarness({ storage });
  const response = await withTimeout(
    harness.runTurn({
      session: {
        id: sessionId,
        source: "web",
        metadata: JSON.parse(JSON.stringify(recordValue(body.intent) || {})),
      },
      prompt: effectivePrompt,
    }),
    MANAGER_CHAT_TIMEOUT_MS,
    {
      status: "timeout",
      message: "Manager chat timed out while waiting for the configured provider. Check the selected provider/model credential in Settings, then retry."
    }
  );
  const message = redactLikelySecrets(String(response.message || "").trim(), secret?.value || "");
  const safeResponse = redactUnknown({
    ...response,
    message,
  }, secret?.value || "") as typeof response;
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
    metadata: JSON.parse(JSON.stringify(recordValue(body.intent) || {})),
  });
  return {
    ok: true,
    task_id: `ts-chat:${sessionId}`,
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
