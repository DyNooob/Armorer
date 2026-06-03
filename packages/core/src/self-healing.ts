import {
  ArmorerConfigStore,
  armorerVaultRuntimeSummary,
  settingsSummary,
  type ArmorerConfigStoreOptions
} from "./config.js";
import { armorerGuardStatus, ensureArmorerGuard } from "./guard.js";
import { armorerChannelsSummary, syncArmorerChannelPairings } from "./channels.js";
import { armorerChannelRuntimeStatus, ensureArmorerChannelRuntime, runChannelRuntimeTick } from "./channel-runtime.js";
import { ensureObservabilityGatewayRuntime, observabilityGatewayStatus } from "./observability.js";
import { sanitizeJsonForDisplay } from "./redaction.js";
import { recordRecoveryEvent } from "./recovery/event-log.js";
import { resolveArmorerConfigDir } from "./storage.js";

export type ArmorerSelfHealComponent =
  | "llm"
  | "guard"
  | "vault"
  | "observability"
  | "telegram"
  | "channel_runtime";

export interface ArmorerSelfDiagnosticCheck {
  component: ArmorerSelfHealComponent;
  ok: boolean;
  severity: "info" | "warning" | "error";
  repairable: boolean;
  status: string;
  message: string;
  evidence: Record<string, unknown>;
}

export interface ArmorerSelfDiagnostics {
  ok: boolean;
  llm_ready: boolean;
  checked_at: string;
  config_dir: string;
  checks: ArmorerSelfDiagnosticCheck[];
  repairable_count: number;
  message: string;
}

export interface ArmorerSelfRepairOptions extends ArmorerConfigStoreOptions {
  components?: string[];
  runId?: string;
}

export async function armorerSelfDiagnostics(options: ArmorerConfigStoreOptions = {}): Promise<ArmorerSelfDiagnostics> {
  const configDir = resolveArmorerConfigDir(options.configDir);
  const checks: ArmorerSelfDiagnosticCheck[] = [];

  const settings = await settledRecord(() => settingsSummary(options));
  const sections = recordValue(settings.value?.sections);
  const llm = recordValue(sections?.llm);
  const llmReady = Boolean(llm?.credential_present && llm.provider && llm.model);
  checks.push({
    component: "llm",
    ok: llmReady,
    severity: llmReady ? "info" : "error",
    repairable: false,
    status: llmReady ? "ready" : "needs_user_configuration",
    message: llmReady
      ? `Armorer LLM is configured for ${String(llm?.provider || "provider")} / ${String(llm?.model || "model")}.`
      : "Armorer LLM is not fully configured; user credential/model input is required before autonomous repair can use the agent.",
    evidence: sanitizeRecord({ provider: llm?.provider, model: llm?.model, credential_present: llm?.credential_present, error: settings.error })
  });

  const guard = await settledRecord(() => armorerGuardStatus({ configDir }));
  const guardValue = recordValue(guard.value);
  const guardOk = Boolean(guardValue?.ok && guardValue.available && guardValue.enabled);
  checks.push({
    component: "guard",
    ok: guardOk,
    severity: guardOk ? "info" : "error",
    repairable: true,
    status: guardOk ? "ready" : String(guardValue?.status || "unhealthy"),
    message: guardOk ? "Armorer Guard is installed and enabled." : "Armorer Guard is not healthy; Armorer can try to ensure the external Guard binary and settings.",
    evidence: sanitizeRecord({ ...(guardValue || {}), error: guard.error })
  });

  const vault = await settledRecord(() => armorerVaultRuntimeSummary({ configDir }));
  const vaultValue = recordValue(vault.value);
  const vaultOk = Boolean(vaultValue?.ok);
  checks.push({
    component: "vault",
    ok: vaultOk,
    severity: vaultOk ? "info" : "error",
    repairable: true,
    status: vaultOk ? "ready" : String(recordValue(vaultValue?.gateway)?.status || "unhealthy"),
    message: vaultOk ? "Armorer Vault runtime is healthy." : "Armorer Vault runtime is not healthy; Armorer can reinitialize encrypted storage and gateway health.",
    evidence: sanitizeRecord({ ...(vaultValue || {}), error: vault.error })
  });

  const observability = await settledRecord(() => observabilityGatewayStatus({ configDir }));
  const observabilityValue = recordValue(observability.value);
  const observabilityRuntime = recordValue(observabilityValue?.runtime);
  const observabilityOk = Boolean(observabilityValue?.ok && observabilityRuntime?.ok !== false);
  checks.push({
    component: "observability",
    ok: observabilityOk,
    severity: observabilityOk ? "info" : "warning",
    repairable: true,
    status: observabilityOk ? "ready" : String(observabilityRuntime?.status || observabilityValue?.mode || "unhealthy"),
    message: observabilityOk ? "Armorer observability gateway is reachable." : "Armorer observability gateway is not healthy; Armorer can restart or re-ensure it.",
    evidence: sanitizeRecord({ ...(observabilityValue || {}), error: observability.error })
  });

  const channels = await settledRecord(() => armorerChannelsSummary({ configDir }));
  const channelsValue = recordValue(channels.value);
  const catalog = Array.isArray(channelsValue?.catalog) ? channelsValue.catalog.map(recordValue).filter(Boolean) : [];
  const telegram = catalog.find((entry) => entry?.key === "telegram");
  const telegramEnabled = Boolean(telegram?.enabled);
  const telegramConfigured = Boolean(telegram?.configured);
  const telegramPaired = Boolean(telegram?.paired);
  const telegramOk = !telegramEnabled || (telegramConfigured && telegramPaired);
  checks.push({
    component: "telegram",
    ok: telegramOk,
    severity: telegramOk ? "info" : "warning",
    repairable: telegramEnabled && telegramConfigured,
    status: !telegramEnabled ? "disabled" : telegramOk ? "paired" : telegramConfigured ? "needs_pairing" : "needs_token",
    message: telegramOk
      ? (telegramEnabled ? "Armorer Telegram is configured and paired." : "Armorer Telegram is disabled.")
      : "Armorer Telegram is enabled but not ready; Armorer can start pairing/sync when a token exists, but may need the user to send the pairing code.",
    evidence: sanitizeRecord({ telegram, error: channels.error })
  });

  const runtime = armorerChannelRuntimeStatus();
  const runtimeOk = !telegramEnabled || Boolean(runtime.started && !runtime.last_error);
  checks.push({
    component: "channel_runtime",
    ok: runtimeOk,
    severity: runtimeOk ? "info" : "warning",
    repairable: telegramEnabled && telegramConfigured,
    status: runtimeOk ? "running" : "needs_restart",
    message: runtimeOk ? "Armorer channel runtime is polling live adapters." : "Armorer channel runtime is not healthy; Armorer can restart its polling loop.",
    evidence: sanitizeRecord(runtime)
  });

  const repairableCount = checks.filter((check) => !check.ok && check.repairable).length;
  return {
    ok: checks.every((check) => check.ok),
    llm_ready: llmReady,
    checked_at: new Date().toISOString(),
    config_dir: configDir,
    checks,
    repairable_count: repairableCount,
    message: repairableCount
      ? `${repairableCount} Armorer subsystem issue(s) can be repaired automatically.`
      : checks.every((check) => check.ok) ? "Armorer self-check passed." : "Armorer self-check found issue(s) that need user input."
  };
}

export async function armorerSelfRepair(options: ArmorerSelfRepairOptions = {}): Promise<Record<string, unknown>> {
  const configDir = resolveArmorerConfigDir(options.configDir);
  const requested = new Set((options.components || []).map((item) => String(item || "").trim()).filter(Boolean));
  const before = await armorerSelfDiagnostics({ ...options, configDir });
  const runId = String(options.runId || `self-heal-${Date.now().toString(36)}`);
  const repairs: Record<string, unknown>[] = [];

  for (const check of before.checks) {
    if (check.ok || !check.repairable) continue;
    if (requested.size && !requested.has(check.component)) continue;
    const result = await repairComponent(check.component, { ...options, configDir }).catch((error) => ({
      ok: false,
      message: error instanceof Error ? error.message : String(error)
    }));
    const repair = sanitizeRecord({ component: check.component, ...result });
    repairs.push(repair);
    await recordRecoveryEvent({
      run_id: runId,
      subagent: "armorer",
      alias: "armorer",
      phase: result.ok === false ? "failed" : "succeeded",
      status: result.ok === false ? "failed" : "success",
      failure_class: `armorer_${check.component}_unhealthy`,
      strategy_id: `armorer-self-repair-${check.component}`,
      message: String(result.message || `${check.component} repair completed.`),
      details: repair
    }, configDir);
  }

  const after = await armorerSelfDiagnostics({ ...options, configDir });
  return {
    ok: after.ok,
    run_id: runId,
    before,
    repairs,
    after,
    message: after.ok
      ? "Armorer self-repair completed and all checked subsystems are healthy."
      : "Armorer self-repair completed, but some subsystem issues remain."
  };
}

async function repairComponent(component: ArmorerSelfHealComponent, options: ArmorerConfigStoreOptions): Promise<Record<string, unknown>> {
  if (component === "guard") {
    return { ...(await ensureArmorerGuard({ configDir: options.configDir, installIfMissing: true })), message: "Ensured Armorer Guard." };
  }
  if (component === "vault") {
    const store = new ArmorerConfigStore(options);
    await store.armorerVault.ensureFiles();
    const runtime = await armorerVaultRuntimeSummary(options);
    return { ok: Boolean(runtime.ok), runtime, message: "Ensured Armorer Vault runtime." };
  }
  if (component === "observability") {
    const runtime = await ensureObservabilityGatewayRuntime(options);
    const status = await observabilityGatewayStatus(options);
    return { ok: Boolean(status.ok), runtime, status, message: "Ensured Armorer observability gateway." };
  }
  if (component === "telegram" || component === "channel_runtime") {
    ensureArmorerChannelRuntime(options);
    const tick = await runChannelRuntimeTick(options);
    const sync = component === "telegram" ? await syncArmorerChannelPairings(options) : undefined;
    return { ok: !tick.lastError, runtime: armorerChannelRuntimeStatus(), sync, message: "Ensured Armorer channel runtime and Telegram sync." };
  }
  return { ok: false, message: `${component} cannot be repaired automatically.` };
}

async function settledRecord(fn: () => Promise<unknown>): Promise<{ value: Record<string, unknown> | null; error: string }> {
  try {
    return { value: recordValue(await fn()), error: "" };
  } catch (error) {
    return { value: null, error: error instanceof Error ? error.message : String(error) };
  }
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function sanitizeRecord(value: unknown): Record<string, unknown> {
  const sanitized = sanitizeJsonForDisplay(value as never);
  return recordValue(sanitized) || {};
}
