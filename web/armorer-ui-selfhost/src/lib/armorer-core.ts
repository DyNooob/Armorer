import { readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  ArmorerConfigStore,
  ArmorerCoreStorage,
  applyNanoclawSetup,
  applyOpenclawSetup,
  armorerChannelRuntimeStatus,
  ensureArmorerChannelRuntime,
  fetchProviderModels,
  getInstalledAgentDetails,
  installNanoclawProviderAddon,
  listInstalledAgents,
  loginOneCliForArmorer,
  nanoclawSetupSummary,
  oneCliSettingsStatus,
  openclawProviderAuthAction,
  openclawProviderAuthStatus,
  openclawSetupSummary,
  recordTrainingTrace,
  revealSecretValue,
  resolvePlaybook,
  runtimeEventsSummary,
  saveOpenclawSecret,
  sanitizeJobForDisplay,
  settingsSummary,
  startNanoclawTelegramPairing,
  startArmorerChannelPairing,
  syncArmorerChannelPairings,
  startLifecycleJob,
  syncTelegramSetup,
  syncTelegramShortcuts,
  updateSettings,
  verifyLlmConnection,
} from "@armorer/core";

type ActionName = "install" | "run" | "stop" | "uninstall";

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
  const codexAuthPresent = existsSync(join(homedir(), ".codex", "auth.json"));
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
      const enriched = {
        ...agent,
        run_commands: details?.run_commands || [],
        dashboard_url: dashboardUrl(origin || "", agent.agent_id, agent.alias),
        dashboard_ready: false,
        dashboard_secure: false,
      };
      return enriched;
    }),
  );
  return { ok: true, count: agents.length, agents };
}

export async function supportedAgentsPayload(projectRoot = repoRoot()) {
  const playbookDir = resolve(projectRoot, "catalog", "playbooks");
  const agents = [];
  if (existsSync(playbookDir)) {
    for (const name of (await readdir(playbookDir)).filter((item) => item.endsWith(".yaml")).sort()) {
      const id = name.replace(/\.yaml$/, "");
      const playbook = resolvePlaybook(id, projectRoot);
      if (!playbook) continue;
      agents.push({
        id: playbook.id,
        aliases: [playbook.id],
        repo_url: playbook.repo_url,
        runtime_kind: playbook.runtime_kind || "docker-compose",
      });
    }
  }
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
  const storage = coreStorage();
  try {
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

export async function alertsPayload() {
  return { ok: true, recent_alert_count: 0, alerts: [] };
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

export async function oneCliSettingsPayload() {
  return oneCliSettingsStatus();
}

export async function loginOneCliSettingsPayload(body: Record<string, unknown>) {
  return loginOneCliForArmorer(String(body.api_key || body.apiKey || ""));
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

export async function chatPayload(body: Record<string, unknown>) {
  const prompt = String(body.prompt || "").trim();
  if (!prompt) return { ok: false, message: "Missing prompt." };
  const sessionId = String(body.sessionId || body.session_id || "web").trim() || "web";
  const storage = coreStorage();
  const { createArmorerFlueHarness } = await import("@armorer/agent-flue");
  const harness = createArmorerFlueHarness({ storage });
  const response = await harness.runTurn({
    session: {
      id: sessionId,
      source: "web",
      metadata: {},
    },
    prompt,
  });
  const message = String(response.message || "").trim();
  await recordTrainingTrace({
    session_id: sessionId,
    messages: [
      { role: "user", content: prompt },
      { role: "assistant", content: message },
    ],
    provider: "flue",
    model: "armorer-flue-harness",
    system_prompt: "Armorer TypeScript Flue manager chat harness",
    task_type: "manager_chat",
    tool_names_exposed: ["core status", "jobs list", "agents list", "agents get"],
    attempts: [{ attempt: 1, input: prompt, response_payload: response, backend: "flue" }],
    final_response: message,
    outcome: message ? "success" : "empty_final",
    failure_labels: message ? [] : ["empty_final"],
    configDir: storage.paths.configDir,
  });
  return {
    ok: true,
    task_id: `ts-chat:${sessionId}`,
    ...response,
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
