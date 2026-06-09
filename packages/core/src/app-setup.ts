import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { AppRegistryEntry, JobRecord, JsonObject } from "@armorer/shared";
import Database from "better-sqlite3";

import { agentBrowserEnv, agentBrowserEnvForAgentEntry, agentBrowserReadinessForAgent, ensureAgentBrowserPolicy } from "./agent-browser.js";
import { grantArmorerVaultConnection } from "./connections.js";
import { ArmorerConfigStore, findTelegramTokenOwnerConflict } from "./config.js";
import { codexAuthUsable, codexHostAuthEnv } from "./codex-auth.js";
import { assignedCredentialEnvKeySetForAgentEntry, assignedCredentialRuntimeEnvForAgentEntry } from "./credential-broker.js";
import { armorerGuardRuntimeEnv, armorerGuardStatus, defaultArmorerGuardSettings, loadArmorerGuardSettings } from "./guard.js";
import { runCommandJob } from "./jobs.js";
import { managedChannelGuardState } from "./managed-channel-guard.js";
import {
  inspectNanoclawInstallState,
  nanoclawCliSocketReady,
  nanoclawManagedRuntimeScript,
  nanoclawMaterializeLocalSecretsScript,
  nanoclawNormalizeRuntimePermissionsScript,
  nanoclawPinnedPnpmInstallCommand,
  nanoclawScrubLocalSecretsScript,
  nanoclawShortSocketPatchAndBuildScript,
  nanoclawSocketEnv,
  nanoclawTelegramGuardRuntimePatchScript,
  nanoclawUpgradeStateStampAndVerifyScript
} from "./nanoclaw-runtime.js";
import { compatibleManagedNodeEnv } from "./node-runtime.js";
import { ensureObservabilityGatewayRuntime, observabilityEnvForAgent } from "./observability.js";
import { readRegistry, writeRegistry } from "./registry.js";
import { listArmorerSkillCatalog } from "./skills.js";
import { ArmorerCoreStorage } from "./storage.js";

type JsonRecord = Record<string, unknown>;

interface SetupOptions {
  configDir?: string;
  storage?: ArmorerCoreStorage;
  waitForCompletion?: boolean;
  waitForPairingCodeMs?: number;
  telegramTokenValidator?: (token: string) => Promise<TelegramTokenValidation>;
}

interface TelegramTokenValidation {
  ok: boolean;
  bot_valid: boolean;
  username?: string;
  message?: string;
  status?: string;
  sanitized_error?: string;
}

type NanoclawTelegramAuthorization = { needs_repair: boolean; reason: string };

interface NanoclawTelegramDiagnostics {
  pairing_state: string;
  adapter_ready: boolean;
  authorization_ready: boolean;
  diagnostics: string[];
  can_retry: boolean;
  telegram_polling_conflict: boolean;
  runtime_error?: string;
  bot_valid?: boolean;
  polling_ready?: boolean;
}

function setupConfigOptions(options: SetupOptions): SetupOptions {
  return { ...options, configDir: options.configDir || options.storage?.paths.configDir };
}

const OPENCLAW_PROVIDER_KEYS: Record<string, string> = {
  "openai-codex": "",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  gemini: "GEMINI_API_KEY",
  google: "GEMINI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  groq: "GROQ_API_KEY",
  xai: "XAI_API_KEY",
  mistral: "MISTRAL_API_KEY",
  together: "TOGETHER_API_KEY",
  minimax: "MINIMAX_API_KEY",
  custom: "CUSTOM_LLM_API_KEY"
};

const OPENCLAW_PROVIDER_MODELS: Record<string, string[]> = {
  "openai-codex": ["gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5"],
  openai: ["gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5", "gpt-4.1"],
  anthropic: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
  gemini: ["gemini-3.1-pro-preview", "gemini-2.5-pro", "gemini-2.5-flash"],
  google: ["gemini-3.1-pro-preview", "gemini-2.5-pro", "gemini-2.5-flash"],
  openrouter: ["openai/gpt-5.5", "openai/gpt-5.4", "anthropic/claude-sonnet-4-6", "google/gemini-2.5-pro"],
  groq: ["llama-3.3-70b-versatile", "openai/gpt-oss-120b"],
  minimax: ["MiniMax-M3", "MiniMax-M2.7"],
  custom: []
};

const OPENCLAW_DEFAULT_MODELS: Record<string, string> = {
  "openai-codex": "gpt-5.5",
  openai: "gpt-5.5",
  anthropic: "claude-sonnet-4-6",
  gemini: "gemini-2.5-flash",
  google: "gemini-2.5-flash",
  openrouter: "openai/gpt-5.5",
  groq: "llama-3.3-70b-versatile",
  minimax: "MiniMax-M3",
  custom: ""
};

const NANOCLAW_PROVIDER_MODELS: Record<string, string[]> = {
  codex: ["gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5"],
  claude: ["claude-sonnet-4-5-20250514", "claude-sonnet-4-6", "claude-opus-4-6"],
  opencode: ["kimi-k2.5", "claude-sonnet-4-6"],
  minimax: ["MiniMax-M3", "MiniMax-M2.7"],
  ollama: ["llama3.1", "qwen2.5-coder:32b", "mistral"]
};

const NANOCLAW_DEFAULT_MODELS: Record<string, string> = {
  codex: "gpt-5.5",
  claude: "claude-sonnet-4-5-20250514",
  opencode: "kimi-k2.5",
  minimax: "MiniMax-M3",
  ollama: "llama3.1"
};

const NANOCLAW_ARMORER_MANAGED_PROVIDERS = new Set(["codex", "claude", "minimax"]);
const NANOCLAW_CREDENTIAL_GATEWAY = "armorer_vault";
const CHANNEL_REQUIRES_RUNTIME_PAIRING = new Set(["telegram"]);
const NANOCLAW_MINIMAX_ANTHROPIC_BASE_URL = "https://api.minimax.io/anthropic";

const NANOCLAW_PROVIDER_SECRET_ROUTES: Record<string, {
  key: string;
  payloadKeys: string[];
  type: string;
  hostPattern: string;
  headerName?: string;
  valueFormat?: string;
}> = {
  claude: {
    key: "ANTHROPIC_API_KEY",
    payloadKeys: ["anthropicApiKey", "providerApiKey"],
    type: "anthropic",
    hostPattern: "api.anthropic.com"
  },
  opencode: {
    key: "OPENROUTER_API_KEY",
    payloadKeys: ["openrouterApiKey", "providerApiKey"],
    type: "generic",
    hostPattern: "openrouter.ai",
    headerName: "Authorization",
    valueFormat: "Bearer {value}"
  },
  minimax: {
    key: "MINIMAX_API_KEY",
    payloadKeys: ["minimaxApiKey", "providerApiKey"],
    type: "anthropic-compatible",
    hostPattern: "api.minimax.io",
    headerName: "X-Api-Key",
    valueFormat: "{value}"
  }
};

export async function openclawSetupSummary(agent: string, options: SetupOptions = {}): Promise<JsonRecord> {
  const resolved = await resolveInstalledApp(agent, "openclaw", options.configDir);
  if (!resolved.ok) return resolved;
  const { entry, installDir } = resolved;
  const state = recordValue(entry.app_config_state) || {};
  const appEnv = await loadEnvFile(join(installDir, ".env"));
  const store = new ArmorerConfigStore(options);
  const provider = canonicalSetupProvider(state.primary_provider || state.provider || appEnv.MODEL_PROVIDER || "openai");
  const model = String(state.default_model || state.model || appEnv.ARMORER_MODEL || OPENCLAW_DEFAULT_MODELS[provider] || "").trim();
  const enabledChannels = stringArray(state.enabled_channels, appEnv.TELEGRAM_BOT_TOKEN ? ["telegram"] : []);
  const enabledSkills = stringArray(state.enabled_skills, []);
  const skillCatalog = listArmorerSkillCatalog({ configDir: options.configDir });
  const agentBrowser = await agentBrowserReadinessForAgent(entry, options);
  const providerKey = OPENCLAW_PROVIDER_KEYS[provider] || "";
  const providerCredentialPresent = provider === "openai-codex"
    ? codexAuthUsable()
    : Boolean((providerKey && appEnv[providerKey]) || (providerKey && await store.getKey(scopedKey(agent, providerKey))));
  const telegramTokenPresent = Boolean(appEnv.TELEGRAM_BOT_TOKEN || await store.getKey(scopedKey(agent, "TELEGRAM_BOT_TOKEN")));
  const telegramEnabled = enabledChannels.includes("telegram");
  const setup = {
    requires_setup: !providerCredentialPresent || (telegramEnabled && !telegramTokenPresent),
    provider,
    model,
    provider_credential_present: providerCredentialPresent,
    provider_auth_ready: providerCredentialPresent,
    provider_ready: providerCredentialPresent,
    enabled_channels: enabledChannels,
    enabled_skills: enabledSkills,
    telegram_ready: !telegramEnabled || telegramTokenPresent,
    telegram_configured: telegramTokenPresent,
    telegram_verified: telegramTokenPresent,
    telegram_linked: false,
    telegram_detail: telegramTokenPresent ? "Telegram token is configured." : "Telegram token is not configured.",
    pairing_required: false,
    pending_pairing_channels: [],
    access_mode: String(state.access_mode || "local"),
    remote_host: String(state.remote_host || ""),
    remote_magicdns_name: String(state.remote_magicdns_name || ""),
    dashboard_ready: true,
    tailscale: null
  };
  return {
    ok: true,
    agent,
    setup,
    agent_browser: agentBrowser,
    context: {
      current_config: {
        primary_provider: provider,
        default_model: model,
        enabled_channels: enabledChannels,
        enabled_skills: enabledSkills,
        web_search_provider: String(state.web_search_provider || "disabled"),
        access_mode: setup.access_mode,
        remote_host: setup.remote_host,
        remote_magicdns_name: setup.remote_magicdns_name
      },
      options: {
        providers: Object.keys(OPENCLAW_PROVIDER_KEYS),
        access_modes: ["local", "remote_tailscale"],
        web_search_providers: ["disabled", "brave", "perplexity", "gemini", "grok", "kimi"],
        provider_credential_keys: OPENCLAW_PROVIDER_KEYS,
        provider_setup_hints: {},
        provider_auth_statuses: {
          [provider]: {
            provider,
            required: Boolean(providerKey) || provider === "openai-codex",
            ready: providerCredentialPresent,
            status: providerCredentialPresent ? "ready" : "missing",
            message: providerCredentialPresent
              ? "Credential is configured."
              : provider === "openai-codex"
                ? "Codex auth was not found. Run `codex login` on this machine."
                : `${providerKey || "Provider credential"} is not configured.`,
            interactive_required: provider === "openai-codex",
            checked: true
          }
        },
        provider_default_models: OPENCLAW_DEFAULT_MODELS,
        provider_models: OPENCLAW_PROVIDER_MODELS,
        skills: skillCatalog,
        agent_browser: agentBrowser,
        skill_runtime: {
          execution_mode: "host",
          os_family: process.platform,
          architecture: process.arch,
          package_managers: [],
          supports_host_integration: true
        }
      },
      credentials: Object.fromEntries(
        Object.entries(OPENCLAW_PROVIDER_KEYS).filter(([, key]) => key).map(([name, key]) => [
          key,
          { kind: "secret", provider: name, present: Boolean(appEnv[key]), help: { title: key, summary: `Credential for ${name}.` } }
        ])
      )
    },
    armorer_telegram_identity: await armorerTelegramIdentity(store),
    pending_pairings: []
  };
}

export async function applyOpenclawSetup(agent: string, payload: JsonRecord, options: SetupOptions = {}): Promise<JsonRecord> {
  const resolved = await resolveInstalledApp(agent, "openclaw", options.configDir);
  if (!resolved.ok) return resolved;
  const { entry, installDir } = resolved;
  const appEnv = await loadEnvFile(join(installDir, ".env"));
  const provider = canonicalSetupProvider(payload.provider || "openai");
  const model = String(payload.model || OPENCLAW_DEFAULT_MODELS[provider] || "").trim();
  const telegramEnabled = Boolean(payload.telegramEnabled ?? true);
  const enabledChannels = telegramEnabled ? ["telegram"] : [];
  const currentState = recordValue(entry.app_config_state) || {};
  const skillsProvided = Object.hasOwn(payload, "enabledSkills") || Object.hasOwn(payload, "enabled_skills");
  const enabledSkills = skillsProvided
    ? stringArray(payload.enabledSkills ?? payload.enabled_skills, [])
    : stringArray(currentState.enabled_skills, entry.skills_enabled || []);
  const currentVault = recordValue(entry.armorer_vault) || {};
  const connectionGrantIds = await applyConnectionGrantsForAgent(agent, payload, options, stringArray(currentVault.connection_grants));
  const nextState = {
    ...currentState,
    access_mode: String(payload.accessMode || "local"),
    remote_host: String(payload.remoteHost || ""),
    primary_provider: provider,
    default_model: model,
    enabled_channels: enabledChannels,
    enabled_skills: enabledSkills,
    web_search_provider: String(payload.webSearchProvider || "disabled")
  };
  await updateRegistryEntry(agent, {
    ...entry,
    skills_enabled: enabledSkills,
    injected_skills: enabledSkills,
    app_config_state: nextState,
    vault_provider: "armorer",
    armorer_vault: {
      ...currentVault,
      provider: "armorer",
      connection_grants: connectionGrantIds,
      last_connection_grant_update_at: new Date().toISOString()
    }
  }, options.configDir);
  const envWrites: Record<string, string> = {
    OPENCLAW_GATEWAY_TOKEN: appEnv.OPENCLAW_GATEWAY_TOKEN || randomBytes(24).toString("base64url"),
    OPENCLAW_CONFIG_DIR: join(homedir(), ".openclaw"),
    OPENCLAW_WORKSPACE_DIR: join(homedir(), ".openclaw", "workspace"),
    MODEL_PROVIDER: provider,
    ARMORER_MODEL: model,
    Armorer_MODEL: model,
    ...observabilityEnvForAgent({
      configDir: options.configDir,
      agentId: "openclaw",
      agentAlias: agent,
      source: "openclaw"
    })
  };
  if (enabledSkills.includes("agent-browser")) {
    Object.assign(envWrites, agentBrowserEnv({ configDir: options.configDir, ownerAlias: agent }));
    await ensureAgentBrowserPolicy(options.configDir, envWrites);
  }
  Object.assign(envWrites, await armorerGuardRuntimeEnv(options.configDir).catch(() => ({})));
  await ensureObservabilityGatewayRuntime({ configDir: options.configDir }).catch(() => undefined);
  const providerKey = OPENCLAW_PROVIDER_KEYS[provider] || "";
  const providerSecret = String(payload.providerApiKey || "").trim();
  if (providerKey && providerSecret) envWrites[providerKey] = providerSecret;
  const telegramToken = String(payload.telegramBotToken || "").trim();
  if (telegramEnabled && telegramToken) envWrites.TELEGRAM_BOT_TOKEN = telegramToken;
  const extraSecrets = recordValue(payload.extraSecrets) || {};
  for (const [key, value] of Object.entries(extraSecrets)) {
    if (String(key || "").trim() && String(value || "").trim()) envWrites[String(key).trim()] = String(value).trim();
  }
  await mergeEnvFile(join(installDir, ".env"), envWrites);
  await writeOpenClawRuntimeConfig(provider, model);
  const store = new ArmorerConfigStore(options);
  for (const [key, value] of Object.entries(envWrites)) {
    if (isSecretish(key)) await store.saveToVault(scopedKey(agent, key), value, { description: `${agent} ${key}`, aliases: [key] });
  }
  return {
    ok: true,
    message: "OpenClaw setup saved in Armorer TypeScript config.",
    setup: (await openclawSetupSummary(agent, options)).setup
  };
}

async function writeOpenClawRuntimeConfig(provider: string, model: string): Promise<void> {
  const configDir = join(homedir(), ".openclaw");
  await mkdir(configDir, { recursive: true });
  const modelRef = provider === "openai-codex"
    ? `openai/${model || "gpt-5.5"}`
    : `${provider}/${model || OPENCLAW_DEFAULT_MODELS[provider] || ""}`.replace(/\/$/, "");
  const config: JsonRecord = {
    gateway: {
      mode: "local",
      auth: {
        mode: "token",
        token: "${OPENCLAW_GATEWAY_TOKEN}"
      }
    },
    agents: {
      defaults: {
        model: modelRef,
        workspace: "/home/node/.openclaw/workspace"
      }
    }
  };
  await writeFile(join(configDir, "openclaw.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

export async function saveOpenclawSecret(agent: string, key: string, value: string, options: SetupOptions = {}): Promise<JsonRecord> {
  const resolved = await resolveInstalledApp(agent, "openclaw", options.configDir);
  if (!resolved.ok) return resolved;
  const normalized = String(key || "").trim();
  if (!normalized) return { ok: false, message: "Secret key is required." };
  await mergeEnvFile(join(resolved.installDir, ".env"), { [normalized]: String(value || "").trim() });
  await new ArmorerConfigStore(options).saveToVault(scopedKey(agent, normalized), String(value || "").trim(), {
    description: `${agent} ${normalized}`,
    aliases: [normalized]
  });
  return {
    ok: true,
    message: `${normalized} saved.`,
    setup: (await openclawSetupSummary(agent, options)).setup
  };
}

async function applyConnectionGrantsForAgent(agent: string, payload: JsonRecord, options: SetupOptions, existing: string[] = []): Promise<string[]> {
  const requested = Array.isArray(payload.connectionGrants)
    ? payload.connectionGrants
    : Array.isArray(payload.connection_grants)
      ? payload.connection_grants
      : [];
  if (!requested.length) return existing;
  const grantIds = new Set(existing);
  for (const item of requested) {
    const record = recordValue(item);
    const connectionId = record ? String(record.connection_id || record.connectionId || "").trim() : String(item || "").trim();
    if (!connectionId) continue;
    const result = await grantArmorerVaultConnection({
      connection_id: connectionId,
      grantee_type: "installed_agent",
      grantee_id: agent,
      access: record ? String(record.access || "read") : "read",
      scopes: record ? stringArray(record.scopes) : [],
      tools: record ? stringArray(record.tools) : []
    }, options);
    const grant = recordValue(result.grant);
    if (grant?.id) grantIds.add(String(grant.id));
  }
  return [...grantIds].sort();
}

export async function openclawProviderAuthStatus(agent: string, provider: string, options: SetupOptions = {}): Promise<JsonRecord> {
  const summary = await openclawSetupSummary(agent, options);
  if (!summary.ok) return summary;
  const normalized = String(provider || "").trim().toLowerCase();
  const statuses = recordValue(recordValue(recordValue(summary.context)?.options)?.provider_auth_statuses) || {};
  return {
    ok: true,
    agent,
    provider: normalized,
    supported: false,
    auth: statuses[normalized] || {
      ready: false,
      status: "unsupported",
      message: "This provider is configured with a stored credential, not an interactive auth session."
    },
    session: null,
    message: "Interactive provider auth is not required for this TypeScript setup path."
  };
}

export async function openclawProviderAuthAction(agent: string, provider: string, _payload: JsonRecord, options: SetupOptions = {}): Promise<JsonRecord> {
  return openclawProviderAuthStatus(agent, provider, options);
}

export async function nanoclawSetupSummary(agent: string, options: SetupOptions = {}): Promise<JsonRecord> {
  const resolved = await resolveInstalledApp(agent, "nanoclaw", options.configDir);
  if (!resolved.ok) return resolved;
  const { entry } = resolved;
  const state = recordValue(entry.app_config_state) || {};
  const env = await loadEnvFile(join(resolved.installDir, ".env"));
  const armorerVault = recordValue(entry.armorer_vault) || {};
  const secretKeys = recordValue(armorerVault.secret_keys) || {};
  const store = new ArmorerConfigStore(options);
  const provider = String(env.NANOCLAW_PROVIDER || env.PROVIDER || "codex").trim().toLowerCase();
  const managedProvider = NANOCLAW_ARMORER_MANAGED_PROVIDERS.has(provider);
  const model = String(env.NANOCLAW_MODEL || env.MODEL || NANOCLAW_DEFAULT_MODELS[provider] || "").trim();
  const credentialGateway = NANOCLAW_CREDENTIAL_GATEWAY;
  const providerRoute = NANOCLAW_PROVIDER_SECRET_ROUTES[provider];
  const reusableProviderKey = providerRoute && !secretKeys[providerRoute.key] ? await reusableVaultSecretKey(store, providerRoute.key, agent) : "";
  const reusableTelegramKey = !secretKeys.TELEGRAM_BOT_TOKEN ? await reusableVaultSecretKey(store, "TELEGRAM_BOT_TOKEN", agent) : "";
  const reusableSlackBotKey = !secretKeys.SLACK_BOT_TOKEN ? await reusableVaultSecretKey(store, "SLACK_BOT_TOKEN", agent) : "";
  const reusableSlackSigningKey = !secretKeys.SLACK_SIGNING_SECRET ? await reusableVaultSecretKey(store, "SLACK_SIGNING_SECRET", agent) : "";
  const reusableDiscordBotKey = !secretKeys.DISCORD_BOT_TOKEN ? await reusableVaultSecretKey(store, "DISCORD_BOT_TOKEN", agent) : "";
  const reusableDiscordApplicationKey = !secretKeys.DISCORD_APPLICATION_ID ? await reusableVaultSecretKey(store, "DISCORD_APPLICATION_ID", agent) : "";
  const reusableDiscordPublicKey = !secretKeys.DISCORD_PUBLIC_KEY ? await reusableVaultSecretKey(store, "DISCORD_PUBLIC_KEY", agent) : "";
  const telegramConfigured = Boolean(env.TELEGRAM_BOT_TOKEN || secretKeys.TELEGRAM_BOT_TOKEN || reusableTelegramKey);
  const slackConfigured = Boolean((env.SLACK_BOT_TOKEN || secretKeys.SLACK_BOT_TOKEN || reusableSlackBotKey) && (env.SLACK_SIGNING_SECRET || secretKeys.SLACK_SIGNING_SECRET || reusableSlackSigningKey));
  const discordConfigured = Boolean(
    (env.DISCORD_BOT_TOKEN || secretKeys.DISCORD_BOT_TOKEN || reusableDiscordBotKey) &&
    (env.DISCORD_APPLICATION_ID || secretKeys.DISCORD_APPLICATION_ID || reusableDiscordApplicationKey) &&
    (env.DISCORD_PUBLIC_KEY || secretKeys.DISCORD_PUBLIC_KEY || reusableDiscordPublicKey)
  );
  const telegramPairing = await nanoclawTelegramPairingStatus(resolved.installDir);
  const telegramAuthorization = telegramPairing.paired
    ? await nanoclawTelegramAuthorizationStatus(resolved.installDir)
    : { needs_repair: false, reason: "not_paired" };
  const installState = inspectNanoclawInstallState(resolved.installDir);
  const telegramDiagnostics = await nanoclawTelegramPairingDiagnostics(resolved.installDir, null, telegramAuthorization, telegramPairing);
  const telegramRuntimeError = String(installState.telegram_runtime_error || "");
  const configuredChannels = [telegramConfigured ? "telegram" : "", slackConfigured ? "slack" : "", discordConfigured ? "discord" : ""].filter(Boolean);
  const stateEnabledChannels = Array.isArray(state.enabled_channels) ? stringArray(state.enabled_channels, []) : null;
  const topLevelEnabledChannels = entry.channels_enabled?.length ? stringArray(entry.channels_enabled, []) : null;
  const enabledChannels = stateEnabledChannels ?? topLevelEnabledChannels ?? configuredChannels;
  const enabledSkills = stringArray(state.enabled_skills, entry.skills_enabled || []);
  const skillCatalog = listArmorerSkillCatalog({ configDir: options.configDir });
  const agentBrowser = await agentBrowserReadinessForAgent(entry, options);
  const runtimePairingReady: Record<string, boolean> = {
    telegram: Boolean(telegramPairing.paired && !telegramAuthorization.needs_repair && !telegramDiagnostics.telegram_polling_conflict)
  };
  const runtimePairingChannels = enabledChannels.filter((channel) => CHANNEL_REQUIRES_RUNTIME_PAIRING.has(channel));
  const pendingPairingChannels = runtimePairingChannels.filter((channel) => !runtimePairingReady[channel]);
  const pairingPending = pendingPairingChannels.length > 0;
  const pairingSummary = {
    total_enabled: enabledChannels.length,
    total_paired: runtimePairingChannels.filter((channel) => runtimePairingReady[channel]).length,
    pending: pendingPairingChannels
  };
  const guardChannelIngress = await managedChannelGuardState(options.configDir).catch((error) => ({
    status: "unavailable",
    available: false,
    enabled: true,
    block_remote_input: true,
    alerting_enabled: true,
    reason: error instanceof Error ? error.message : String(error)
  }));
  const guardRequiresAttention = enabledChannels.includes("telegram") && Boolean(guardChannelIngress.enabled) && guardChannelIngress.status === "unavailable";
  const databaseSummary = nanoclawDatabaseSummary(resolved.installDir, env.NANOCLAW_DISPLAY_NAME || "");
  const socketReady = await nanoclawCliSocketReady(agent).catch(() => false);
  const processState = socketReady ? "running" : installState.runtime_log_cause ? "stopped" : "unknown";
  const upgradeStateRequired = existsSync(join(resolved.installDir, "scripts", "upgrade-state.ts"));
  const upgradeRequiresAttention = Boolean(upgradeStateRequired && env.NANOCLAW_DISPLAY_NAME && installState.upgrade_state !== "current");
  const setupJobStatus = String(state.nanoclaw_setup_status || "").trim().toLowerCase();
  const setupJobRequiresAttention = ["failed", "running"].includes(setupJobStatus);
  const agentBrowserRequiresAttention = enabledSkills.includes("agent-browser") && (!Boolean(agentBrowser.available) || !Boolean(agentBrowser.doctor_ok));
  const telegramRequiresAttention = enabledChannels.includes("telegram") && Boolean(telegramConfigured) && Boolean(telegramRuntimeError);
  const baseRequiresSetup = !managedProvider || !env.NANOCLAW_DISPLAY_NAME || (providerRoute ? !Boolean(secretKeys[providerRoute.key] || reusableProviderKey) : false);
  return {
    ok: true,
    agent,
    install_path: resolved.installDir,
    runtime: {
      state: processState,
      summary: socketReady
        ? "NanoClaw CLI socket is reachable."
        : installState.runtime_log_cause
          ? `NanoClaw runtime is not ready: ${installState.runtime_log_cause}`
          : "Runtime status is managed by Armorer jobs.",
      process_state: processState,
      socket_ready: socketReady,
      runtime_log_cause: installState.runtime_log_cause,
      telegram_runtime_error: telegramRuntimeError,
      nanoclaw_version: installState.nanoclaw_version,
      nanoclaw_commit: installState.nanoclaw_commit,
      upgrade_state: installState.upgrade_state,
      upgrade_state_version: installState.upgrade_state_version
    },
    agent_browser: agentBrowser,
    docker: { available: false, running: false, message: "Docker status is not required for this TypeScript setup read." },
    database: databaseSummary.database,
    groups: databaseSummary.groups,
    primary_group_id: databaseSummary.primary_group_id,
    model_config: {
      provider,
      model,
      assistant_name: env.NANOCLAW_AGENT_NAME || "Terminal Agent",
      provider_credential_present: providerRoute ? Boolean(secretKeys[providerRoute.key] || reusableProviderKey) : true
    },
    environment: {
      env_file_present: existsSync(join(resolved.installDir, ".env")),
      timezone: env.TZ || "",
      credential_gateway: credentialGateway,
      vault_provider: "armorer",
      provider_secret_keys: Object.keys(secretKeys),
      nanoclaw_version: installState.nanoclaw_version,
      nanoclaw_commit: installState.nanoclaw_commit,
      upgrade_state: installState.upgrade_state,
      upgrade_state_version: installState.upgrade_state_version,
      upgrade_state_required: upgradeStateRequired,
      runtime_log_cause: installState.runtime_log_cause,
      telegram_runtime_error: telegramRuntimeError,
      credential_reuse: {
        mode: "automatic",
        provider_key: reusableProviderKey || "",
        telegram_key: reusableTelegramKey || "",
        slack_keys: [reusableSlackBotKey, reusableSlackSigningKey].filter(Boolean),
        discord_keys: [reusableDiscordBotKey, reusableDiscordApplicationKey, reusableDiscordPublicKey].filter(Boolean)
      }
    },
    channels: {
      enabled: enabledChannels,
      guard_channel_ingress: guardChannelIngress,
      pairing_summary: pairingSummary,
      options: [
        {
          key: "telegram",
          name: "Telegram",
          description: "BotFather token plus pairing code.",
          configured: telegramConfigured,
          paired: telegramPairing.paired,
          paired_groups: telegramPairing.paired_groups,
          setup_mode: "guided",
          pairing_state: telegramDiagnostics.pairing_state,
          adapter_ready: telegramDiagnostics.adapter_ready,
          bot_valid: telegramDiagnostics.bot_valid ?? !Boolean(telegramRuntimeError),
          polling_ready: telegramDiagnostics.polling_ready ?? Boolean(telegramDiagnostics.adapter_ready && !telegramDiagnostics.telegram_polling_conflict),
          runtime_error: telegramRuntimeError,
          authorization_ready: telegramDiagnostics.authorization_ready,
          diagnostics: telegramDiagnostics.diagnostics,
          can_retry: telegramDiagnostics.can_retry
        },
        { key: "slack", name: "Slack", description: "Slack bot token and signing secret.", configured: slackConfigured, setup_mode: "credentials" },
        { key: "discord", name: "Discord", description: "Discord bot token, application id, and public key.", configured: discordConfigured, setup_mode: "credentials" }
      ]
    },
    options: {
      providers: nanoclawManagedProviderList(),
      installed_providers: nanoclawManagedProviderList(),
      provider_default_models: pickNanoclawManagedProviders(NANOCLAW_DEFAULT_MODELS),
      provider_models: pickNanoclawManagedProviders(NANOCLAW_PROVIDER_MODELS),
      skills: skillCatalog,
      agent_browser: agentBrowser,
      provider_addons: [],
      provider_secret_routes: Object.fromEntries(
        Object.entries(NANOCLAW_PROVIDER_SECRET_ROUTES).filter(([key]) => NANOCLAW_ARMORER_MANAGED_PROVIDERS.has(key)).map(([key, route]) => [
          key,
          {
            key: route.key,
            type: route.type,
            hostPattern: route.hostPattern,
            headerName: route.headerName,
            valueFormat: route.valueFormat
          }
        ])
      )
    },
    setup: {
      requires_setup: baseRequiresSetup || pairingPending || guardRequiresAttention || upgradeRequiresAttention || setupJobRequiresAttention || agentBrowserRequiresAttention || telegramRequiresAttention,
      process_state: processState,
      socket_ready: socketReady,
      runtime_log_cause: installState.runtime_log_cause,
      telegram_runtime_error: telegramRuntimeError,
      nanoclaw_version: installState.nanoclaw_version,
      nanoclaw_commit: installState.nanoclaw_commit,
      upgrade_state: installState.upgrade_state,
      upgrade_requires_attention: upgradeRequiresAttention,
      setup_job_status: setupJobStatus,
      setup_job_requires_attention: setupJobRequiresAttention,
      telegram_requires_attention: telegramRequiresAttention,
      agent_browser_requires_attention: agentBrowserRequiresAttention,
      guard_channel_ingress: guardChannelIngress.status,
      guard_requires_attention: guardRequiresAttention,
      cli_agent_ready: Boolean(env.NANOCLAW_DISPLAY_NAME),
      unsupported_provider: managedProvider ? "" : provider,
      pairing_required: pairingPending,
      pending_pairing_channels: pendingPairingChannels,
      enabled_skills: enabledSkills,
      agent_browser: agentBrowser,
      container_ready: false,
      container_images: [],
      service_managed_by_armorer: true,
      child_containers: []
    },
    defaults: {
      display_name: env.NANOCLAW_DISPLAY_NAME || process.env.USER || "Operator",
      agent_name: env.NANOCLAW_AGENT_NAME || "Terminal Agent",
      provider: managedProvider ? provider : "codex",
      model: managedProvider ? model || NANOCLAW_DEFAULT_MODELS[provider] || "gpt-5.5" : NANOCLAW_DEFAULT_MODELS.codex,
      credential_gateway: credentialGateway,
      enabled_channels: enabledChannels,
      enabled_skills: enabledSkills,
      timezone: env.TZ || process.env.TZ || "UTC",
      build_container: true,
      init_cli_agent: !env.NANOCLAW_DISPLAY_NAME,
      setup_service: false
    }
  };
}

export async function applyNanoclawSetup(agent: string, payload: JsonRecord, options: SetupOptions = {}): Promise<JsonRecord> {
  payload = normalizeNanoclawSetupPayload(payload);
  const resolved = await resolveInstalledApp(agent, "nanoclaw", options.configDir);
  if (!resolved.ok) return resolved;
  const { entry } = resolved;
  const storage = options.storage || new ArmorerCoreStorage({ configDir: options.configDir });
  const resolvedConfigDir = options.configDir || storage.paths.configDir;
  const activeJob = await activeNanoclawSetupJob(storage, resolved.installDir);
  if (activeJob) {
    return nanoclawSetupJobReuseResponse(agent, activeJob, "NanoClaw setup is already running. Armorer is tracking the existing verification/runtime-start job instead of starting another duplicate setup.");
  }
  const displayName = String(payload.displayName || "").trim();
  if (!displayName) return { ok: false, message: "Tell NanoClaw what to call you before applying setup." };
  const credentialGateway = normalizeNanoclawCredentialGateway(payload.credentialGateway);
  if (payload.onecliUrl !== undefined) {
    return {
      ok: false,
      message: "NanoClaw setup is managed through Armorer Vault. OneCLI URLs are legacy and are not accepted by Armorer-managed setup."
    };
  }
  if (!credentialGateway) {
    return {
      ok: false,
      message: "NanoClaw setup is managed through Armorer Vault. Choose Armorer Vault for credentials instead of OneCLI."
    };
  }
  const provider = String(payload.provider || "codex").trim().toLowerCase();
  if (!NANOCLAW_ARMORER_MANAGED_PROVIDERS.has(provider)) {
    return {
      ok: false,
      message: `NanoClaw provider '${provider}' is not available in Armorer-managed setup yet. Choose Claude, Codex, or MiniMax; other NanoClaw providers need their provider add-on installed before Armorer can run them.`
    };
  }
  const model = String(payload.model || NANOCLAW_DEFAULT_MODELS[provider] || "").trim();
  const providerSecrets = nanoclawProviderSecretsFromPayload(provider, payload);
  const providerRoute = NANOCLAW_PROVIDER_SECRET_ROUTES[provider];
  const currentVault = recordValue(entry.armorer_vault) || {};
  const currentSecretKeys = recordValue(currentVault.secret_keys) || {};
  const store = new ArmorerConfigStore(options);
  const nextSecretKeys: Record<string, string> = Object.fromEntries(Object.entries(currentSecretKeys).map(([key, value]) => [key, String(value || "")]));
  for (const secret of providerSecrets) {
    const vaultKey = scopedKey(agent, secret.key);
    await store.saveToVault(vaultKey, secret.value, {
      description: `${agent} ${secret.key}`,
      aliases: [secret.key]
    });
    nextSecretKeys[secret.key] = vaultKey;
  }
  if (providerRoute && !nextSecretKeys[providerRoute.key]) {
    const reusedKey = await reusableVaultSecretKey(store, providerRoute.key, agent);
    if (reusedKey) nextSecretKeys[providerRoute.key] = reusedKey;
  }
  if (providerRoute && !nextSecretKeys[providerRoute.key]) {
    return { ok: false, message: `${providerRoute.key} is required and Armorer could not find a reusable Vault credential yet.` };
  }
  const envWrites: Record<string, string> = {
    NANOCLAW_DISPLAY_NAME: displayName,
    NANOCLAW_AGENT_NAME: String(payload.agentName || "Terminal Agent").trim(),
    NANOCLAW_CREDENTIAL_GATEWAY: credentialGateway,
    ARMORER_NANOCLAW_CREDENTIAL_GATEWAY: credentialGateway,
    NANOCLAW_PROVIDER: provider,
    PROVIDER: provider,
    NANOCLAW_MODEL: model,
    MODEL: model,
    TZ: String(payload.timezone || "UTC").trim(),
    WEBHOOK_PORT: String(await resolveNanoclawWebhookPort(resolved.installDir, payload.webhookPort)),
    ARMORER_NANOCLAW_SKIP_ONECLI_GATEWAY: "1",
    ...observabilityEnvForAgent({
      configDir: resolvedConfigDir,
      agentId: "nanoclaw",
      agentAlias: agent,
      source: "nanoclaw"
    })
  };
  if (provider === "codex") {
    envWrites.CODEX_MODEL = model;
    envWrites.LOG_LEVEL = "debug";
    envWrites.ARMORER_NANOCLAW_DEBUG_WORKER = "1";
  }
  if (provider === "minimax") {
    envWrites.ANTHROPIC_BASE_URL = NANOCLAW_MINIMAX_ANTHROPIC_BASE_URL;
    envWrites.MINIMAX_ANTHROPIC_BASE_URL = NANOCLAW_MINIMAX_ANTHROPIC_BASE_URL;
  }
  const channelSecretPayloadKeys = {
    telegramBotToken: "TELEGRAM_BOT_TOKEN",
    slackBotToken: "SLACK_BOT_TOKEN",
    slackSigningSecret: "SLACK_SIGNING_SECRET",
    discordBotToken: "DISCORD_BOT_TOKEN",
    discordApplicationId: "DISCORD_APPLICATION_ID",
    discordPublicKey: "DISCORD_PUBLIC_KEY"
  };
  const enabledChannels = stringArray(payload.enabledChannels, []);
  const currentState = recordValue(entry.app_config_state) || {};
  const skillsProvided = Object.hasOwn(payload, "enabledSkills") || Object.hasOwn(payload, "enabled_skills");
  const enabledSkills = skillsProvided
    ? stringArray(payload.enabledSkills ?? payload.enabled_skills, [])
    : stringArray(currentState.enabled_skills, entry.skills_enabled || []);
  if (enabledSkills.includes("agent-browser")) {
    Object.assign(envWrites, agentBrowserEnv({ configDir: resolvedConfigDir, ownerAlias: agent }));
    await ensureAgentBrowserPolicy(resolvedConfigDir, envWrites);
  }
  const channelEnvKeysForEnabled = new Set<string>();
  if (enabledChannels.includes("telegram")) channelEnvKeysForEnabled.add("TELEGRAM_BOT_TOKEN");
  if (enabledChannels.includes("slack")) {
    channelEnvKeysForEnabled.add("SLACK_BOT_TOKEN");
    channelEnvKeysForEnabled.add("SLACK_SIGNING_SECRET");
  }
  if (enabledChannels.includes("discord")) {
    channelEnvKeysForEnabled.add("DISCORD_BOT_TOKEN");
    channelEnvKeysForEnabled.add("DISCORD_APPLICATION_ID");
    channelEnvKeysForEnabled.add("DISCORD_PUBLIC_KEY");
  }
  const anthropicBaseUrl = String(payload.anthropicBaseUrl || "").trim();
  if (provider === "claude" && anthropicBaseUrl) envWrites.ANTHROPIC_BASE_URL = anthropicBaseUrl;
  for (const [payloadKey, envKey] of Object.entries(channelSecretPayloadKeys)) {
    const value = String(payload[payloadKey] || "").trim();
    if (!value) continue;
    if (envKey === "TELEGRAM_BOT_TOKEN") {
      const conflict = await findTelegramTokenOwnerConflict(value, { owner_type: "installed_agent", owner_alias: agent }, setupConfigOptions(options));
      if (conflict) return conflict;
    }
    const vaultKey = scopedKey(agent, envKey);
    await store.saveToVault(vaultKey, value, {
      description: `${agent} ${envKey}`,
      aliases: [envKey]
    });
    nextSecretKeys[envKey] = vaultKey;
  }
  for (const envKey of channelEnvKeysForEnabled) {
    if (nextSecretKeys[envKey]) continue;
    const reusedKey = await reusableVaultSecretKey(store, envKey, agent);
    if (reusedKey) nextSecretKeys[envKey] = reusedKey;
  }
  if (nextSecretKeys.TELEGRAM_BOT_TOKEN) {
    const token = await store.getKey(nextSecretKeys.TELEGRAM_BOT_TOKEN);
    const conflict = await findTelegramTokenOwnerConflict(token, { owner_type: "installed_agent", owner_alias: agent }, setupConfigOptions(options));
    if (conflict) return conflict;
  }
  if (enabledChannels.includes("telegram")) {
    const telegramVaultKey = nextSecretKeys.TELEGRAM_BOT_TOKEN;
    if (!telegramVaultKey) {
      return {
        ok: false,
        status: "telegram_token_missing",
        channel: "telegram",
        message: "Telegram is enabled, but NanoClaw does not have a Telegram bot token in Armorer Vault yet."
      };
    }
    const token = await store.getKey(telegramVaultKey);
    const validation = await validateTelegramBotToken(token, options);
    if (!validation.ok) {
      return {
        ok: false,
        status: validation.status || "telegram_token_invalid",
        channel: "telegram",
        bot_valid: false,
        message: validation.message || "Telegram bot token is invalid or revoked.",
        sanitized_error: validation.sanitized_error || ""
      };
    }
  }
  const setupSignatureBase = {
    agent,
    displayName,
    agentName: envWrites.NANOCLAW_AGENT_NAME,
    provider,
    model,
    runtime_auth_mode: "armorer-vault-runtime-env-v1",
    credentialGateway,
    timezone: envWrites.TZ,
    webhookPort: envWrites.WEBHOOK_PORT,
    enabledChannels: [...enabledChannels].sort(),
    enabledSkills: [...enabledSkills].sort(),
    secretKeys: Object.keys(nextSecretKeys).sort()
  };
  const requestedConnectionGrants = nanoclawSetupConnectionGrantsRequested(payload);
  const explicitSecrets = nanoclawSetupExplicitSecretsRequested(payload, providerSecrets);
  const currentConnectionGrantIds = stringArray(currentVault.connection_grants).sort();
  const completedSignature = nanoclawSetupSignature({
    ...setupSignatureBase,
    connectionGrantIds: currentConnectionGrantIds
  });
  const currentInstallState = inspectNanoclawInstallState(resolved.installDir);
  const currentUpgradeStateRequired = existsSync(join(resolved.installDir, "scripts", "upgrade-state.ts"));
  const currentUpgradeStateReady = !currentUpgradeStateRequired || currentInstallState.upgrade_state === "current";
  if (
    currentUpgradeStateReady &&
    !requestedConnectionGrants &&
    !explicitSecrets &&
    currentState.nanoclaw_setup_signature === completedSignature &&
    currentState.nanoclaw_setup_status === "completed"
  ) {
    const completedJob = await completedNanoclawSetupJob(storage, resolved.installDir, String(currentState.nanoclaw_setup_job_id || ""));
    if (completedJob) {
      return nanoclawSetupJobReuseResponse(agent, completedJob, "NanoClaw is already configured with this setup. Armorer reused the last successful verification job instead of running setup again.", true);
    }
  }
  await ensureObservabilityGatewayRuntime({ configDir: resolvedConfigDir }).catch(() => undefined);
  const connectionGrantIds = await applyConnectionGrantsForAgent(agent, payload, options, stringArray(currentVault.connection_grants));
  const setupSignature = nanoclawSetupSignature({
    ...setupSignatureBase,
    connectionGrantIds
  });
  await mergeEnvFile(join(resolved.installDir, ".env"), envWrites, [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "MINIMAX_API_KEY",
    "ONECLI_URL",
    ...Object.values(channelSecretPayloadKeys)
  ]);
  const updatedEntry: AppRegistryEntry = {
    ...entry,
    name: String(entry.name || agent),
    install_path: resolved.installDir,
    channels_enabled: enabledChannels,
    skills_enabled: enabledSkills,
    injected_skills: enabledSkills,
    app_config_state: {
      ...(recordValue(entry.app_config_state) || {}),
      primary_provider: provider,
      default_model: model,
      credential_gateway: credentialGateway,
      enabled_channels: enabledChannels,
      enabled_skills: enabledSkills,
      nanoclaw_setup_signature: setupSignature,
      nanoclaw_setup_status: "running"
    },
    vault_provider: "armorer",
    armorer_vault: {
      provider: "armorer",
      secret_keys: nextSecretKeys,
      connection_grants: connectionGrantIds,
      last_provisioned_at: new Date().toISOString(),
      reuse_mode: "automatic"
    },
    guard: await guardStateForSetup(resolvedConfigDir)
  };
  await updateRegistryEntry(agent, updatedEntry, resolvedConfigDir);
  const configDir = resolvedConfigDir || "";
  const hostStateDir = configDir ? join(configDir, "host_processes") : join(resolved.installDir, ".armorer");
  const hostStatePath = join(hostStateDir, `${agent}.json`);
  const logPath = join(resolved.installDir, ".armorer-run.log");
  const pidPath = join(resolved.installDir, ".armorer-run.pid");
  const setupRuntimeEnv = await nanoclawRuntimeEnvForEntry(updatedEntry, storage, resolvedConfigDir);
  const job = await runCommandJob({
    type: "nanoclaw_setup",
    command: ["bash", "-lc", [
      "set -euo pipefail",
      "printf '%s\\n' '[armorer] NanoClaw setup saved. Verifying provider/runtime pieces...'",
      provider === "codex" || provider === "minimax" ? nanoclawProviderAddonScript(provider) : "printf '%s\\n' '[armorer] Native provider does not require an add-on build.'",
      "printf '%s\\n' '[armorer] Using Armorer Vault for NanoClaw credentials.'",
      provider === "codex" ? "printf '%s\\n' '[armorer] Container image prepared by Codex provider add-on.'" : nanoclawEnsureContainerScript(),
      nanoclawEnsureCliAgentScript(displayName, envWrites.NANOCLAW_AGENT_NAME),
      nanoclawSyncProviderScript(provider, model, envWrites.NANOCLAW_AGENT_NAME),
      nanoclawShortSocketPatchAndBuildScript(),
      nanoclawNormalizeRuntimePermissionsScript(),
      nanoclawUpgradeStateStampAndVerifyScript(),
      nanoclawManagedRuntimeScript({
        alias: agent,
        hostStateDir,
        pidPath,
        statePath: hostStatePath,
        logPath,
        command: "node dist/index.js",
        nativeModules: ["better-sqlite3"],
        forceRestart: true,
        restartMessage: "[armorer] Restarting NanoClaw so setup changes are loaded.",
        startedMessage: "[armorer] NanoClaw daemon is running and the CLI socket is reachable.",
        exitedMessage: "[armorer] NanoClaw runtime exited during setup startup. Check .armorer-run.log."
      }),
      "printf '%s\\n' '[armorer] NanoClaw setup verification complete; daemon is running.'"
    ].join("\n")],
    cwd: resolved.installDir,
    description: "Applying NanoClaw TypeScript setup.",
    env: setupRuntimeEnv,
    storage,
    waitForCompletion: options.waitForCompletion ?? false,
    onComplete: (result) => finalizeNanoclawSetupJob(agent, resolvedConfigDir, setupSignature, result),
    observability: {
      traceType: "managed_app_setup",
      agentId: "nanoclaw",
      agentAlias: agent,
      source: "armorer-setup",
      name: `Apply NanoClaw setup for ${agent}`
    }
  });
  const pendingPairingChannels = enabledChannels.filter((channel) => CHANNEL_REQUIRES_RUNTIME_PAIRING.has(channel));
  return {
    ok: true,
    message: "NanoClaw setup started. Armorer stored provider credentials in Armorer Vault and opened a tracked verification/runtime-start job.",
    job_id: job.job_id,
    agent,
    owner: nanoclawOwner(agent),
    owner_alias: agent,
    target_app: "nanoclaw",
    pairing_required: pendingPairingChannels.length > 0,
    pending_pairing_channels: pendingPairingChannels,
    armorer_vault: {
      provider: "armorer",
      secret_keys: nextSecretKeys,
      connection_grants: connectionGrantIds,
      reuse_mode: "automatic"
    },
    steps: ["environment", "model-config", "secrets", "verification", "runtime"]
  };
}

export async function installNanoclawProviderAddon(agent: string, provider: string, options: SetupOptions = {}): Promise<JsonRecord> {
  const resolved = await resolveInstalledApp(agent, "nanoclaw", options.configDir);
  if (!resolved.ok) return resolved;
  const normalized = String(provider || "").trim().toLowerCase();
  if (!["codex", "minimax", "opencode", "ollama"].includes(normalized)) return { ok: false, message: `NanoClaw provider add-on '${normalized}' is not supported.` };
  const job = await runCommandJob({
    type: "nanoclaw_provider_addon",
    command: ["bash", "-lc", [
      nanoclawProviderAddonScript(normalized),
      nanoclawNormalizeRuntimePermissionsScript()
    ].join("\n")],
    cwd: resolved.installDir,
    description: `Installing NanoClaw ${normalized} provider add-on.`,
    env: nanoclawProcessEnv(),
    storage: options.storage,
    waitForCompletion: options.waitForCompletion ?? false,
    observability: {
      traceType: "managed_app_setup",
      agentId: "nanoclaw",
      agentAlias: agent,
      source: "armorer-setup",
      name: `Install NanoClaw ${normalized} provider add-on`
    }
  });
  return { ok: true, message: `NanoClaw ${normalized} provider add-on installation started.`, job_id: job.job_id, agent, provider: normalized, refresh_required: true };
}

export async function startNanoclawTelegramPairing(agent: string, options: SetupOptions = {}): Promise<JsonRecord> {
  const resolved = await resolveInstalledApp(agent, "nanoclaw", options.configDir);
  if (!resolved.ok) return resolved;
  const storage = options.storage || new ArmorerCoreStorage({ configDir: options.configDir });
  const resolvedConfigDir = options.configDir || storage.paths.configDir;
  let activePairingJob = await activeNanoclawJobForInstall(storage, resolved.installDir, ["nanoclaw_telegram_pairing", "nanoclaw_telegram_pairing_repair"]);
  const pendingPairing = await nanoclawTelegramPendingPairing(resolved.installDir);
  const pairingStatus = await nanoclawTelegramPairingStatus(resolved.installDir);
  const authorization = pairingStatus.paired
    ? await nanoclawTelegramAuthorizationStatus(resolved.installDir)
    : { needs_repair: false, reason: "not_paired" };
  const diagnostics = await nanoclawTelegramPairingDiagnostics(resolved.installDir, pendingPairing, authorization, pairingStatus);
  const diagnosticFields = nanoclawTelegramDiagnosticFields(diagnostics);
  if (activePairingJob && pendingPairing) {
    const activeCode = stringValue(nanoclawTelegramPairingStateFromJob(activePairingJob).pairing_code);
    const pendingCode = stringValue(pendingPairing.code);
    if (activeCode && pendingCode && activeCode !== pendingCode) {
      await retireNanoclawPairingJob(storage, activePairingJob, "NanoClaw Telegram pairing job advertised a stale code; restarting the watcher for the pending code.");
      activePairingJob = null;
    }
  }
  if (activePairingJob && !pairingStatus.paired && !pendingPairing && diagnostics.can_retry) {
    await retireNanoclawPairingJob(storage, activePairingJob, "NanoClaw Telegram pairing was invalidated; starting a fresh pairing job.");
    activePairingJob = null;
  }
  if (pairingStatus.paired) {
    if (!diagnostics.adapter_ready) {
      if (activePairingJob) {
        return nanoclawTelegramPairingReuseResponse(agent, activePairingJob, pendingPairing, "NanoClaw Telegram is paired and Armorer is already reinstalling its Telegram adapter.", {
          paired: true,
          paired_groups: pairingStatus.paired_groups,
          adapter_repair_started: true,
          ...diagnosticFields,
          can_retry: false
        });
      }
      const started = await runNanoclawTelegramAdapterRepairJob(agent, resolved, storage, resolvedConfigDir, options);
      if (started.response) return { ...started.response, ...nanoclawOwnerFields(agent, true), ...diagnosticFields };
      return {
        ok: true,
        message: "NanoClaw Telegram is paired; reinstalling the Telegram adapter and restarting NanoClaw.",
        job_id: started.job.job_id,
        agent,
        ...nanoclawOwnerFields(agent, true, ["telegram"]),
        paired: true,
        paired_groups: pairingStatus.paired_groups,
        adapter_repair_started: true,
        ...diagnosticFields,
        can_retry: false
      };
    }
    if (authorization.needs_repair) {
      if (activePairingJob) {
        return nanoclawTelegramPairingReuseResponse(agent, activePairingJob, pendingPairing, "NanoClaw Telegram is paired and Armorer is already repairing its authorization wiring.", {
          paired: true,
          paired_groups: pairingStatus.paired_groups,
          authorization_repair_started: true,
          authorization_repair_reason: authorization.reason,
          ...diagnosticFields
        });
      }
      const runtimeEnv = await nanoclawRuntimeEnvForEntry(resolved.entry, storage, resolvedConfigDir);
      const job = await runCommandJob({
        type: "nanoclaw_telegram_pairing_repair",
        command: ["bash", "-c", ["set -euo pipefail", nanoclawWaitAndWireTelegramPairingScript()].join("\n")],
        cwd: resolved.installDir,
        description: "Repairing NanoClaw Telegram paired-user authorization.",
        env: nanoclawProcessEnv(runtimeEnv),
        storage,
        waitForCompletion: options.waitForCompletion ?? false,
        observability: {
          traceType: "managed_app_setup",
          agentId: "nanoclaw",
          agentAlias: agent,
          source: "armorer-setup",
          name: `Repair NanoClaw Telegram authorization for ${agent}`
        }
      });
      return {
        ok: true,
        message: "NanoClaw Telegram is paired; repairing paired-user authorization.",
        job_id: job.job_id,
        agent,
        ...nanoclawOwnerFields(agent, true),
        paired: true,
        paired_groups: pairingStatus.paired_groups,
        authorization_repair_started: true,
        authorization_repair_reason: authorization.reason,
        ...diagnosticFields
      };
    }
    return {
      ok: true,
      message: "NanoClaw Telegram is already paired.",
      agent,
      ...nanoclawOwnerFields(agent, false, []),
      paired: true,
      paired_groups: pairingStatus.paired_groups,
      ...diagnosticFields
    };
  }
  if (activePairingJob) {
    return nanoclawTelegramPairingReuseResponse(
      agent,
      activePairingJob,
      pendingPairing,
      "NanoClaw Telegram pairing is already running. Armorer is reusing the existing pairing job instead of starting another one.",
      { ...diagnosticFields, can_retry: false }
    );
  }
  if (pendingPairing) {
    const latestPairingJob = await latestNanoclawJobForInstall(storage, resolved.installDir, ["nanoclaw_telegram_pairing", "nanoclaw_telegram_pairing_repair"]);
    const started = await runNanoclawTelegramPairingJob(agent, resolved, storage, resolvedConfigDir, options);
    if (started.response) {
      return {
        ...nanoclawTelegramPendingResponse(agent, pendingPairing, "NanoClaw Telegram pairing is waiting for the existing code, but Armorer could not restart the watcher yet.", latestPairingJob || undefined, {
          ...diagnosticFields,
          can_retry: false
        }),
        message: stringValue(started.response.message) || "NanoClaw Telegram pairing is waiting for the existing code, but Armorer could not restart the watcher yet.",
        watcher_repair_error: started.response
      };
    }
    return nanoclawTelegramPendingResponse(
      agent,
      pendingPairing,
      "NanoClaw Telegram pairing is waiting for you to send the existing code to the bot. Armorer restarted the Telegram watcher so the pending code can still be consumed.",
      started.job,
      {
        ...diagnosticFields,
        pairing_state: "waiting_for_user",
        can_retry: true,
        restarted_watcher: true
      }
    );
  }
  const started = await runNanoclawTelegramPairingJob(agent, resolved, storage, resolvedConfigDir, options);
  if (started.response) return { ...started.response, ...nanoclawOwnerFields(agent, true), ...diagnosticFields };
  const job = started.job;
  const codeWaitMs = options.waitForPairingCodeMs;
  if (!options.waitForCompletion && codeWaitMs !== undefined && codeWaitMs > 0) {
    const codeResult = await waitForNanoclawTelegramPairingCode(agent, resolved.installDir, job, storage, codeWaitMs);
    if (codeResult) return codeResult;
  }
  if (options.waitForCompletion) {
    const postPending = await nanoclawTelegramPendingPairing(resolved.installDir);
    const postStatus = await nanoclawTelegramPairingStatus(resolved.installDir);
    const postAuthorization = postStatus.paired
      ? await nanoclawTelegramAuthorizationStatus(resolved.installDir)
      : { needs_repair: false, reason: "not_paired" };
    const postDiagnostics = await nanoclawTelegramPairingDiagnostics(resolved.installDir, postPending, postAuthorization, postStatus);
    if (postStatus.paired) {
      return {
        ok: true,
        message: postAuthorization.needs_repair
          ? "NanoClaw Telegram paired; authorization repair may still be needed."
          : "NanoClaw Telegram pairing completed.",
        job_id: job.job_id,
        agent,
        ...nanoclawOwnerFields(agent, postAuthorization.needs_repair, postAuthorization.needs_repair ? ["telegram"] : []),
        paired: true,
        paired_groups: postStatus.paired_groups,
        authorization_repair_started: postAuthorization.needs_repair,
        authorization_repair_reason: postAuthorization.reason,
        ...nanoclawTelegramDiagnosticFields(postDiagnostics)
      };
    }
  }
  return {
    ok: true,
    message: "NanoClaw Telegram pairing is starting asynchronously. Open a private chat with the bot and send only the 4-digit code shown in the job output.",
    job_id: job.job_id,
    agent,
    ...nanoclawOwnerFields(agent, true),
    runtime_started: true,
    waiting_for_user: false,
    paired: false,
    pairing_state: "starting",
    adapter_ready: diagnostics.adapter_ready,
    authorization_ready: false,
    diagnostics: diagnostics.diagnostics,
    can_retry: false
  };
}

async function waitForNanoclawTelegramPairingCode(
  agent: string,
  installDir: string,
  initialJob: JobRecord,
  storage: ArmorerCoreStorage,
  timeoutMs: number
): Promise<JsonRecord | null> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let latestJob = initialJob;
  while (Date.now() <= deadline) {
    const [pending, status] = await Promise.all([
      nanoclawTelegramPendingPairing(installDir).catch(() => null),
      nanoclawTelegramPairingStatus(installDir).catch(() => ({ paired: false, paired_groups: 0 }))
    ]);
    latestJob = await storage.readJob(initialJob.job_id).catch(() => null) || latestJob;
    const outputState = nanoclawTelegramPairingStateFromJob(latestJob);
    const code = stringValue(pending?.code || outputState.pairing_code);
    if (pending || code) {
      const pairing = pending || { code };
      const diagnostics = await nanoclawTelegramPairingDiagnostics(
        installDir,
        pairing,
        { needs_repair: false, reason: "not_paired" },
        status
      );
      return nanoclawTelegramPendingResponse(
        agent,
        pairing,
        "NanoClaw Telegram pairing is waiting for you to send the code to the bot.",
        latestJob,
        {
          ...nanoclawTelegramDiagnosticFields(diagnostics),
          pairing_state: "waiting_for_user",
          can_retry: true,
          bot_username: stringValue(outputState.bot_username)
        }
      );
    }
    if (status.paired) {
      const authorization = await nanoclawTelegramAuthorizationStatus(installDir).catch(() => ({ needs_repair: false, reason: "" }));
      const diagnostics = await nanoclawTelegramPairingDiagnostics(installDir, null, authorization, status);
      return {
        ok: true,
        message: authorization.needs_repair
          ? "NanoClaw Telegram paired; authorization repair may still be needed."
          : "NanoClaw Telegram pairing completed.",
        job_id: latestJob.job_id,
        agent,
        ...nanoclawOwnerFields(agent, authorization.needs_repair, authorization.needs_repair ? ["telegram"] : []),
        paired: true,
        paired_groups: status.paired_groups,
        authorization_repair_started: authorization.needs_repair,
        authorization_repair_reason: authorization.reason,
        ...nanoclawTelegramDiagnosticFields(diagnostics)
      };
    }
    if (Date.now() >= deadline) break;
    await sleep(Math.min(500, Math.max(50, deadline - Date.now())));
  }
  return null;
}

async function runNanoclawTelegramAdapterRepairJob(
  agent: string,
  resolved: { ok: true; entry: AppRegistryEntry; installDir: string },
  storage: ArmorerCoreStorage,
  resolvedConfigDir: string | undefined,
  options: SetupOptions
): Promise<{ job: JobRecord; response?: never } | { job?: never; response: JsonRecord }> {
  const env = await loadEnvFile(join(resolved.installDir, ".env"));
  const runtimeEnv = await nanoclawRuntimeEnvForEntry(resolved.entry, storage, resolvedConfigDir);
  const telegramToken = runtimeEnv.TELEGRAM_BOT_TOKEN || env.TELEGRAM_BOT_TOKEN || "";
  if (!telegramToken) return { response: { ok: false, message: "Save a Telegram bot token in NanoClaw setup before repairing the Telegram adapter." } };
  const conflict = await findTelegramTokenOwnerConflict(telegramToken, { owner_type: "installed_agent", owner_alias: agent }, setupConfigOptions(options));
  if (conflict) return { response: conflict };
  if (!env.WEBHOOK_PORT || !(await isPortAvailable(Number(env.WEBHOOK_PORT)))) {
    await mergeEnvFile(join(resolved.installDir, ".env"), {
      WEBHOOK_PORT: String(await resolveNanoclawWebhookPort(resolved.installDir, env.WEBHOOK_PORT))
    });
  }
  const configDir = resolvedConfigDir || "";
  const hostStateDir = configDir ? join(configDir, "host_processes") : join(resolved.installDir, ".armorer");
  const hostStatePath = join(hostStateDir, `${agent}.json`);
  const logPath = join(resolved.installDir, ".armorer-run.log");
  const pidPath = join(resolved.installDir, ".armorer-run.pid");
  const script = [
    ...nanoclawTelegramRuntimeBootstrapScript(),
    nanoclawFlushTelegramBacklogScript(),
    nanoclawUpgradeStateStampAndVerifyScript(),
    nanoclawManagedRuntimeScript({
      alias: agent,
      hostStateDir,
      pidPath,
      statePath: hostStatePath,
      logPath,
      command: "node dist/index.js",
      nativeModules: ["better-sqlite3"],
      forceRestart: true,
      restartMessage: "[armorer] Restarting NanoClaw so Telegram adapter changes are loaded.",
      startedMessage: "[armorer] NanoClaw daemon is running and the CLI socket is reachable.",
      exitedMessage: "[armorer] NanoClaw runtime exited before Telegram adapter repair completed. Check .armorer-run.log."
    }),
    nanoclawWaitAndWireTelegramPairingScript(),
    "printf '%s\\n' '[armorer] NanoClaw Telegram adapter repair finished.'"
  ].join("\n");
  const jobResult = await runCommandJob({
    type: "nanoclaw_telegram_pairing_repair",
    command: ["bash", "-c", script],
    cwd: resolved.installDir,
    description: "Repairing NanoClaw Telegram adapter.",
    env: nanoclawProcessEnv({
      TELEGRAM_BOT_TOKEN: telegramToken,
      ...runtimeEnv
    }),
    storage,
    waitForCompletion: options.waitForCompletion ?? false,
    observability: {
      traceType: "managed_app_setup",
      agentId: "nanoclaw",
      agentAlias: agent,
      source: "armorer-setup",
      name: `Repair NanoClaw Telegram adapter for ${agent}`
    }
  });
  const job = await storage.readJob(jobResult.job_id) || ({
    job_id: jobResult.job_id,
    type: "nanoclaw_telegram_pairing_repair",
    status: jobResult.ok ? "completed" : "failed",
    phase: jobResult.ok ? "completed" : "failed",
    message: "NanoClaw Telegram adapter repair job was created.",
    command: "",
    cwd: resolved.installDir,
    started_at: Date.now() / 1000,
    recent_output: []
  } as JobRecord);
  return { job };
}

async function runNanoclawTelegramPairingJob(
  agent: string,
  resolved: { ok: true; entry: AppRegistryEntry; installDir: string },
  storage: ArmorerCoreStorage,
  resolvedConfigDir: string | undefined,
  options: SetupOptions
): Promise<{ job: JobRecord; response?: never } | { job?: never; response: JsonRecord }> {
  const env = await loadEnvFile(join(resolved.installDir, ".env"));
  const runtimeEnv = await nanoclawRuntimeEnvForEntry(resolved.entry, storage, resolvedConfigDir);
  const telegramToken = runtimeEnv.TELEGRAM_BOT_TOKEN || env.TELEGRAM_BOT_TOKEN || "";
  if (!telegramToken) return { response: { ok: false, message: "Save a Telegram bot token in NanoClaw setup before starting pairing." } };
  const conflict = await findTelegramTokenOwnerConflict(telegramToken, { owner_type: "installed_agent", owner_alias: agent }, setupConfigOptions(options));
  if (conflict) return { response: conflict };
  if (!env.WEBHOOK_PORT || !(await isPortAvailable(Number(env.WEBHOOK_PORT)))) {
    await mergeEnvFile(join(resolved.installDir, ".env"), {
      WEBHOOK_PORT: String(await resolveNanoclawWebhookPort(resolved.installDir, env.WEBHOOK_PORT))
    });
  }
  const configDir = resolvedConfigDir || "";
  const hostStateDir = configDir ? join(configDir, "host_processes") : join(resolved.installDir, ".armorer");
  const hostStatePath = join(hostStateDir, `${agent}.json`);
  const logPath = join(resolved.installDir, ".armorer-run.log");
  const pidPath = join(resolved.installDir, ".armorer-run.pid");
  const script = [
    ...nanoclawTelegramRuntimeBootstrapScript(),
    nanoclawUpgradeStateStampAndVerifyScript(),
    nanoclawManagedRuntimeScript({
      alias: agent,
      hostStateDir,
      pidPath,
      statePath: hostStatePath,
      logPath,
      command: "node dist/index.js",
      nativeModules: ["better-sqlite3"],
      forceRestart: true,
      restartMessage: "[armorer] Restarting NanoClaw so Telegram credentials are loaded.",
      startedMessage: "[armorer] NanoClaw daemon is running and the CLI socket is reachable.",
      exitedMessage: "[armorer] NanoClaw runtime exited before Telegram pairing could start. Check .armorer-run.log."
    }),
    nanoclawScrubLocalSecretsScript(),
    nanoclawCreateTelegramPairingCodeScript("main"),
    nanoclawWaitAndWireTelegramPairingScript(),
    "printf '%s\\n' '[armorer] NanoClaw Telegram pairing helper finished. Refresh setup status; if the code is still pending, send the exact NanoClaw code shown above to the bot.'"
  ].join("\n");
  const jobResult = await runCommandJob({
    type: "nanoclaw_telegram_pairing",
    command: ["bash", "-c", script],
    cwd: resolved.installDir,
    description: "Starting NanoClaw Telegram pairing with the native NanoClaw adapter.",
    env: runtimeEnv,
    storage,
    waitForCompletion: options.waitForCompletion ?? false,
    observability: {
      traceType: "managed_app_setup",
      agentId: "nanoclaw",
      agentAlias: agent,
      source: "armorer-setup",
      name: `Start NanoClaw Telegram pairing for ${agent}`
    }
  });
  const job = await storage.readJob(jobResult.job_id) || ({
    job_id: jobResult.job_id,
    type: "nanoclaw_telegram_pairing",
    status: jobResult.ok ? "completed" : "failed",
    phase: jobResult.ok ? "completed" : "failed",
    message: "NanoClaw Telegram pairing job was created.",
    command: "",
    cwd: resolved.installDir,
    started_at: Date.now() / 1000,
    recent_output: []
  } as JobRecord);
  return { job };
}

function nanoclawTelegramRuntimeBootstrapScript(): string[] {
  return [
    "set -euo pipefail",
    "read_env(){ node -e \"const fs=require('fs'); const key=process.argv[1]; const raw=fs.existsSync('.env')?fs.readFileSync('.env','utf8'):''; const m=raw.match(new RegExp('^'+key+'=(.*)$','m')); if(m) console.log(m[1].trim())\" \"$1\"; }",
    "export TELEGRAM_BOT_TOKEN=\"${TELEGRAM_BOT_TOKEN:-$(read_env TELEGRAM_BOT_TOKEN)}\"",
    "[ -n \"$TELEGRAM_BOT_TOKEN\" ] || { printf '%s\\n' '[armorer] TELEGRAM_BOT_TOKEN is missing.' >&2; exit 2; }",
    "export WEBHOOK_PORT=\"${WEBHOOK_PORT:-$(read_env WEBHOOK_PORT)}\"",
    "export NANOCLAW_CREDENTIAL_GATEWAY=\"${NANOCLAW_CREDENTIAL_GATEWAY:-$(read_env NANOCLAW_CREDENTIAL_GATEWAY)}\"",
    "export ARMORER_NANOCLAW_CREDENTIAL_GATEWAY=\"${ARMORER_NANOCLAW_CREDENTIAL_GATEWAY:-$(read_env ARMORER_NANOCLAW_CREDENTIAL_GATEWAY)}\"",
    "export NANOCLAW_PROVIDER=\"${NANOCLAW_PROVIDER:-$(read_env NANOCLAW_PROVIDER)}\"",
    "export PROVIDER=\"${NANOCLAW_PROVIDER:-$(read_env PROVIDER)}\"",
    "export NANOCLAW_MODEL=\"${NANOCLAW_MODEL:-$(read_env NANOCLAW_MODEL)}\"",
    "export MODEL=\"${NANOCLAW_MODEL:-$(read_env MODEL)}\"",
    "export CODEX_MODEL=\"${CODEX_MODEL:-$(read_env CODEX_MODEL)}\"",
    "export ARMORER_OBSERVABILITY_ENDPOINT=\"${ARMORER_OBSERVABILITY_ENDPOINT:-$(read_env ARMORER_OBSERVABILITY_ENDPOINT)}\"",
    "export ARMORER_AGENT_ID=\"${ARMORER_AGENT_ID:-$(read_env ARMORER_AGENT_ID)}\"",
    "export ARMORER_AGENT_ALIAS=\"${ARMORER_AGENT_ALIAS:-$(read_env ARMORER_AGENT_ALIAS)}\"",
    "export ARMORER_SESSION_ID=\"${ARMORER_SESSION_ID:-$(read_env ARMORER_SESSION_ID)}\"",
    "export ARMORER_TRACE_SOURCE=\"${ARMORER_TRACE_SOURCE:-$(read_env ARMORER_TRACE_SOURCE)}\"",
    "export ARMORER_NANOCLAW_WORKER_UID=\"${ARMORER_NANOCLAW_WORKER_UID:-$(read_env ARMORER_NANOCLAW_WORKER_UID)}\"",
    "export ARMORER_NANOCLAW_WORKER_GID=\"${ARMORER_NANOCLAW_WORKER_GID:-$(read_env ARMORER_NANOCLAW_WORKER_GID)}\"",
    "nanoclaw_scrub_local_secrets(){",
    nanoclawScrubLocalSecretsScript(),
    "}",
    "trap nanoclaw_scrub_local_secrets EXIT",
    nanoclawMaterializeLocalSecretsScript(),
    "bash setup/add-telegram.sh",
    nanoclawPersistTelegramBotUsernameScript(),
    nanoclawPatchTelegramPairingRuntimeScript(),
    nanoclawTelegramGuardRuntimePatchScript(),
    nanoclawShortSocketPatchAndBuildScript(),
    nanoclawNormalizeRuntimePermissionsScript()
  ];
}

async function resolveNanoclawWebhookPort(installDir: string, preferred?: unknown): Promise<number> {
  const preferredPort = Number(String(preferred || "").trim());
  if (Number.isInteger(preferredPort) && preferredPort > 0 && await isPortAvailable(preferredPort)) return preferredPort;
  const env = await loadEnvFile(join(installDir, ".env"));
  const envPort = Number(String(env.WEBHOOK_PORT || "").trim());
  if (Number.isInteger(envPort) && envPort > 0 && await isPortAvailable(envPort)) return envPort;
  return findAvailablePort(3300);
}

async function findAvailablePort(start: number): Promise<number> {
  for (let port = start; port < start + 200; port += 1) {
    if (await isPortAvailable(port)) return port;
  }
  throw new Error(`No available NanoClaw webhook port found near ${start}.`);
}

async function isPortAvailable(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0) return false;
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, "0.0.0.0");
  });
}

export async function resolveInstalledApp(agent: string, expectedAgentId = "", configDir?: string): Promise<{ ok: true; entry: AppRegistryEntry; installDir: string } | { ok: false; message: string }> {
  const alias = String(agent || "").trim();
  if (!alias) return { ok: false, message: "Agent alias is required." };
  const registry = await readRegistry(configDir);
  const entry = registry[alias];
  if (!entry) return { ok: false, message: `${expectedAgentId || "Installed app"} instance '${alias}' is not installed.` };
  if (expectedAgentId && String(entry.agent_id || entry.name || "").trim().toLowerCase() !== expectedAgentId) return { ok: false, message: `'${alias}' is not a ${expectedAgentId} instance.` };
  const installDir = resolve(String(entry.install_path || ""));
  if (!existsSync(installDir)) return { ok: false, message: `Install path no longer exists: ${installDir}` };
  return { ok: true, entry, installDir };
}

async function updateRegistryEntry(alias: string, entry: AppRegistryEntry, configDir?: string): Promise<void> {
  const registry = await readRegistry(configDir);
  registry[alias] = entry;
  await writeRegistry(registry, configDir);
}

async function activeNanoclawSetupJob(storage: ArmorerCoreStorage, installDir: string): Promise<JobRecord | null> {
  return activeNanoclawJobForInstall(storage, installDir, ["nanoclaw_setup"]);
}

async function completedNanoclawSetupJob(storage: ArmorerCoreStorage, installDir: string, jobId: string): Promise<JobRecord | null> {
  const job = jobId ? await storage.readJob(jobId) : null;
  if (job && isNanoclawSetupJobForInstall(job, installDir) && String(job.status).toLowerCase() === "completed") return job;
  return latestNanoclawSetupJob(storage, installDir, (candidate) => String(candidate.status).toLowerCase() === "completed");
}

async function latestNanoclawSetupJob(storage: ArmorerCoreStorage, installDir: string, predicate: (job: JobRecord) => boolean): Promise<JobRecord | null> {
  const jobs = await storage.listJobs().catch(() => []);
  const candidates = jobs
    .filter((job) => isNanoclawSetupJobForInstall(job, installDir) && predicate(job))
    .sort((a, b) => Number(b.updated_at || b.started_at || 0) - Number(a.updated_at || a.started_at || 0));
  return candidates[0] || null;
}

function isNanoclawSetupJobForInstall(job: JobRecord, installDir: string): boolean {
  return String(job.type || "") === "nanoclaw_setup" && resolve(String(job.cwd || "")) === resolve(installDir);
}

function nanoclawOwner(agent: string): JsonRecord {
  return { type: "installed_agent", alias: agent };
}

function nanoclawOwnerFields(agent: string, pairingRequired = false, pendingPairingChannels: string[] = pairingRequired ? ["telegram"] : []): JsonRecord {
  return {
    owner: nanoclawOwner(agent),
    owner_alias: agent,
    target_app: "nanoclaw",
    pairing_required: pairingRequired,
    pending_pairing_channels: pendingPairingChannels
  };
}

async function activeNanoclawJobForInstall(storage: ArmorerCoreStorage, installDir: string, types: string[]): Promise<JobRecord | null> {
  return latestNanoclawJobForInstall(storage, installDir, types, (job) => ["queued", "running"].includes(String(job.status).toLowerCase()));
}

async function retireNanoclawPairingJob(storage: ArmorerCoreStorage, job: JobRecord, reason: string): Promise<void> {
  const pid = Number(job.worker_pid || 0);
  if (pid > 0) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // The worker may already have exited; the job record still needs to stop blocking retries.
    }
  }
  await storage.writeJob({
    ...job,
    status: "failed",
    phase: "cancelled",
    message: reason,
    returncode: job.returncode ?? 1,
    recent_output: [...(job.recent_output || []), `[armorer] ${reason}`].slice(-60),
    result: {
      ok: false,
      error: "pairing_invalidated",
      reason
    }
  });
}

async function latestNanoclawJobForInstall(storage: ArmorerCoreStorage, installDir: string, types: string[], predicate: (job: JobRecord) => boolean = () => true): Promise<JobRecord | null> {
  const wanted = new Set(types.map((type) => String(type || "").toLowerCase()));
  const jobs = await storage.listJobs().catch(() => []);
  const candidates = jobs
    .filter((job) => wanted.has(String(job.type || "").toLowerCase()) && resolve(String(job.cwd || "")) === resolve(installDir) && predicate(job))
    .sort((a, b) => Number(b.updated_at || b.started_at || 0) - Number(a.updated_at || a.started_at || 0));
  return candidates[0] || null;
}

function nanoclawSetupJobReuseResponse(agent: string, job: JobRecord, message: string, alreadyConfigured = false): JsonRecord {
  return {
    ok: true,
    message,
    job_id: job.job_id,
    job_type: job.type || "nanoclaw_setup",
    next: "track_job",
    agent,
    ...nanoclawOwnerFields(agent),
    reused_existing_job: true,
    already_configured: alreadyConfigured,
    job_status: job.status,
    job_phase: job.phase,
    steps: ["environment", "model-config", "secrets", "verification", "runtime"]
  };
}

function nanoclawTelegramPairingReuseResponse(agent: string, job: JobRecord, pending: JsonRecord | null, message: string, extra: JsonRecord = {}): JsonRecord {
  const outputState = nanoclawTelegramPairingStateFromJob(job);
  const pairingState = stringValue(extra.pairing_state);
  const pairingCode = stringValue(pending?.code) || (pairingState !== "invalidated" ? stringValue(outputState.pairing_code) : "");
  return {
    ok: true,
    message,
    job_id: job.job_id,
    job_type: job.type || "nanoclaw_telegram_pairing",
    next: "track_job",
    agent,
    ...nanoclawOwnerFields(agent, true),
    reused_existing_job: true,
    waiting_for_user: Boolean(pairingCode) && String(job.type || "") === "nanoclaw_telegram_pairing" && extra.pairing_state !== "polling_conflict",
    pairing_code: pairingCode,
    bot_username: stringValue(outputState.bot_username),
    paired: false,
    job_status: job.status,
    job_phase: job.phase,
    ...extra
  };
}

function nanoclawTelegramPendingResponse(agent: string, pending: JsonRecord, message: string, job?: JobRecord, extra: JsonRecord = {}): JsonRecord {
  const outputState = job ? nanoclawTelegramPairingStateFromJob(job) : {};
  return {
    ok: true,
    message,
    job_id: job?.job_id,
    job_type: job?.type || "nanoclaw_telegram_pairing",
    next: job?.job_id ? "track_job" : "",
    agent,
    ...nanoclawOwnerFields(agent, true),
    reused_existing_job: Boolean(job),
    waiting_for_user: true,
    pairing_code: stringValue(pending.code),
    bot_username: stringValue(outputState.bot_username),
    paired: false,
    job_status: job?.status || "pending",
    job_phase: job?.phase || "waiting_for_user",
    ...extra
  };
}

function nanoclawTelegramDiagnosticFields(diagnostics: NanoclawTelegramDiagnostics): JsonRecord {
  return {
    pairing_state: diagnostics.pairing_state,
    adapter_ready: diagnostics.adapter_ready,
    authorization_ready: diagnostics.authorization_ready,
    diagnostics: diagnostics.diagnostics,
    can_retry: diagnostics.can_retry,
    telegram_polling_conflict: diagnostics.telegram_polling_conflict
  };
}

function nanoclawTelegramPairingStateFromJob(job: JobRecord): JsonRecord {
  let inCodeBlock = false;
  let pairingCode = "";
  let botUsername = "";
  for (const rawLine of job.recent_output || []) {
    const line = String(rawLine || "").trim();
    if (line === "=== NANOCLAW SETUP: PAIR_TELEGRAM_CODE ===") {
      inCodeBlock = true;
      continue;
    }
    if (inCodeBlock && line.startsWith("CODE:")) {
      pairingCode = line.slice("CODE:".length).trim();
      continue;
    }
    if (inCodeBlock && line === "=== END ===") inCodeBlock = false;
    if (line.startsWith("BOT_USERNAME:")) botUsername = line.slice("BOT_USERNAME:".length).trim().replace(/^@+/, "");
  }
  return { pairing_code: pairingCode, bot_username: botUsername };
}

function nanoclawSetupExplicitSecretsRequested(payload: JsonRecord, providerSecrets: JsonRecord[]): boolean {
  if (providerSecrets.length > 0) return true;
  return [
    "telegramBotToken",
    "slackBotToken",
    "slackSigningSecret",
    "discordBotToken",
    "discordApplicationId",
    "discordPublicKey"
  ].some((key) => String(payload[key] || "").trim());
}

function nanoclawSetupConnectionGrantsRequested(payload: JsonRecord): boolean {
  return (Array.isArray(payload.connectionGrants) && payload.connectionGrants.length > 0)
    || (Array.isArray(payload.connection_grants) && payload.connection_grants.length > 0);
}

function nanoclawSetupSignature(value: JsonRecord): string {
  return `sha256:${createHash("sha256").update(stableJson(value)).digest("hex")}`;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as JsonRecord;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function finalizeNanoclawSetupJob(agent: string, configDir: string | undefined, setupSignature: string, result: { job_id: string; ok: boolean; returncode: number | null }): Promise<void> {
  const registry = await readRegistry(configDir);
  const entry = registry[agent];
  if (!entry) return;
  const state = recordValue(entry.app_config_state) || {};
  if (state.nanoclaw_setup_signature !== setupSignature) return;
  registry[agent] = {
    ...entry,
    app_config_state: {
      ...state,
      nanoclaw_setup_job_id: result.job_id,
      nanoclaw_setup_status: result.ok ? "completed" : "failed",
      nanoclaw_setup_returncode: result.returncode,
      nanoclaw_setup_completed_at: new Date().toISOString()
    }
  };
  await writeRegistry(registry, configDir);
}

async function loadEnvFile(path: string): Promise<Record<string, string>> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const raw of (await readFile(path, "utf8")).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const [key, ...rest] = line.split("=");
    out[key.trim()] = rest.join("=").trim().replace(/^['"]|['"]$/g, "");
  }
  return out;
}

async function mergeEnvFile(path: string, writes: Record<string, string>, deletes: string[] = []): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const current = await loadEnvFile(path);
  for (const key of deletes) delete current[key];
  for (const [key, value] of Object.entries(writes)) {
    if (String(value || "").trim()) current[key] = String(value).trim();
  }
  await writeFile(path, `${Object.entries(current).map(([key, value]) => `${key}=${value}`).join("\n")}\n`, "utf8");
}

function recordValue(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function stringArray(value: unknown, fallback: string[] = []): string[] {
  if (Array.isArray(value)) return [...new Set(value.flatMap((item) => stringArray(item, [])).filter(Boolean))];
  if (value && typeof value === "object") {
    const record = value as JsonRecord;
    const nested = record.items ?? record.values ?? record.selected ?? record.choices;
    if (nested !== undefined) return stringArray(nested, fallback);
    const scalar = record.value ?? record.item ?? record.key ?? record.id ?? record.choice_value;
    if (scalar !== undefined) return stringArray(scalar, fallback);
    return [...new Set(fallback.map((item) => String(item || "").trim()).filter(Boolean))];
  }
  const text = String(value ?? "").trim();
  if (!text) return [...new Set(fallback.map((item) => String(item || "").trim()).filter(Boolean))];
  if (text.toLowerCase() === "none") return [];
  return [...new Set(text.split(",").map((item) => item.trim()).filter(Boolean).filter((item) => item.toLowerCase() !== "none"))];
}

function stringValue(value: unknown): string {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value).trim() : "";
}

async function validateTelegramBotToken(token: string, options: SetupOptions): Promise<TelegramTokenValidation> {
  const trimmed = String(token || "").trim();
  if (!trimmed) {
    return { ok: false, bot_valid: false, status: "telegram_token_missing", message: "Telegram is enabled, but NanoClaw does not have a Telegram bot token in Armorer Vault yet." };
  }
  if (!/^\d{6,}:[A-Za-z0-9_-]{20,}$/.test(trimmed)) {
    return { ok: false, bot_valid: false, status: "telegram_token_invalid", message: "Telegram bot token is invalid or revoked.", sanitized_error: "Token format is not a BotFather token." };
  }
  const validator = options.telegramTokenValidator || validateTelegramBotTokenWithGetMe;
  return validator(trimmed);
}

async function validateTelegramBotTokenWithGetMe(token: string): Promise<TelegramTokenValidation> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/getMe`, {
      method: "GET",
      signal: controller.signal
    });
    const json = await response.json().catch(() => ({})) as JsonRecord;
    const result = recordValue(json.result) || {};
    if (response.ok && json.ok === true && result.id) {
      return {
        ok: true,
        bot_valid: true,
        status: "telegram_token_valid",
        username: String(result.username || "")
      };
    }
    return {
      ok: false,
      bot_valid: false,
      status: "telegram_token_invalid",
      message: "Telegram bot token is invalid or revoked.",
      sanitized_error: String(json.description || response.statusText || `Telegram getMe returned HTTP ${response.status}`).replace(token, "[redacted]")
    };
  } catch (error) {
    return {
      ok: false,
      bot_valid: false,
      status: "telegram_token_validation_unavailable",
      message: "Armorer could not validate the Telegram bot token right now. Check network access to Telegram, then retry.",
      sanitized_error: error instanceof Error ? error.message.replace(token, "[redacted]") : String(error).replace(token, "[redacted]")
    };
  } finally {
    clearTimeout(timeout);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeNanoclawSetupPayload(payload: JsonRecord): JsonRecord {
  const aliases: Record<string, string> = {
    display_name: "displayName",
    agent_name: "agentName",
    credential_gateway: "credentialGateway",
    enabled_channels: "enabledChannels",
    channels: "enabledChannels",
    enabled_skills: "enabledSkills",
    skills: "enabledSkills",
    provider_secrets: "providerSecrets",
    connection_grants: "connectionGrants",
    build_container: "buildContainer",
    init_cli_agent: "initCliAgent",
    setup_service: "setupService",
    reuse_existing_credentials: "reuseExistingCredentials",
    onecli_url: "onecliUrl",
    webhook_port: "webhookPort",
    anthropic_base_url: "anthropicBaseUrl",
    anthropic_api_key: "anthropicApiKey",
    provider_api_key: "providerApiKey",
    telegram_bot_token: "telegramBotToken",
    slack_bot_token: "slackBotToken",
    slack_signing_secret: "slackSigningSecret",
    discord_bot_token: "discordBotToken",
    discord_application_id: "discordApplicationId",
    discord_public_key: "discordPublicKey"
  };
  const out: JsonRecord = { ...payload };
  for (const [from, to] of Object.entries(aliases)) {
    if (out[to] === undefined && out[from] !== undefined) out[to] = out[from];
  }
  return out;
}

function normalizeNanoclawCredentialGateway(value: unknown): "armorer_vault" | null {
  const normalized = String(value || NANOCLAW_CREDENTIAL_GATEWAY).trim().toLowerCase().replace(/-/g, "_");
  if (!normalized || normalized === NANOCLAW_CREDENTIAL_GATEWAY || normalized === "armorer") return NANOCLAW_CREDENTIAL_GATEWAY;
  return null;
}

function scopedKey(scope: string, key: string): string {
  const normalizedScope = String(scope || "").toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const normalizedKey = String(key || "").toUpperCase().replace(/[^A-Z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  return `${normalizedScope || "APP"}__${normalizedKey}`;
}

function isSecretish(key: string): boolean {
  const upper = String(key || "").toUpperCase();
  return upper.endsWith("_KEY") || upper.endsWith("_TOKEN") || upper.endsWith("_SECRET") || upper.includes("PASSWORD");
}

async function armorerTelegramIdentity(store: ArmorerConfigStore): Promise<JsonRecord> {
  const token = await store.getArmorerTelegramBotToken();
  const guard = await readJsonIfExists(join(store.configDir, "guard_settings.json"));
  const alertChatId = String(guard.telegram_alert_chat_id || await store.getKey("TELEGRAM_ALERT_CHAT_ID") || "").trim();
  const adminChatIds = stringArray(guard.telegram_admin_chat_ids, splitList(await store.getKey("ARMORER_TELEGRAM_ADMIN_CHAT_IDS")));
  const adminUserIds = stringArray(guard.telegram_admin_user_ids, splitList(await store.getKey("ARMORER_TELEGRAM_ADMIN_USER_IDS")));
  return { available: Boolean(token && (alertChatId || adminChatIds.length || adminUserIds.length)), alert_chat_id: alertChatId, admin_chat_ids: adminChatIds, admin_user_ids: adminUserIds };
}

async function readJsonIfExists(path: string): Promise<JsonRecord> {
  if (!existsSync(path)) return {};
  try {
    return recordValue(JSON.parse(await readFile(path, "utf8"))) || {};
  } catch {
    return {};
  }
}

async function nanoclawTelegramPairingStatus(installDir: string): Promise<{ paired: boolean; paired_groups: number }> {
  const store = await readJsonIfExists(join(installDir, "data", "telegram-pairings.json"));
  const pairings = Array.isArray(store.pairings) ? store.pairings : [];
  const consumed = pairings.filter((item) => {
    const record = recordValue(item);
    return String(record?.status || "").toLowerCase() === "consumed";
  });
  const platformIds = new Set(
    consumed
      .map((item) => {
        const consumedDetails = recordValue(recordValue(item)?.consumed);
        return String(consumedDetails?.platformId || "").trim();
      })
      .filter(Boolean)
  );
  return { paired: consumed.length > 0, paired_groups: platformIds.size || consumed.length };
}

async function nanoclawTelegramPendingPairing(installDir: string): Promise<JsonRecord | null> {
  const store = await readJsonIfExists(join(installDir, "data", "telegram-pairings.json"));
  const pairings = Array.isArray(store.pairings) ? store.pairings : [];
  for (const item of [...pairings].reverse()) {
    const record = recordValue(item);
    if (!record) continue;
    if (String(record.status || "").toLowerCase() !== "pending") continue;
    const code = String(record.code || "").trim();
    if (!code) continue;
    return { ...record, code };
  }
  return null;
}

async function nanoclawTelegramAuthorizationStatus(installDir: string): Promise<{ needs_repair: boolean; reason: string }> {
  const consumed = await latestNanoclawConsumedTelegramPairing(installDir);
  if (!consumed) return { needs_repair: false, reason: "not_paired" };
  const platformId = String(consumed.platformId || "").trim();
  const userId = nanoclawTelegramPairedUserId(consumed);
  if (!platformId || !userId) return { needs_repair: true, reason: "missing_paired_user" };
  const dbPath = join(installDir, "data", "v2.db");
  if (!existsSync(dbPath)) return { needs_repair: true, reason: "missing_database" };
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const requiredTables = ["agent_groups", "messaging_groups", "messaging_group_agents", "agent_group_members", "user_roles", "users"];
    for (const table of requiredTables) {
      if (!sqliteTableExists(db, table)) return { needs_repair: true, reason: `missing_${table}` };
    }
    const group = db
      .prepare("SELECT id FROM messaging_groups WHERE channel_type = ? AND platform_id = ? LIMIT 1")
      .get("telegram", platformId) as { id?: string } | undefined;
    const agentGroup = db
      .prepare("SELECT id FROM agent_groups ORDER BY created_at LIMIT 1")
      .get() as { id?: string } | undefined;
    if (!group?.id || !agentGroup?.id) return { needs_repair: true, reason: "missing_group_wiring_target" };
    const member = db
      .prepare("SELECT 1 FROM agent_group_members WHERE user_id = ? AND agent_group_id = ? LIMIT 1")
      .get(userId, agentGroup.id);
    const owner = db.prepare("SELECT 1 FROM user_roles WHERE role = 'owner' AND agent_group_id IS NULL LIMIT 1").get();
    const wiring = db
      .prepare("SELECT 1 FROM messaging_group_agents WHERE messaging_group_id = ? AND agent_group_id = ? LIMIT 1")
      .get(group.id, agentGroup.id);
    if (!member) return { needs_repair: true, reason: "missing_member" };
    if (!owner) return { needs_repair: true, reason: "missing_owner" };
    if (!wiring) return { needs_repair: true, reason: "missing_wiring" };
    return { needs_repair: false, reason: "ready" };
  } catch {
    return { needs_repair: true, reason: "database_unreadable" };
  } finally {
    db?.close();
  }
}

async function nanoclawTelegramPairingDiagnostics(
  installDir: string,
  pendingPairing: JsonRecord | null = null,
  authorization: NanoclawTelegramAuthorization = { needs_repair: false, reason: "not_paired" },
  pairingStatus?: { paired: boolean; paired_groups: number }
): Promise<NanoclawTelegramDiagnostics> {
  const status = pairingStatus || await nanoclawTelegramPairingStatus(installDir);
  const pending = pendingPairing || await nanoclawTelegramPendingPairing(installDir);
  const diagnostics: string[] = [];
  const env = await loadEnvFile(join(installDir, ".env"));
  const logTail = await readTextTail(join(installDir, ".armorer-run.log"), 250000);
  const adapterReady = /Telegram (polling started|adapter initialized|pairing adapter ready)/i.test(logTail);
  const telegramPollingConflict = /Conflict:\s*terminated by other getUpdates request|only one bot instance is running/i.test(logTail);
  const botUsernameReady = Boolean(env.TELEGRAM_BOT_USERNAME) || /BOT_USERNAME:\s*\w+/i.test(logTail) || /userName:\s*['"][^'"]+['"]/i.test(logTail);
  const store = await readJsonIfExists(join(installDir, "data", "telegram-pairings.json"));
  const pairings = Array.isArray(store.pairings) ? store.pairings : [];
  const latestPending = pending || [...pairings].reverse().map(recordValue).find((item) => String(item?.status || "").toLowerCase() === "pending") || null;
  const latestInvalidated = !latestPending
    ? [...pairings].reverse().map(recordValue).find((item) => String(item?.status || "").toLowerCase() === "invalidated") || null
    : null;
  const pendingAttempts = latestPending && Array.isArray(latestPending.attempts) ? latestPending.attempts : [];
  const invalidatedAttempts = latestInvalidated && Array.isArray(latestInvalidated.attempts) ? latestInvalidated.attempts : [];
  const missedAttempts = [
    ...pendingAttempts,
    ...invalidatedAttempts
  ].filter((item) => recordValue(item)?.matched === false).length;
  const consumed = status.paired || pairings.some((item) => String(recordValue(item)?.status || "").toLowerCase() === "consumed");
  const inboundObserved = /Inbound (DM|message) received|Telegram pairing candidate|Channel registration skipped|no_agent_wired/i.test(logTail)
    || await nanoclawTelegramUnregisteredSenderObserved(installDir);

  if (status.paired && authorization.needs_repair) {
    diagnostics.push(`Telegram pairing is consumed, but authorization wiring needs repair: ${authorization.reason}.`);
  }
  if (status.paired && telegramPollingConflict) {
    diagnostics.push("Telegram is paired, but Telegram is rejecting polling because the same bot token is already being polled by another running bot instance. Stop the other instance or use a different bot token.");
  }
  if (latestPending && !consumed && !adapterReady) {
    diagnostics.push("Telegram pairing code is pending, but the NanoClaw Telegram adapter has not reported polling yet.");
  }
  if (latestPending && !consumed && adapterReady && !botUsernameReady) {
    diagnostics.push("Telegram adapter is running without a cached bot username; exact 4-digit private-DM codes are still accepted.");
  }
  if (latestPending && !consumed && telegramPollingConflict) {
    diagnostics.push("Telegram rejected NanoClaw polling because the same bot token is already being polled by another running bot instance. Stop the other instance or use a different bot token, then retry pairing.");
  }
  if (latestPending && inboundObserved && !consumed) {
    diagnostics.push("A Telegram message was observed after the pairing code was created, but the code has not been consumed.");
  }
  if (missedAttempts > 0) {
    diagnostics.push("A 4-digit Telegram pairing candidate was observed but did not match the pending code.");
  }
  if (latestInvalidated && !consumed) {
    diagnostics.push("The latest Telegram pairing code was invalidated by a stale or wrong Telegram update; start a fresh pairing code.");
  }
  return {
    pairing_state: telegramPollingConflict
      ? "polling_conflict"
      : nanoclawTelegramPairingState(status, latestPending, latestInvalidated, authorization),
    adapter_ready: adapterReady,
    authorization_ready: status.paired && !authorization.needs_repair && !telegramPollingConflict,
    diagnostics: [...new Set(diagnostics)],
    can_retry: Boolean((latestPending || latestInvalidated || telegramPollingConflict) && !status.paired),
    telegram_polling_conflict: telegramPollingConflict
  };
}

function nanoclawTelegramPairingState(
  status: { paired: boolean },
  pending: JsonRecord | null,
  invalidated: JsonRecord | null,
  authorization: NanoclawTelegramAuthorization
): string {
  if (status.paired) {
    return authorization.needs_repair ? "paired_needs_repair" : "paired";
  }
  if (pending) return "waiting_for_user";
  if (invalidated) return "invalidated";
  return "not_started";
}

function nanoclawDatabaseSummary(installDir: string, displayName: string): JsonRecord {
  const dbPath = join(installDir, "data", "v2.db");
  const empty = {
    database: { present: existsSync(dbPath), users: 0, agent_groups: 0, messaging_group_agents: 0, cli_display_name: displayName },
    groups: [],
    primary_group_id: ""
  };
  if (!existsSync(dbPath)) return empty;
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const userCountRow = sqliteTableExists(db, "users")
      ? db.prepare("select count(*) as count from users").get() as { count?: number } | undefined
      : undefined;
    const users = Number(userCountRow?.count || 0);
    const agentGroups = sqliteTableExists(db, "agent_groups")
      ? db.prepare("select id, name, folder, agent_provider from agent_groups order by created_at limit 25").all() as JsonRecord[]
      : [];
    const messagingGroupAgentsRow = sqliteTableExists(db, "messaging_group_agents")
      ? db.prepare("select count(*) as count from messaging_group_agents").get() as { count?: number } | undefined
      : undefined;
    const messagingGroupAgents = Number(messagingGroupAgentsRow?.count || 0);
    return {
      database: {
        present: true,
        users,
        agent_groups: agentGroups.length,
        messaging_group_agents: messagingGroupAgents,
        cli_display_name: displayName
      },
      groups: agentGroups,
      primary_group_id: String(agentGroups[0]?.id || "")
    };
  } catch {
    return empty;
  } finally {
    db?.close();
  }
}

async function readTextTail(path: string, maxBytes: number): Promise<string> {
  if (!existsSync(path)) return "";
  try {
    const raw = await readFile(path, "utf8");
    return raw.length > maxBytes ? raw.slice(-maxBytes) : raw;
  } catch {
    return "";
  }
}

async function nanoclawTelegramUnregisteredSenderObserved(installDir: string): Promise<boolean> {
  const dbPath = join(installDir, "data", "v2.db");
  if (!existsSync(dbPath)) return false;
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    if (!sqliteTableExists(db, "unregistered_senders")) return false;
    const columns = new Set((db.prepare("PRAGMA table_info(unregistered_senders)").all() as Array<{ name?: string }>).map((column) => String(column.name || "")));
    let where = "1 = 1";
    if (columns.has("platform_id")) where = "platform_id LIKE 'telegram:%'";
    else if (columns.has("channel_type")) where = "channel_type = 'telegram'";
    else if (columns.has("sender_user_id")) where = "sender_user_id LIKE 'telegram:%'";
    const row = db.prepare(`SELECT COUNT(*) AS count FROM unregistered_senders WHERE ${where}`).get() as { count?: number } | undefined;
    return Number(row?.count || 0) > 0;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

async function latestNanoclawConsumedTelegramPairing(installDir: string): Promise<JsonRecord | null> {
  const store = await readJsonIfExists(join(installDir, "data", "telegram-pairings.json"));
  const pairings = Array.isArray(store.pairings) ? store.pairings : [];
  for (const item of [...pairings].reverse()) {
    const record = recordValue(item);
    if (!record) continue;
    if (String(record?.status || "").toLowerCase() !== "consumed") continue;
    const consumed = recordValue(record.consumed);
    if (consumed?.platformId) return consumed;
  }
  return null;
}

function nanoclawTelegramPairedUserId(consumed: JsonRecord): string {
  const adminUserId = String(consumed.adminUserId || "").trim();
  if (adminUserId) return adminUserId.startsWith("telegram:") ? adminUserId : `telegram:${adminUserId}`;
  const platformId = String(consumed.platformId || "").trim();
  return consumed.isGroup ? "" : platformId;
}

function sqliteTableExists(db: Database.Database, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(table));
}

function splitList(value: unknown): string[] {
  return String(value || "").split(/[\n,]+/).map((item) => item.trim()).filter(Boolean);
}

async function reusableVaultSecretKey(store: ArmorerConfigStore, envKey: string, scope: string): Promise<string> {
  const normalizedEnvKey = String(envKey || "").trim().toUpperCase();
  if (!normalizedEnvKey) return "";
  const secrets = await store.armorerVault.listSecrets();
  const configuredVaultKeys = new Set(secrets.map((secret) => String(secret.key || "").toUpperCase()).filter(Boolean));
  const scoped = scopedKey(scope, normalizedEnvKey);
  const candidates = [
    scoped,
    normalizedEnvKey,
    `NANOCLAW__${normalizedEnvKey}`
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (!configuredVaultKeys.has(candidate.toUpperCase())) continue;
    if (await store.getKey(candidate)) return candidate;
  }

  const matching = secrets
    .filter((secret) => {
      const key = String(secret.key || "").toUpperCase();
      if (normalizedEnvKey === "TELEGRAM_BOT_TOKEN" && key === "ARMORER_TELEGRAM_BOT_TOKEN") return false;
      const aliases = Array.isArray(secret.aliases) ? secret.aliases.map((alias) => String(alias || "").toUpperCase()) : [];
      return key === normalizedEnvKey || key.endsWith(`__${normalizedEnvKey}`) || aliases.includes(normalizedEnvKey);
    })
    .sort((left, right) => String(right.updated_at || "").localeCompare(String(left.updated_at || "")));
  for (const secret of matching) {
    const key = String(secret.key || "").trim();
    if (key && await store.getKey(key)) return key;
  }
  return "";
}

function nanoclawProviderSecretsFromPayload(provider: string, payload: JsonRecord) {
  const explicit = Array.isArray(payload.providerSecrets) ? payload.providerSecrets : [];
  const out = explicit.flatMap((item) => {
    const record = recordValue(item);
    if (!record) return [];
    const key = String(record.key || "").trim();
    const value = String(record.value || "").trim();
    const type = String(record.type || "generic").trim();
    const hostPattern = String(record.hostPattern || "").trim();
    if (!key || !value || !hostPattern) return [];
    return [{
      key,
      value,
      type,
      hostPattern,
      headerName: optionalString(record.headerName),
      valueFormat: optionalString(record.valueFormat)
    }];
  });
  if (out.length) return out;

  const route = NANOCLAW_PROVIDER_SECRET_ROUTES[provider];
  if (!route) return [];
  const value = route.payloadKeys.map((key) => String(payload[key] || "").trim()).find(Boolean) || "";
  if (!value) return [];
  return [{
    key: route.key,
    value,
    type: route.type,
    hostPattern: route.hostPattern,
    headerName: route.headerName,
    valueFormat: route.valueFormat
  }];
}

async function nanoclawRuntimeEnvForEntry(entry: AppRegistryEntry, storage?: ArmorerCoreStorage, configDir?: string): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  const installDir = resolve(String(entry.install_path || ""));
  const resolvedConfigDir = storage?.paths.configDir || configDir;
  const appEnv = await loadEnvFile(join(installDir, ".env"));
  for (const key of [
    "WEBHOOK_PORT",
    "TZ",
    "NANOCLAW_CREDENTIAL_GATEWAY",
    "ARMORER_NANOCLAW_CREDENTIAL_GATEWAY",
    "NANOCLAW_PROVIDER",
    "NANOCLAW_MODEL",
    "PROVIDER",
    "MODEL",
    "CODEX_MODEL",
    "ANTHROPIC_BASE_URL",
    "MINIMAX_ANTHROPIC_BASE_URL",
    "ARMORER_NANOCLAW_SKIP_ONECLI_GATEWAY",
    "LOG_LEVEL",
    "ARMORER_NANOCLAW_DEBUG_WORKER",
    "ARMORER_NANOCLAW_KEEP_WORKER",
    "ARMORER_NANOCLAW_WORKER_UID",
    "ARMORER_NANOCLAW_WORKER_GID",
    "ARMORER_OBSERVABILITY_ENDPOINT",
    "ARMORER_AGENT_ID",
    "ARMORER_AGENT_ALIAS",
    "ARMORER_SESSION_ID",
    "ARMORER_TRACE_SOURCE"
  ]) {
    if (appEnv[key]) env[key] = appEnv[key];
  }
  Object.assign(env, observabilityEnvForAgent({
    agentId: "nanoclaw",
    agentAlias: String(entry.name || "nanoclaw"),
    source: "nanoclaw:telegram"
  }));
  Object.assign(env, nanoclawSocketEnv(String(entry.name || "nanoclaw")));
  Object.assign(env, nanoclawProcessEnv());
  Object.assign(env, await armorerGuardRuntimeEnv(resolvedConfigDir).catch(() => ({})));
  Object.assign(env, agentBrowserEnvForAgentEntry(entry, { configDir: resolvedConfigDir }));
  const secretKeys = recordValue(recordValue(entry.armorer_vault)?.secret_keys) || {};
  const assignedCredentialEnvKeys = assignedCredentialEnvKeySetForAgentEntry(entry);
  const store = new ArmorerConfigStore({ configDir: resolvedConfigDir });
  const telegramIdentity = await armorerTelegramIdentity(store).catch(() => null);
  if (telegramIdentity) {
    if (telegramIdentity.alert_chat_id) env.TELEGRAM_ALERT_CHAT_ID = String(telegramIdentity.alert_chat_id);
    if (Array.isArray(telegramIdentity.admin_chat_ids) && telegramIdentity.admin_chat_ids.length) {
      env.ARMORER_TELEGRAM_ADMIN_CHAT_IDS = telegramIdentity.admin_chat_ids.map(String).join(",");
    }
    if (Array.isArray(telegramIdentity.admin_user_ids) && telegramIdentity.admin_user_ids.length) {
      env.ARMORER_TELEGRAM_ADMIN_USER_IDS = telegramIdentity.admin_user_ids.map(String).join(",");
    }
  }
  for (const [envKey, vaultKey] of Object.entries(secretKeys)) {
    if (assignedCredentialEnvKeys.has(String(envKey))) continue;
    const value = await store.getKey(String(vaultKey || ""));
    if (value) env[String(envKey)] = value;
  }
  Object.assign(env, await assignedCredentialRuntimeEnvForAgentEntry(entry, { configDir: resolvedConfigDir }));
  return env;
}

async function guardStateForSetup(configDir?: string): Promise<JsonObject> {
  const settings = { ...defaultArmorerGuardSettings(), ...(await loadArmorerGuardSettings(configDir)) };
  const status = await armorerGuardStatus({ configDir }).catch((error) => ({
    available: false,
    enabled: false,
    binary_path: "",
    version: "",
    last_error: error instanceof Error ? error.message : String(error)
  }));
  return {
    available: Boolean(status.available),
    enabled: Boolean(settings.guard_enabled ?? true) && String(process.env.ARMORER_TS_GUARD_ENABLED || "").trim().toLowerCase() !== "false",
    mcp_proxy_enabled: Boolean(settings.mcp_proxy_enabled ?? true),
    binary_path: String(status.binary_path || settings.binary_path || process.env.ARMORER_GUARD_BIN || ""),
    version: String(status.version || settings.version || ""),
    last_error: String(status.last_error || settings.last_error || "")
  };
}

function dockerClientEnv(): Record<string, string> {
  const out: Record<string, string> = { DOCKER_BUILDKIT: "1" };
  const nodeBin = dirname(process.execPath);
  const basePath = `/opt/homebrew/bin:/opt/homebrew/sbin:${nodeBin}:${process.env.PATH || ""}`;
  if (process.platform === "darwin") {
    for (const socket of [
      join(process.env.HOME || "", ".colima", "default", "docker.sock"),
      join(process.env.HOME || "", ".colima", "docker.sock"),
      join(process.env.HOME || "", ".docker", "run", "docker.sock")
    ]) {
      if (!socket || !existsSync(socket)) continue;
      const candidate = { DOCKER_HOST: `unix://${socket}`, DOCKER_CONTEXT: "", PATH: basePath };
      if (!dockerEndpointWorks(candidate)) continue;
      out.DOCKER_HOST = candidate.DOCKER_HOST;
      out.DOCKER_CONTEXT = "";
      out.PATH = basePath;
      break;
    }
  }
  if (!out.PATH) out.PATH = `${nodeBin}:${process.env.PATH || ""}`;
  if (process.env.DOCKER_CONFIG) out.DOCKER_CONFIG = process.env.DOCKER_CONFIG;
  if (!out.DOCKER_HOST && process.env.DOCKER_HOST) out.DOCKER_HOST = process.env.DOCKER_HOST;
  if (!out.DOCKER_HOST && process.env.DOCKER_CONTEXT) out.DOCKER_CONTEXT = process.env.DOCKER_CONTEXT;
  return out;
}

function dockerEndpointWorks(env: Record<string, string>): boolean {
  try {
    execFileSync("docker", ["version"], {
      env: { ...process.env, ...env },
      stdio: "ignore",
      timeout: 5000
    });
    return true;
  } catch {
    return false;
  }
}

function nanoclawProcessEnv(base: Record<string, string> = dockerClientEnv()): Record<string, string> {
  const nodeEnv = compatibleManagedNodeEnv(base.PATH || process.env.PATH || "");
  const pythonEnv = nodeGypPythonEnv();
  return {
    ...base,
    CI: "true",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    PNPM_CONFIG_CONFIRM_MODULES_PURGE: "false",
    ...nodeEnv,
    ...pythonEnv,
    ...codexHostAuthEnv()
  };
}

function nodeGypPythonEnv(): Record<string, string> {
  const explicit = String(process.env.ARMORER_NODE_GYP_PYTHON || process.env.NODE_GYP_FORCE_PYTHON || process.env.npm_config_python || "").trim();
  const candidates = [
    explicit,
    "/usr/bin/python3",
    "/opt/homebrew/bin/python3",
    "/usr/local/bin/python3",
    "python3"
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate.includes("/") && !existsSync(candidate)) continue;
    if (!pythonCanRunNodeGyp(candidate)) continue;
    return {
      PYTHON: candidate,
      npm_config_python: candidate,
      NODE_GYP_FORCE_PYTHON: candidate
    };
  }
  return {};
}

function pythonCanRunNodeGyp(candidate: string): boolean {
  try {
    execFileSync(candidate, ["-c", "import plistlib; import xml.parsers.expat"], {
      stdio: "ignore",
      timeout: 5000
    });
    return true;
  } catch {
    return false;
  }
}

function optionalString(value: unknown): string | undefined {
  const text = String(value || "").trim();
  return text || undefined;
}

function nanoclawManagedProviderList(): string[] {
  return Object.keys(NANOCLAW_PROVIDER_MODELS).filter((provider) => NANOCLAW_ARMORER_MANAGED_PROVIDERS.has(provider));
}

function pickNanoclawManagedProviders<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([provider]) => NANOCLAW_ARMORER_MANAGED_PROVIDERS.has(provider)));
}

function nanoclawProviderAddonScript(provider: string): string {
  if (provider === "minimax") {
    return [
      "set -euo pipefail",
      '"${ARMORER_NANOCLAW_NODE_RESOLVED:-node}" --input-type=module <<\'NODE\'',
      "import fs from 'node:fs';",
      "function ensureLine(path, line) {",
      "  const text = fs.existsSync(path) ? fs.readFileSync(path, 'utf8') : '';",
      "  if (text.includes(line)) return;",
      "  fs.writeFileSync(path, `${text.trimEnd()}\\n${line}\\n`);",
      "}",
      "function writeIfChanged(path, text) {",
      "  fs.mkdirSync(path.split('/').slice(0, -1).join('/'), { recursive: true });",
      "  if (fs.existsSync(path) && fs.readFileSync(path, 'utf8') === text) return;",
      "  fs.writeFileSync(path, text);",
      "}",
      `const baseUrl = ${JSON.stringify(NANOCLAW_MINIMAX_ANTHROPIC_BASE_URL)};`,
      "writeIfChanged('src/providers/minimax.ts', `",
      "import { readEnvFile } from '../env.js';",
      "import { registerProviderContainerConfig } from './provider-container-registry.js';",
      "",
      "const MINIMAX_ANTHROPIC_BASE_URL = ${JSON.stringify(baseUrl)};",
      "",
      "registerProviderContainerConfig('minimax', (ctx) => {",
      "  const dotenv = readEnvFile(['ANTHROPIC_BASE_URL', 'MINIMAX_ANTHROPIC_BASE_URL']);",
      "  const anthropicBaseUrl = dotenv.MINIMAX_ANTHROPIC_BASE_URL || dotenv.ANTHROPIC_BASE_URL || MINIMAX_ANTHROPIC_BASE_URL;",
      "  return {",
      "    env: {",
      "      ANTHROPIC_BASE_URL: anthropicBaseUrl,",
      "      ANTHROPIC_API_KEY: ctx.hostEnv.MINIMAX_API_KEY || ctx.hostEnv.ANTHROPIC_API_KEY || 'placeholder',",
      "      ANTHROPIC_AUTH_TOKEN: '',",
      "    },",
      "  };",
      "});",
      "`);",
      "writeIfChanged('container/agent-runner/src/providers/minimax.ts', `",
      "import { ClaudeProvider } from './claude.js';",
      "import { registerProvider } from './provider-registry.js';",
      "import type { ProviderOptions } from './types.js';",
      "",
      "const MINIMAX_ANTHROPIC_BASE_URL = ${JSON.stringify(baseUrl)};",
      "",
      "registerProvider('minimax', (opts: ProviderOptions) => new ClaudeProvider({",
      "  ...opts,",
      "  env: {",
      "    ...(opts.env ?? {}),",
      "    ANTHROPIC_BASE_URL: opts.env?.ANTHROPIC_BASE_URL || process.env.ANTHROPIC_BASE_URL || MINIMAX_ANTHROPIC_BASE_URL,",
      "    ANTHROPIC_API_KEY: opts.env?.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY || 'placeholder',",
      "    ANTHROPIC_AUTH_TOKEN: '',",
      "  },",
      "}));",
      "`);",
      "ensureLine('src/providers/index.ts', \"import './minimax.js';\");",
      "ensureLine('container/agent-runner/src/providers/index.ts', \"import './minimax.js';\");",
      "console.log('[armorer] NanoClaw MiniMax provider wired through Claude SDK compatibility.');",
      "NODE"
    ].join("\n");
  }
  if (provider !== "codex") {
    return [
      "set -euo pipefail",
      `printf '%s\\n' '[armorer] ${provider} provider is handled by NanoClaw native setup; no add-on build is required.'`
    ].join("\n");
  }
  return [
    "set -euo pipefail",
    nanoclawDockerShellExports(),
    "printf '%s\\n' '[armorer] Installing NanoClaw Codex provider add-on...'",
    "git fetch origin providers",
    "git show origin/providers:src/providers/codex.ts > src/providers/codex.ts",
    "git show origin/providers:container/agent-runner/src/providers/codex.ts > container/agent-runner/src/providers/codex.ts",
    "git show origin/providers:container/agent-runner/src/providers/codex-app-server.ts > container/agent-runner/src/providers/codex-app-server.ts",
    "git show origin/providers:container/agent-runner/src/providers/codex.factory.test.ts > container/agent-runner/src/providers/codex.factory.test.ts",
    "case \"$(uname -m)\" in",
    "  arm64|aarch64) bun_archive=bun-linux-aarch64.zip ;;",
    "  x86_64|amd64) bun_archive=bun-linux-x64.zip ;;",
    "  *) printf '%s\\n' \"[armorer] Unsupported Bun architecture: $(uname -m)\" >&2; exit 65 ;;",
    "esac",
    "export ARMORER_NANOCLAW_BUN_ARCHIVE=\"$bun_archive\"",
    "if [ ! -s \"container/$ARMORER_NANOCLAW_BUN_ARCHIVE\" ]; then",
    "  printf '%s\\n' \"[armorer] Downloading Bun runtime archive for Docker build: $ARMORER_NANOCLAW_BUN_ARCHIVE\"",
    "  curl -fL --retry 4 --retry-all-errors --connect-timeout 20 --max-time 180 -o \"container/$ARMORER_NANOCLAW_BUN_ARCHIVE\" \"https://github.com/oven-sh/bun/releases/latest/download/$ARMORER_NANOCLAW_BUN_ARCHIVE\"",
    "fi",
    '"${ARMORER_NANOCLAW_NODE_RESOLVED:-node}" --input-type=module <<\'NODE\'',
    "import fs from 'node:fs';",
    "function ensureLine(path, line) {",
    "  const text = fs.existsSync(path) ? fs.readFileSync(path, 'utf8') : '';",
    "  if (text.includes(line)) return;",
    "  fs.writeFileSync(path, `${text.trimEnd()}\\n${line}\\n`);",
    "}",
    "function ensureAfter(path, needle, insert) {",
    "  const text = fs.readFileSync(path, 'utf8');",
    "  if (text.includes(insert.trim())) return;",
    "  if (!text.includes(needle)) throw new Error(`Could not find ${needle} in ${path}`);",
    "  fs.writeFileSync(path, text.replace(needle, `${needle}\\n${insert}`));",
    "}",
    "function ensureDockerArg(path, name, defaultValue) {",
    "  let text = fs.readFileSync(path, 'utf8');",
    "  const line = `ARG ${name}=${defaultValue}`;",
    "  if (new RegExp(`^ARG\\\\s+${name}(?:=|\\\\s|$)`, 'm').test(text)) return;",
    "  const claudeArg = text.match(/^ARG\\s+CLAUDE_CODE_VERSION[^\\n]*$/m);",
    "  const firstArg = text.match(/^ARG\\s+[^\\n]+$/m);",
    "  const anchor = claudeArg?.[0] || firstArg?.[0] || '';",
    "  if (anchor) text = text.replace(anchor, `${anchor}\\n${line}`);",
    "  else text = `${line}\\n${text}`;",
    "  fs.writeFileSync(path, text);",
    "}",
    "function ensureDockerCliInstall(path, marker, insert) {",
    "  let text = fs.readFileSync(path, 'utf8');",
    "  text = text.replace(/RUN --mount=type=cache,target=\\/root\\/\\.cache\\/pnpm\\s+n\\s+pnpm install -g \"@openai\\/codex@\\$\\{CODEX_VERSION\\}\"/g, insert.trim());",
    "  fs.writeFileSync(path, text);",
    "  if (text.includes(insert.trim())) return;",
    "  const markerIndex = text.indexOf(marker);",
    "  const fallbackMarker = 'ENV PATH=\"/root/.bun/bin:${PATH}\"';",
    "  const firstGlobalInstall = text.search(/RUN\\s+.*pnpm\\s+install\\s+-g\\s+/);",
    "  let insertAt = -1;",
    "  if (markerIndex >= 0) {",
    "    const lineEnd = text.indexOf('\\n', markerIndex);",
    "    insertAt = lineEnd < 0 ? text.length : lineEnd + 1;",
    "  } else if (firstGlobalInstall >= 0) {",
    "    const lineEnd = text.indexOf('\\n', firstGlobalInstall);",
    "    insertAt = lineEnd < 0 ? text.length : lineEnd + 1;",
    "  } else if (text.includes(fallbackMarker)) {",
    "    const lineEnd = text.indexOf('\\n', text.indexOf(fallbackMarker));",
    "    insertAt = lineEnd < 0 ? text.length : lineEnd + 1;",
    "  } else {",
    "    insertAt = text.length;",
    "  }",
    "  fs.writeFileSync(path, `${text.slice(0, insertAt)}\\n${insert}\\n${text.slice(insertAt)}`);",
    "}",
    "function ensureAgentBrowserDockerRuntime(path) {",
    "  let text = fs.readFileSync(path, 'utf8');",
    "  const marker = '# ARMORER_AGENT_BROWSER_RUNTIME_PATCH';",
    "  text = text",
    "    .replace(/agent-browser@latest/g, 'agent-browser@${AGENT_BROWSER_VERSION}')",
    "    .replace(/\\n?RUN --mount=type=cache,target=\\/root\\/\\.cache\\/pnpm[^\\n]*pnpm install -g \"agent-browser@(?:latest|\\$\\{AGENT_BROWSER_VERSION\\})\"[^\\n]*(?:\\n)?/g, '\\n')",
    "    .replace(/\\n?RUN[^\\n]*pnpm install -g \"agent-browser@(?:latest|\\$\\{AGENT_BROWSER_VERSION\\})\"[^\\n]*(?:\\n)?/g, '\\n')",
    "    .replace(/\\n?RUN[^\\n]*agent-browser install --with-deps[^\\n]*(?:\\n)?/g, '\\n');",
    "  if (text.includes(marker)) {",
    "    fs.writeFileSync(path, text);",
    "    return;",
    "  }",
    "  const block = `",
    "${marker}",
    "ENV AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium",
    "RUN set -eux; \\\\",
    "    apt-get update; \\\\",
    "    apt-get install -y --no-install-recommends chromium; \\\\",
    "    rm -rf /var/lib/apt/lists/*; \\\\",
    "    pnpm install -g \"agent-browser@\\${AGENT_BROWSER_VERSION}\"; \\\\",
    "    AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium agent-browser doctor --offline --quick --json",
    "`.trim();",
    "  const codexMarker = '@openai/codex@${CODEX_VERSION}';",
    "  const fallbackMarker = 'ENV PATH=\"/root/.bun/bin:${PATH}\"';",
    "  const codexIndex = text.indexOf(codexMarker);",
    "  const fallbackIndex = text.indexOf(fallbackMarker);",
    "  const firstRun = text.search(/^RUN\\s+/m);",
    "  let insertAt = text.length;",
    "  if (codexIndex >= 0) {",
    "    const lineEnd = text.indexOf('\\n', codexIndex);",
    "    insertAt = lineEnd < 0 ? text.length : lineEnd + 1;",
    "  } else if (fallbackIndex >= 0) {",
    "    const lineEnd = text.indexOf('\\n', fallbackIndex);",
    "    insertAt = lineEnd < 0 ? text.length : lineEnd + 1;",
    "  } else if (firstRun >= 0) {",
    "    const lineEnd = text.indexOf('\\n', firstRun);",
    "    insertAt = lineEnd < 0 ? text.length : lineEnd + 1;",
    "  }",
    "  fs.writeFileSync(path, `${text.slice(0, insertAt)}${insertAt > 0 && !text.slice(0, insertAt).endsWith('\\n') ? '\\n' : ''}${block}\\n${text.slice(insertAt)}`);",
    "}",
    "function ensureVendoredBunDockerfilePatch() {",
    "  const path = 'container/Dockerfile';",
    "  const archive = process.env.ARMORER_NANOCLAW_BUN_ARCHIVE || 'bun-linux-x64.zip';",
    "  let text = fs.readFileSync(path, 'utf8');",
    "  if (text.includes('ARMORER_VENDORED_BUN_PATCH') || /COPY\\s+bun-linux-(?:x64|aarch64)\\.zip\\s+\\/tmp\\//.test(text) || text.includes('/usr/local/bin/bun')) return;",
    "  const fetchPattern = /RUN\\s+curl\\s+-fsSL\\s+https:\\/\\/bun\\.sh\\/install\\s+\\|\\s+bash/g;",
    "  const install = `# ARMORER_VENDORED_BUN_PATCH\\nCOPY ${archive} /tmp/bun.zip\\nRUN unzip -q /tmp/bun.zip -d /tmp/bun \\\\n    && mkdir -p /root/.bun/bin \\\\n    && cp /tmp/bun/bun-*/bun /root/.bun/bin/bun \\\\n    && chmod +x /root/.bun/bin/bun \\\\n    && rm -rf /tmp/bun /tmp/bun.zip`;",
    "  if (fetchPattern.test(text)) {",
    "    text = text.replace(fetchPattern, install);",
    "  } else {",
    "    const marker = 'ENV PATH=\"/root/.bun/bin:${PATH}\"';",
    "    if (!text.includes(marker)) return;",
    "    text = text.replace(marker, `${install}\\n${marker}`);",
    "  }",
    "  fs.writeFileSync(path, text);",
    "}",
    "function ensureOneCliCertRelocationPatch() {",
    "  const path = 'src/container-runner.ts';",
    "  let text = fs.readFileSync(path, 'utf8');",
    "  if (!text.includes('ARMORER_ONECLI_CERT_RELOCATION_PATCH')) {",
    "    const helper = String.raw`",
    "// ARMORER_ONECLI_CERT_RELOCATION_PATCH",
    "const ONECLI_CERT_CONTAINER_PATHS = ['/tmp/onecli-gateway-ca.pem', '/tmp/onecli-combined-ca.pem'];",
    "",
    "function parseOneCliCertVolumeSpec(spec: string): { hostPath: string; containerPath: string; mode: string } | null {",
    "  for (const containerPath of ONECLI_CERT_CONTAINER_PATHS) {",
    "    const marker = ':' + containerPath;",
    "    const index = spec.lastIndexOf(marker);",
    "    if (index <= 0) continue;",
    "    const suffix = spec.slice(index + marker.length);",
    "    if (suffix && !suffix.startsWith(':')) continue;",
    "    return {",
    "      hostPath: spec.slice(0, index),",
    "      containerPath,",
    "      mode: suffix.startsWith(':') ? suffix.slice(1) : ''",
    "    };",
    "  }",
    "  return null;",
    "}",
    "",
    "function relocateOneCliCertMounts(args: string[]): void {",
    "  const certDir = path.join(DATA_DIR, 'runtime', 'onecli-certs');",
    "  const relocated: string[] = [];",
    "",
    "  for (let index = 0; index < args.length - 1; index++) {",
    "    if (args[index] !== '-v' && args[index] !== '--volume') continue;",
    "    const parsed = parseOneCliCertVolumeSpec(args[index + 1]);",
    "    if (!parsed) continue;",
    "",
    "    let stat: ReturnType<typeof fs.statSync>;",
    "    try {",
    "      stat = fs.statSync(parsed.hostPath);",
    "    } catch (err) {",
    "      throw new Error('OneCLI CA mount source is missing for ' + parsed.containerPath + ': ' + (err instanceof Error ? err.message : String(err)));",
    "    }",
    "    if (!stat.isFile() || stat.size <= 0) {",
    "      throw new Error('OneCLI CA mount source for ' + parsed.containerPath + ' must be a non-empty file, got ' + (stat.isDirectory() ? 'directory' : 'non-file'));",
    "    }",
    "",
    "    fs.mkdirSync(certDir, { recursive: true });",
    "    const target = path.join(certDir, path.basename(parsed.containerPath));",
    "    if (path.resolve(parsed.hostPath) !== path.resolve(target)) {",
    "      fs.copyFileSync(parsed.hostPath, target);",
    "      fs.chmodSync(target, 0o644);",
    "    }",
    "    const mode = parsed.mode ? ':' + parsed.mode : '';",
    "    args[index + 1] = target + ':' + parsed.containerPath + mode;",
    "    relocated.push(parsed.containerPath);",
    "  }",
    "",
    "  if (relocated.length > 0) {",
    "    log.info('Relocated OneCLI cert mounts', { count: relocated.length, targets: relocated, certDir });",
    "  }",
    "}",
    "`;",
    "    const marker = 'async function buildContainerArgs(';",
    "    if (!text.includes(marker)) throw new Error(`Could not find ${marker} in ${path}`);",
    "    text = text.replace(marker, `${helper}\\n\\n${marker}`);",
    "  }",
    "  const legacyAfter = \"  const onecliApplied = await onecli.applyContainerConfig(args, { addHostMapping: false, agent: agentIdentifier });\\n  if (!onecliApplied) {\\n    throw new Error('OneCLI gateway not applied — refusing to spawn container without credentials');\\n  }\";",
    "  const applyLinePattern = /^(\\s*)const onecliApplied = await onecli\\.applyContainerConfig\\(args, \\{ addHostMapping: false, agent: agentIdentifier \\}\\);$/m;",
    "  if (!text.includes('relocateOneCliCertMounts(args);')) {",
    "    if (text.includes(legacyAfter)) text = text.replace(legacyAfter, `${legacyAfter}\\n  relocateOneCliCertMounts(args);`);",
    "    else if (applyLinePattern.test(text)) text = text.replace(applyLinePattern, (_match, indent) => `${indent}const onecliApplied = await onecli.applyContainerConfig(args, { addHostMapping: false, agent: agentIdentifier });\\n${indent}relocateOneCliCertMounts(args);`);",
    "    else throw new Error(`Could not find OneCLI apply block in ${path}`);",
    "  }",
    "  fs.writeFileSync(path, text);",
    "}",
    "function ensureManagedCodexGatewayPatch() {",
    "  const path = 'src/container-runner.ts';",
    "  let text = fs.readFileSync(path, 'utf8');",
    "  if (!text.includes('ARMORER_CODEX_ONECLI_GATEWAY_SKIP_PATCH')) {",
    "    const helper = String.raw`",
    "// ARMORER_CODEX_ONECLI_GATEWAY_SKIP_PATCH",
    "function shouldSkipOneCliGatewayForCodex(provider: string, providerContribution: ProviderContainerContribution): boolean {",
    "  if (process.env.ARMORER_NANOCLAW_SKIP_ONECLI_GATEWAY !== '1') return false;",
    "  void providerContribution;",
    "  return ['codex', 'claude', 'minimax', 'opencode'].includes(provider);",
    "}",
    "`;",
    "    const marker = 'async function buildContainerArgs(';",
    "    if (!text.includes(marker)) throw new Error(`Could not find ${marker} in ${path}`);",
    "    text = text.replace(marker, `${helper}\\n\\n${marker}`);",
    "  }",
    "  const legacyMountGuard = \"  if (process.env.ARMORER_NANOCLAW_SKIP_ONECLI_GATEWAY !== '1') return false;\\n  if (provider !== 'codex') return false;\\n  return Boolean(providerContribution.mounts?.some((mount) => mount.containerPath === '/home/node/.codex'));\";",
    "  const providerGuard = \"  if (process.env.ARMORER_NANOCLAW_SKIP_ONECLI_GATEWAY !== '1') return false;\\n  void providerContribution;\\n  return provider === 'codex';\";",
    "  const managedProviderGuard = \"  if (process.env.ARMORER_NANOCLAW_SKIP_ONECLI_GATEWAY !== '1') return false;\\n  void providerContribution;\\n  return ['codex', 'claude', 'minimax', 'opencode'].includes(provider);\";",
    "  if (text.includes(legacyMountGuard)) text = text.replace(legacyMountGuard, managedProviderGuard);",
    "  if (text.includes(providerGuard)) text = text.replace(providerGuard, managedProviderGuard);",
    "  const legacyBlock = \"  if (agentIdentifier) {\\n    await onecli.ensureAgent({ name: agentGroup.name, identifier: agentIdentifier });\\n  }\\n  const onecliApplied = await onecli.applyContainerConfig(args, { addHostMapping: false, agent: agentIdentifier });\\n  if (!onecliApplied) {\\n    throw new Error('OneCLI gateway not applied — refusing to spawn container without credentials');\\n  }\\n  relocateOneCliCertMounts(args);\\n  log.info('OneCLI gateway applied', { containerName });\";",
    "  const legacyBlockWithoutLog = \"  if (agentIdentifier) {\\n    await onecli.ensureAgent({ name: agentGroup.name, identifier: agentIdentifier });\\n  }\\n  const onecliApplied = await onecli.applyContainerConfig(args, { addHostMapping: false, agent: agentIdentifier });\\n  if (!onecliApplied) {\\n    throw new Error('OneCLI gateway not applied — refusing to spawn container without credentials');\\n  }\\n  relocateOneCliCertMounts(args);\";",
    "  const legacyApplyOnlyBlock = \"  const onecliApplied = await onecli.applyContainerConfig(args, { addHostMapping: false, agent: agentIdentifier });\\n  if (!onecliApplied) {\\n    throw new Error('OneCLI gateway not applied — refusing to spawn container without credentials');\\n  }\\n  relocateOneCliCertMounts(args);\";",
    "  const currentGatewayBlock = String.raw`  try {",
    "    if (agentIdentifier) {",
    "      await onecli.ensureAgent({ name: agentGroup.name, identifier: agentIdentifier });",
    "    }",
    "    const onecliApplied = await onecli.applyContainerConfig(args, { addHostMapping: false, agent: agentIdentifier });",
    "    relocateOneCliCertMounts(args);",
    "    if (onecliApplied) {",
    "      log.info('OneCLI gateway applied', { containerName });",
    "    } else {",
    "      log.warn('OneCLI gateway not applied — container will have no credentials', { containerName });",
    "    }",
    "  } catch (err) {",
    "    log.warn('OneCLI gateway error — container will have no credentials', { containerName, err });",
    "  }`;",
    "  const currentGatewayBlockWithoutRelocation = String.raw`  try {",
    "    if (agentIdentifier) {",
    "      await onecli.ensureAgent({ name: agentGroup.name, identifier: agentIdentifier });",
    "    }",
    "    const onecliApplied = await onecli.applyContainerConfig(args, { addHostMapping: false, agent: agentIdentifier });",
    "    if (onecliApplied) {",
    "      log.info('OneCLI gateway applied', { containerName });",
    "    } else {",
    "      log.warn('OneCLI gateway not applied — container will have no credentials', { containerName });",
    "    }",
    "  } catch (err) {",
    "    log.warn('OneCLI gateway error — container will have no credentials', { containerName, err });",
    "  }`;",
    "  const legacyCodexPatchedBlock = \"  if (shouldSkipOneCliGatewayForCodex(provider, providerContribution)) {\\n    log.info('Skipping OneCLI gateway for Codex provider; using mounted Codex auth instead.', { containerName, provider });\\n  } else {\\n    if (agentIdentifier) {\\n      await onecli.ensureAgent({ name: agentGroup.name, identifier: agentIdentifier });\\n    }\\n    const onecliApplied = await onecli.applyContainerConfig(args, { addHostMapping: false, agent: agentIdentifier });\\n    if (!onecliApplied) {\\n      throw new Error('OneCLI gateway not applied — refusing to spawn container without credentials');\\n    }\\n    relocateOneCliCertMounts(args);\\n    log.info('OneCLI gateway applied', { containerName });\\n  }\";",
    "  const patchedBlock = \"  if (shouldSkipOneCliGatewayForCodex(provider, providerContribution)) {\\n    log.info('Skipping OneCLI gateway for Armorer-managed provider; using Armorer Vault/runtime credentials instead.', { containerName, provider });\\n  } else {\\n    if (agentIdentifier) {\\n      await onecli.ensureAgent({ name: agentGroup.name, identifier: agentIdentifier });\\n    }\\n    const onecliApplied = await onecli.applyContainerConfig(args, { addHostMapping: false, agent: agentIdentifier });\\n    if (!onecliApplied) {\\n      throw new Error('OneCLI gateway not applied — refusing to spawn container without credentials');\\n    }\\n    relocateOneCliCertMounts(args);\\n    log.info('OneCLI gateway applied', { containerName });\\n  }\";",
    "  if (!text.includes(patchedBlock)) {",
    "    if (text.includes(legacyBlock)) text = text.replace(legacyBlock, patchedBlock);",
    "    else if (text.includes(legacyBlockWithoutLog)) text = text.replace(legacyBlockWithoutLog, patchedBlock);",
    "    else if (text.includes(legacyApplyOnlyBlock)) text = text.replace(legacyApplyOnlyBlock, patchedBlock);",
    "    else if (text.includes(currentGatewayBlock)) text = text.replace(currentGatewayBlock, patchedBlock);",
    "    else if (text.includes(currentGatewayBlockWithoutRelocation)) text = text.replace(currentGatewayBlockWithoutRelocation, patchedBlock);",
    "    else if (text.includes(legacyCodexPatchedBlock)) text = text.replace(legacyCodexPatchedBlock, patchedBlock);",
    "    else throw new Error(`Could not find OneCLI gateway block in ${path}`);",
    "  }",
    "  fs.writeFileSync(path, text);",
    "}",
    "function ensureAssignedCredentialEnvPassthroughPatch() {",
    "  const path = 'src/container-runner.ts';",
    "  let text = fs.readFileSync(path, 'utf8');",
    "  if (!text.includes('ARMORER_ASSIGNED_CREDENTIAL_ENV_PASSTHROUGH_PATCH')) {",
    "    const helper = String.raw`",
    "// ARMORER_ASSIGNED_CREDENTIAL_ENV_PASSTHROUGH_PATCH",
    "function armorerAssignedCredentialEnv(): Record<string, string> {",
    "  const marker = 'ARMORER_AGENT_ASSIGNED_CREDENTIAL_ENV_KEYS';",
    "  const env: Record<string, string> = {};",
    "  for (const key of String(process.env[marker] || '').split(',')) {",
    "    const normalized = key.trim();",
    "    if (!/^[A-Z_][A-Z0-9_]*$/.test(normalized)) continue;",
    "    const value = process.env[normalized];",
    "    if (value) env[normalized] = value;",
    "  }",
    "  return env;",
    "}",
    "`;",
    "    const marker = 'async function buildContainerArgs(';",
    "    if (!text.includes(marker)) throw new Error(`Could not find ${marker} in ${path}`);",
    "    text = text.replace(marker, `${helper}\\n\\n${marker}`);",
    "  }",
    "  const needle = \"  // OneCLI gateway — injects HTTPS_PROXY + certs so container API calls\";",
    "  const argsNeedle = \"  const args: string[] = ['run', '--rm', '--name', containerName, '--label', CONTAINER_INSTALL_LABEL];\";",
    "  const injection = \"  // Armorer-managed credentials assigned to this installed agent.\\n  for (const [key, value] of Object.entries(armorerAssignedCredentialEnv())) {\\n    args.push('-e', `${key}=${value}`);\\n  }\\n\\n\";",
    "  if (!text.includes('Armorer-managed credentials assigned to this installed agent.')) {",
    "    if (text.includes(needle)) text = text.replace(needle, `${injection}${needle}`);",
    "    else if (text.includes(argsNeedle)) text = text.replace(argsNeedle, `${argsNeedle}\\n${injection}`);",
    "    else throw new Error(`Could not find credential passthrough insertion point in ${path}`);",
    "  }",
    "  fs.writeFileSync(path, text);",
    "}",
    "function findFunctionRange(text, name) {",
    "  const pattern = new RegExp(`(?:export\\\\s+)?(?:async\\\\s+)?function\\\\s+${name}\\\\s*\\\\(`);",
    "  const match = pattern.exec(text);",
    "  if (!match) throw new Error(`Could not find function ${name}`);",
    "  const start = match.index;",
    "  const open = text.indexOf('{', start);",
    "  if (open < 0) throw new Error(`Could not find opening brace for function ${name}`);",
    "  let depth = 0;",
    "  for (let index = open; index < text.length; index += 1) {",
    "    const char = text[index];",
    "    if (char === '{') depth += 1;",
    "    if (char === '}') {",
    "      depth -= 1;",
    "      if (depth === 0) return { start, bodyStart: open + 1, end: index + 1 };",
    "    }",
    "  }",
    "  throw new Error(`Could not find closing brace for function ${name}`);",
    "}",
    "function previewSource(text, range) {",
    "  return text.slice(range.start, Math.min(range.end, range.start + 1600));",
    "}",
    "function firstPresentMarker(text, markers) {",
    "  return markers.find((marker) => text.includes(marker)) || '';",
    "}",
    "function ensureDockerMountRealpathPatch() {",
    "  const path = 'src/container-runner.ts';",
    "  let text = fs.readFileSync(path, 'utf8');",
    "  let range = findFunctionRange(text, 'buildMounts');",
    "  if (!text.includes('ARMORER_DOCKER_MOUNT_REALPATH_PATCH')) {",
    "    const helper = String.raw`",
    "// ARMORER_DOCKER_MOUNT_REALPATH_PATCH",
    "function canonicalHostMountPath(hostPath: string): string {",
    "  const applianceInstallRoot = process.env.ARMORER_INSTALL_ROOT || '/app/installed';",
    "  const hostInstallRoot = process.env.ARMORER_HOST_INSTALL_ROOT || (process.env.ARMORER_HOST_CONFIG_DIR ? path.join(process.env.ARMORER_HOST_CONFIG_DIR, 'installed') : '');",
    "  if (hostInstallRoot && (hostPath === applianceInstallRoot || hostPath.startsWith(applianceInstallRoot + path.sep))) {",
    "    return path.join(hostInstallRoot, path.relative(applianceInstallRoot, hostPath));",
    "  }",
    "  try {",
    "    return fs.realpathSync(hostPath);",
    "  } catch {",
    "    return hostPath;",
    "  }",
    "}",
    "`;",
    "    text = `${text.slice(0, range.end)}\\n\\n${helper}${text.slice(range.end)}`;",
    "  }",
    "  const legacyHelper = \"function canonicalHostMountPath(hostPath: string): string {\\n  try {\\n    return fs.realpathSync(hostPath);\\n  } catch {\\n    return hostPath;\\n  }\\n}\";",
    "  const translatedHelper = \"function canonicalHostMountPath(hostPath: string): string {\\n  const applianceInstallRoot = process.env.ARMORER_INSTALL_ROOT || '/app/installed';\\n  const hostInstallRoot = process.env.ARMORER_HOST_INSTALL_ROOT || (process.env.ARMORER_HOST_CONFIG_DIR ? path.join(process.env.ARMORER_HOST_CONFIG_DIR, 'installed') : '');\\n  if (hostInstallRoot && (hostPath === applianceInstallRoot || hostPath.startsWith(applianceInstallRoot + path.sep))) {\\n    return path.join(hostInstallRoot, path.relative(applianceInstallRoot, hostPath));\\n  }\\n  try {\\n    return fs.realpathSync(hostPath);\\n  } catch {\\n    return hostPath;\\n  }\\n}\";",
    "  if (text.includes(legacyHelper)) text = text.replace(legacyHelper, translatedHelper);",
    "  range = findFunctionRange(text, 'buildMounts');",
    "  const replacement = 'return mounts.map((mount) => ({ ...mount, hostPath: canonicalHostMountPath(mount.hostPath) }));';",
    "  const functionText = text.slice(range.start, range.end);",
    "  if (!functionText.includes(replacement)) {",
    "    const matches = [...functionText.matchAll(/return\\s+mounts\\s*;/g)];",
    "    if (!matches.length) throw new Error(`Could not find buildMounts return in ${path}. Nearby buildMounts source:\\n${previewSource(text, range)}`);",
    "    const match = matches[matches.length - 1];",
    "    const index = range.start + (match.index || 0);",
    "    text = `${text.slice(0, index)}${replacement}${text.slice(index + match[0].length)}`;",
    "  }",
    "  fs.writeFileSync(path, text);",
    "}",
    "function ensureWorkerContainerLogCapturePatch() {",
    "  const path = 'src/container-runner.ts';",
    "  let text = fs.readFileSync(path, 'utf8');",
    "  if (text.includes('ARMORER_WORKER_LOG_CAPTURE_PATCH')) return;",
    "  const helper = String.raw`",
    "// ARMORER_WORKER_LOG_CAPTURE_PATCH",
    "function workerContainerLogPath(containerName: string): string {",
    "  return path.join(DATA_DIR, 'runtime', 'worker-logs', containerName + '.log');",
    "}",
    "",
    "function shouldCaptureWorkerLogs(): boolean {",
    "  return process.env.ARMORER_NANOCLAW_DEBUG_WORKER === '1';",
    "}",
    "",
    "function workerLogSensitiveEnvValues(): string[] {",
    "  const values: string[] = [];",
    "  for (const [key, value] of Object.entries(process.env)) {",
    "    if (!value || value.length < 8) continue;",
    "    if (!/(TOKEN|SECRET|PASSWORD|API_?KEY|AUTH|CREDENTIAL)/i.test(key)) continue;",
    "    values.push(value);",
    "  }",
    "  return values.sort((a, b) => b.length - a.length);",
    "}",
    "",
    "function redactWorkerContainerLogChunk(value: string): string {",
    "  let redacted = value;",
    "  for (const secret of workerLogSensitiveEnvValues()) {",
    "    redacted = redacted.split(secret).join('[redacted]');",
    "  }",
    "  return redacted",
    "    .replace(/\\b\\d{5,}:[A-Za-z0-9_-]{20,}\\b/g, '[redacted-telegram-token]')",
    "    .replace(/(Bearer\\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[redacted]')",
    "    .replace(/(\"(?:access|refresh|id)_token\"\\s*:\\s*\")[^\"]+(\")/gi, '$1[redacted]$2')",
    "    .replace(/(\"(?:api_key|apiKey|secret|password|token)\"\\s*:\\s*\")[^\"]+(\")/gi, '$1[redacted]$2');",
    "}",
    "",
    "function appendWorkerContainerLog(containerName: string, stream: 'stdout' | 'stderr', data: Buffer | string): string {",
    "  const logPath = workerContainerLogPath(containerName);",
    "  fs.mkdirSync(path.dirname(logPath), { recursive: true });",
    "  const chunk = redactWorkerContainerLogChunk(data.toString());",
    "  if (chunk) fs.appendFileSync(logPath, '[' + new Date().toISOString() + '] ' + stream + ': ' + chunk);",
    "  return logPath;",
    "}",
    "`;",
    "  const helperMarker = firstPresentMarker(text, [",
    "    'export async function startContainer(',",
    "    'async function startContainer(',",
    "    'async function spawnContainer('",
    "  ]);",
    "  if (!helperMarker) throw new Error(`Could not find worker container spawn function in ${path}`);",
    "  text = text.replace(helperMarker, `${helper}\\n\\n${helperMarker}`);",
    "  const stderrNeedle = \"  // Log stderr\\n  container.stderr?.on('data', (data) => {\\n    for (const line of data.toString().trim().split('\\\\n')) {\\n      if (line) log.debug(line, { container: agentGroup.folder });\\n    }\\n  });\";",
    "  const stderrPatch = \"  // Log stderr\\n  container.stderr?.on('data', (data) => {\\n    const output = redactWorkerContainerLogChunk(data.toString());\\n    let workerLog = '';\\n    if (shouldCaptureWorkerLogs()) workerLog = appendWorkerContainerLog(containerName, 'stderr', data);\\n    for (const line of output.trim().split('\\\\n')) {\\n      if (!line) continue;\\n      if (shouldCaptureWorkerLogs()) log.warn(line, { container: agentGroup.folder, containerName, workerLog });\\n      else log.debug(line, { container: agentGroup.folder });\\n    }\\n  });\";",
    "  if (!text.includes(stderrNeedle)) throw new Error('Could not patch worker stderr capture.');",
    "  text = text.replace(stderrNeedle, stderrPatch);",
    "  const stdoutNeedle = \"  // stdout is unused in v2 (all IO is via session DB)\\n  container.stdout?.on('data', () => {});\";",
    "  const stdoutPatch = \"  // stdout is unused in v2 (all IO is via session DB)\\n  container.stdout?.on('data', (data) => {\\n    if (shouldCaptureWorkerLogs()) appendWorkerContainerLog(containerName, 'stdout', data);\\n  });\";",
    "  if (!text.includes(stdoutNeedle)) throw new Error('Could not patch worker stdout capture.');",
    "  text = text.replace(stdoutNeedle, stdoutPatch);",
    "  const closeNeedle = \"    log.info('Container exited', { sessionId: session.id, code, containerName });\";",
    "  const closePatch = \"    if (code && code !== 0) {\\n      log.warn('Worker container exited with non-zero code', { sessionId: session.id, code, containerName, workerLog: workerContainerLogPath(containerName) });\\n    }\\n    log.info('Container exited', { sessionId: session.id, code, containerName });\";",
    "  if (!text.includes(closeNeedle)) throw new Error('Could not patch worker close log.');",
    "  text = text.replace(closeNeedle, closePatch);",
    "  const argsNeedle = \"  const args: string[] = ['run', '--rm', '--name', containerName, '--label', CONTAINER_INSTALL_LABEL];\";",
    "  const argsPatch = \"  const args: string[] = ['run', '--rm', '--name', containerName, '--label', CONTAINER_INSTALL_LABEL];\\n  if (process.env.ARMORER_NANOCLAW_KEEP_WORKER === '1') {\\n    const rmIndex = args.indexOf('--rm');\\n    if (rmIndex >= 0) args.splice(rmIndex, 1);\\n  }\";",
    "  if (!text.includes(argsNeedle)) throw new Error('Could not patch worker --rm control.');",
    "  text = text.replace(argsNeedle, argsPatch);",
    "  fs.writeFileSync(path, text);",
    "}",
    "function ensureCodexHomeAuthPatch() {",
    "  const path = 'src/providers/codex.ts';",
    "  let text = fs.readFileSync(path, 'utf8');",
    "  if (text.includes('ARMORER_CODEX_HOME_AUTH_PATCH')) return;",
    "  const needle = \"  const hostHome = ctx.hostEnv.HOME;\\n  if (hostHome) {\\n    const hostAuth = path.join(hostHome, '.codex', 'auth.json');\\n    if (fs.existsSync(hostAuth)) {\\n      fs.copyFileSync(hostAuth, path.join(codexDir, 'auth.json'));\\n    }\\n  }\";",
    "  const insert = String.raw`  // ARMORER_CODEX_HOME_AUTH_PATCH",
    "  const hostCodexDirs: string[] = [];",
    "  if (ctx.hostEnv.ARMORER_HOST_CODEX_DIR) hostCodexDirs.push(ctx.hostEnv.ARMORER_HOST_CODEX_DIR);",
    "  if (ctx.hostEnv.CODEX_HOME) hostCodexDirs.push(ctx.hostEnv.CODEX_HOME);",
    "  if (ctx.hostEnv.ARMORER_HOST_CODEX_LOGIN_HOME) hostCodexDirs.push(path.join(ctx.hostEnv.ARMORER_HOST_CODEX_LOGIN_HOME, '.codex'));",
    "  if (ctx.hostEnv.HOME) hostCodexDirs.push(path.join(ctx.hostEnv.HOME, '.codex'));",
    "  let copiedCodexAuth = false;",
    "  for (const hostCodexDir of hostCodexDirs) {",
    "    const hostAuth = path.join(hostCodexDir, 'auth.json');",
    "    if (fs.existsSync(hostAuth)) {",
    "      fs.copyFileSync(hostAuth, path.join(codexDir, 'auth.json'));",
    "      copiedCodexAuth = true;",
    "      break;",
    "    }",
    "  }",
    "  if (!copiedCodexAuth && ctx.hostEnv.ARMORER_NANOCLAW_SKIP_ONECLI_GATEWAY === '1') {",
    "    throw new Error('NanoClaw Codex auth missing: no auth.json found in [' + hostCodexDirs.join(', ') + ']. Run codex login on the host or mount ~/.codex before retrying.');",
    "  }`;",
    "  if (!text.includes(needle)) throw new Error('Could not patch Codex auth home lookup.');",
    "  fs.writeFileSync(path, text.replace(needle, insert));",
    "}",
    "function ensureProviderErrorVisibilityPatch() {",
    "  const path = 'container/agent-runner/src/poll-loop.ts';",
    "  let text = fs.readFileSync(path, 'utf8');",
    "  if (!text.includes('ARMORER_PROVIDER_ERROR_VISIBILITY_PATCH')) {",
    "    const helper = String.raw`",
    "// ARMORER_PROVIDER_ERROR_VISIBILITY_PATCH",
    "function dispatchProviderError(event: Extract<ProviderEvent, { type: 'error' }>, routing: RoutingContext): void {",
    "  if (event.retryable) return;",
    "  const detail = event.classification ? event.message + ' (' + event.classification + ')' : event.message;",
    "  writeMessageOut({",
    "    id: generateId(),",
    "    in_reply_to: routing.inReplyTo,",
    "    kind: 'chat',",
    "    platform_id: routing.platformId,",
    "    channel_type: routing.channelType,",
    "    thread_id: routing.threadId,",
    "    content: JSON.stringify({ text: 'NanoClaw provider error: ' + detail }),",
    "  });",
    "}",
    "`;",
    "    const marker = 'function handleEvent(event: ProviderEvent, _routing: RoutingContext): void {';",
    "    if (!text.includes(marker)) throw new Error(`Could not find ${marker} in ${path}`);",
    "    text = text.replace(marker, `${helper}\\n\\n${marker}`);",
    "  }",
    "  if (!text.includes('dispatchProviderError(event, routing);')) {",
    "    const marker = \"      } else if (event.type === 'result') {\\n\";",
    "    if (!text.includes(marker)) throw new Error(`Could not find result event branch in ${path}`);",
    "    text = text.replace(marker, \"      } else if (event.type === 'error' && !event.retryable) {\\n        markCompleted(initialBatchIds);\\n        dispatchProviderError(event, routing);\\n        query.abort();\\n        break;\\n      } else if (event.type === 'result') {\\n\");",
    "  }",
    "  if (!text.includes('ARMORER_CODEX_TURN_CLOSURE_PATCH')) {",
    "    const marker = \"        }\\n      }\\n    }\\n  } finally {\\n\";",
    "    if (!text.includes(marker)) throw new Error(`Could not find result branch close in ${path}`);",
    "    text = text.replace(marker, \"        }\\n        // ARMORER_CODEX_TURN_CLOSURE_PATCH\\n        query.end();\\n        break;\\n      }\\n    }\\n  } finally {\\n\");",
    "  }",
    "  fs.writeFileSync(path, text);",
    "}",
    "ensureLine('src/providers/index.ts', \"import './codex.js';\");",
    "ensureLine('container/agent-runner/src/providers/index.ts', \"import './codex.js';\");",
    "ensureDockerArg('container/Dockerfile', 'CODEX_VERSION', '0.124.0');",
    "ensureDockerArg('container/Dockerfile', 'AGENT_BROWSER_VERSION', '0.27.1');",
    "ensureDockerCliInstall('container/Dockerfile', 'pnpm install -g \"@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}\"', 'RUN --mount=type=cache,target=/root/.cache/pnpm pnpm install -g \"@openai/codex@${CODEX_VERSION}\"');",
    "ensureAgentBrowserDockerRuntime('container/Dockerfile');",
    "ensureVendoredBunDockerfilePatch();",
    "ensureCodexHomeAuthPatch();",
    "ensureOneCliCertRelocationPatch();",
    "ensureManagedCodexGatewayPatch();",
    "ensureAssignedCredentialEnvPassthroughPatch();",
    "ensureDockerMountRealpathPatch();",
    "ensureWorkerContainerLogCapturePatch();",
    "ensureProviderErrorVisibilityPatch();",
    "NODE",
    nanoclawPinnedPnpmInstallCommand(),
    "pnpm add -D @types/bun",
    "pnpm rebuild better-sqlite3",
    nanoclawTelegramGuardRuntimePatchScript(),
    nanoclawShortSocketPatchAndBuildScript(),
    "pnpm run build",
    nanoclawDockerfileFrontendPreflightScript(),
    "pnpm exec tsx setup/index.ts --step container",
    "printf '%s\\n' '[armorer] NanoClaw Codex provider add-on installed.'"
  ].join("\n");
}

function nanoclawDockerfileFrontendPreflightScript(): string {
  return [
    "node --input-type=module <<'NODE'",
    "import { spawn } from 'node:child_process';",
    "import fs from 'node:fs';",
    "const dockerfile = 'container/Dockerfile';",
    "const frontend = 'docker/dockerfile:1.7';",
    "if (!fs.existsSync(dockerfile) || !fs.readFileSync(dockerfile, 'utf8').includes(frontend)) {",
    "  process.exit(0);",
    "}",
    "console.log(`[armorer] Checking Dockerfile frontend ${frontend}.`);",
    "const child = spawn('docker', ['pull', frontend], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });",
    "let output = '';",
    "for (const stream of [child.stdout, child.stderr]) {",
    "  stream.on('data', (chunk) => {",
    "    output += chunk.toString();",
    "    if (output.length > 8000) output = output.slice(-8000);",
    "  });",
    "}",
    "const finish = (code) => {",
    "  if (output.trim()) console.error(output.trim().split(/\\r?\\n/).slice(-20).join('\\n'));",
    "  process.exit(code);",
    "};",
    "const timer = setTimeout(() => {",
    "  child.kill('SIGTERM');",
    "  console.error(`[armorer] Docker could not resolve Dockerfile frontend ${frontend} within 45s. Check Docker registry access, then retry.`);",
    "  finish(124);",
    "}, 45000);",
    "child.on('exit', (code, signal) => {",
    "  clearTimeout(timer);",
    "  if (code === 0) {",
    "    console.log(`[armorer] Dockerfile frontend ${frontend} is cached.`);",
    "    process.exit(0);",
    "  }",
    "  console.error(`[armorer] Docker could not pull Dockerfile frontend ${frontend} (exit ${code ?? signal}). Check Docker registry access, then retry.`);",
    "  finish(code || 1);",
    "});",
    "child.on('error', (err) => {",
    "  clearTimeout(timer);",
    "  console.error(`[armorer] Could not run docker pull for Dockerfile frontend ${frontend}: ${err.message}`);",
    "  finish(1);",
    "});",
    "NODE"
  ].join("\n");
}

function nanoclawDockerShellExports(): string {
  const nodePath = compatibleManagedNodeEnv(process.env.PATH || "").ARMORER_NANOCLAW_NODE_RESOLVED || process.execPath;
  const nodeBin = dirname(nodePath).replace(/"/g, "\\\"");
  return [
    "export DOCKER_BUILDKIT=1",
    `export PATH="${nodeBin}:/opt/homebrew/bin:/opt/homebrew/sbin:$PATH"`,
    "hash -r 2>/dev/null || true",
    "if [ \"$(uname -s)\" = \"Darwin\" ]; then",
    "  _armorer_colima_socket=\"$HOME/.colima/default/docker.sock\"",
    "  _armorer_desktop_socket=\"$HOME/.docker/run/docker.sock\"",
    "  if [ -S \"$_armorer_colima_socket\" ] || [ -d \"$HOME/.colima/default\" ] || docker context inspect colima >/dev/null 2>&1; then",
    "    export DOCKER_CONTEXT=\"\"",
    "    export DOCKER_HOST=\"unix://$_armorer_colima_socket\"",
    "    if ! docker info >/dev/null 2>&1 && command -v colima >/dev/null 2>&1; then",
    "      printf '%s\\n' '[armorer] Starting Colima for NanoClaw container setup.'",
    "      colima start >/dev/null 2>&1 || true",
    "      for _armorer_docker_wait in $(seq 1 45); do",
    "        docker info >/dev/null 2>&1 && break",
    "        sleep 2",
    "      done",
    "    fi",
    "    if docker info >/dev/null 2>&1; then",
    "      printf '%s\\n' '[armorer] Using Colima Docker socket for NanoClaw.'",
    "    else",
    "      printf '%s\\n' '[armorer] Colima Docker socket is not ready; falling back to default Docker endpoint.'",
    "      unset DOCKER_HOST",
    "      unset DOCKER_CONTEXT",
    "    fi",
    "  elif [ -S \"$_armorer_desktop_socket\" ]; then",
    "    export DOCKER_CONTEXT=\"\"",
    "    export DOCKER_HOST=\"unix://$_armorer_desktop_socket\"",
    "    printf '%s\\n' '[armorer] Using Docker Desktop socket for NanoClaw.'",
    "  fi",
    "fi"
  ].join("\n");
}

function nanoclawSyncProviderScript(provider: string, model: string, assistantName: string): string {
  return [
    "node --input-type=module <<'NODE'",
    "const fromModule = (mod) => mod.default && typeof mod.default === 'object' ? { ...mod.default, ...mod } : mod;",
    "const { initDb } = fromModule(await import('./dist/db/connection.js'));",
    "const { runMigrations } = fromModule(await import('./dist/db/migrations/index.js'));",
    `const provider = ${JSON.stringify(provider || "codex")};`,
    `const model = ${JSON.stringify(model || "")};`,
    `const assistantName = ${JSON.stringify(assistantName || "Terminal Agent")};`,
    "const db = initDb('data/v2.db');",
    "runMigrations(db);",
    "db.prepare('update agent_groups set agent_provider = ?').run(provider);",
    "db.prepare(\"update container_configs set provider = ?, model = ?, assistant_name = coalesce(nullif(assistant_name, ''), ?), updated_at = datetime('now')\").run(provider, model, assistantName);",
    "console.log(`[armorer] Synced NanoClaw groups to provider=${provider} model=${model || 'default'}.`);",
    "NODE"
  ].join("\n");
}

function nanoclawEnsureContainerScript(): string {
  return [
    "printf '%s\\n' '[armorer] Building/verifying NanoClaw agent container...'",
    nanoclawDockerShellExports(),
    nanoclawPinnedPnpmInstallCommand(),
    nanoclawDockerfileFrontendPreflightScript(),
    "pnpm exec tsx setup/index.ts --step container"
  ].join("\n");
}

function nanoclawEnsureCliAgentScript(displayName: string, agentName: string): string {
  return [
    "if node --input-type=module <<'NODE'",
    "const fromModule = (mod) => mod.default && typeof mod.default === 'object' ? { ...mod.default, ...mod } : mod;",
    "const { initDb } = fromModule(await import('./dist/db/connection.js'));",
    "const { runMigrations } = fromModule(await import('./dist/db/migrations/index.js'));",
    "const db = initDb('data/v2.db');",
    "runMigrations(db);",
    "const count = db.prepare('select count(*) as count from agent_groups').get()?.count || 0;",
    "process.exit(count > 0 ? 0 : 42);",
    "NODE",
    "then",
    "  printf '%s\\n' '[armorer] NanoClaw agent group already exists.'",
    "else",
    "  printf '%s\\n' '[armorer] Creating default NanoClaw CLI agent group...'",
    `  pnpm exec tsx setup/index.ts --step cli-agent --display-name ${shellQuote(displayName || "Operator")} --agent-name ${shellQuote(agentName || "Terminal Agent")}`,
    "fi"
  ].join("\n");
}

function shellQuote(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function canonicalSetupProvider(value: unknown): string {
  const provider = String(value || "").trim().toLowerCase();
  return provider === "google" ? "gemini" : provider;
}

function nanoclawWireTelegramPairingScript(): string {
  return [
    "node --input-type=module <<'NODE'",
    "import fs from 'node:fs';",
    "import { spawnSync } from 'node:child_process';",
    "function ensureInitFirstAgentProviderPatch() {",
    "  const scriptPath = 'scripts/init-first-agent.ts';",
    "  let text = fs.readFileSync(scriptPath, 'utf8');",
    "  if (text.includes('ARMORER_INIT_FIRST_AGENT_PROVIDER_PATCH')) return;",
    "  const needle = \"  initGroupFilesystem(ag, {\\n    instructions:\\n      `# ${args.agentName}\\\\n\\\\n` +\\n      `You are ${args.agentName}, a personal NanoClaw agent for ${args.displayName}. ` +\\n      'When the user first reaches out (or you receive a system welcome prompt), introduce yourself briefly and invite them to chat. Keep replies concise.',\\n  });\";",
    "  const insert = `${needle}\\n\\n  // ARMORER_INIT_FIRST_AGENT_PROVIDER_PATCH\\n  const setupProvider = process.env.NANOCLAW_PROVIDER || process.env.PROVIDER || '';\\n  const setupModel = process.env.NANOCLAW_MODEL || process.env.MODEL || process.env.CODEX_MODEL || '';\\n  const setupAssistantName = process.env.NANOCLAW_AGENT_NAME || args.agentName;\\n  if (setupProvider || setupModel || setupAssistantName) {\\n    updateContainerConfigScalars(ag.id, {\\n      provider: setupProvider || undefined,\\n      model: setupModel || undefined,\\n      assistant_name: setupAssistantName || undefined,\\n    });\\n  }`;",
    "  if (!text.includes(needle)) throw new Error('Could not patch init-first-agent provider sync point.');",
    "  fs.writeFileSync(scriptPath, text.replace(needle, insert));",
    "}",
    "const path = 'data/telegram-pairings.json';",
    "const raw = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, 'utf8')) : { pairings: [] };",
    "const consumed = [...(Array.isArray(raw.pairings) ? raw.pairings : [])].reverse().find((item) => item?.status === 'consumed' && item?.consumed?.platformId);",
    "if (!consumed) throw new Error('Telegram pairing completed without a consumed platform id.');",
    "const platformId = String(consumed.consumed.platformId);",
    "const adminUserId = String(consumed.consumed.adminUserId || '').trim();",
    "const userId = adminUserId ? `telegram:${adminUserId}` : platformId;",
    "const displayName = process.env.NANOCLAW_DISPLAY_NAME || process.env.USER || 'Operator';",
    "const agentName = process.env.NANOCLAW_AGENT_NAME || 'Terminal Agent';",
    "ensureInitFirstAgentProviderPatch();",
    "const result = spawnSync('pnpm', ['exec', 'tsx', 'scripts/init-first-agent.ts', '--channel', 'telegram', '--user-id', userId, '--platform-id', platformId, '--display-name', displayName, '--agent-name', agentName, '--role', 'owner'], { stdio: 'inherit', env: process.env });",
    "if (result.status) process.exit(result.status);",
    "console.log(`[armorer] Wired Telegram ${platformId} to NanoClaw agent ${agentName}.`);",
    "NODE"
  ].join("\n");
}

function nanoclawPersistTelegramBotUsernameScript(): string {
  return [
    '"${ARMORER_NANOCLAW_NODE_RESOLVED:-node}" --input-type=module <<\'NODE\'',
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const token = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();",
    "function parseEnv(raw) {",
    "  const out = {};",
    "  for (const line of raw.split(/\\r?\\n/)) {",
    "    const trimmed = line.trim();",
    "    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;",
    "    const [key, ...rest] = trimmed.split('=');",
    "    out[key.trim()] = rest.join('=').trim().replace(/^['\\\"]|['\\\"]$/g, '');",
    "  }",
    "  return out;",
    "}",
    "function mergeEnvFile(file, writes) {",
    "  const current = fs.existsSync(file) ? parseEnv(fs.readFileSync(file, 'utf8')) : {};",
    "  for (const [key, value] of Object.entries(writes)) {",
    "    if (String(value || '').trim()) current[key] = String(value).trim();",
    "  }",
    "  fs.mkdirSync(path.dirname(file), { recursive: true });",
    "  fs.writeFileSync(file, Object.entries(current).map(([key, value]) => `${key}=${value}`).join('\\n') + '\\n');",
    "}",
    "async function getBotUsername() {",
    "  if (!token) return '';",
    "  for (let attempt = 1; attempt <= 3; attempt += 1) {",
    "    try {",
    "      const controller = new AbortController();",
    "      const timer = setTimeout(() => controller.abort(), 8000);",
    "      const res = await fetch(`https://api.telegram.org/bot${token}/getMe`, { signal: controller.signal });",
    "      clearTimeout(timer);",
    "      const json = await res.json();",
    "      const username = String(json?.ok ? json?.result?.username || '' : '').trim().replace(/^@+/, '');",
    "      if (username) return username;",
    "    } catch {",
    "      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));",
    "    }",
    "  }",
    "  return '';",
    "}",
    "const username = await getBotUsername();",
    "if (username) {",
    "  mergeEnvFile('.env', { TELEGRAM_BOT_USERNAME: username });",
    "  mergeEnvFile(path.join('data', 'env', 'env'), { TELEGRAM_BOT_USERNAME: username });",
    "  process.env.TELEGRAM_BOT_USERNAME = username;",
    "  console.log(`BOT_USERNAME: ${username}`);",
    "  console.log('[armorer] Persisted NanoClaw Telegram bot username for pairing.');",
    "} else {",
    "  console.log('[armorer] Telegram bot username lookup unavailable; NanoClaw will still accept exact 4-digit private-DM pairing codes.');",
    "}",
    "NODE"
  ].join("\n");
}

function nanoclawFlushTelegramBacklogScript(): string {
  return [
    '"${ARMORER_NANOCLAW_NODE_RESOLVED:-node}" --input-type=module <<\'NODE\'',
    "const token = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();",
    "if (!token) {",
    "  console.log('[armorer] Telegram backlog flush skipped; no bot token is available.');",
    "  process.exit(0);",
    "}",
    "async function telegram(method, params = {}) {",
    "  const url = new URL(`https://api.telegram.org/bot${token}/${method}`);",
    "  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));",
    "  const controller = new AbortController();",
    "  const timer = setTimeout(() => controller.abort(), 10000);",
    "  try {",
    "    const res = await fetch(url, { signal: controller.signal });",
    "    return await res.json();",
    "  } finally {",
    "    clearTimeout(timer);",
    "  }",
    "}",
    "try {",
    "  const snapshot = await telegram('getUpdates', { timeout: 0, limit: 100 });",
    "  const updates = Array.isArray(snapshot?.result) ? snapshot.result : [];",
    "  const maxUpdateId = updates.reduce((max, item) => Math.max(max, Number(item?.update_id || -1)), -1);",
    "  if (maxUpdateId >= 0) {",
    "    await telegram('getUpdates', { timeout: 0, offset: maxUpdateId + 1, limit: 1 });",
    "    console.log(`[armorer] Flushed ${updates.length} stale Telegram update(s) before creating a fresh NanoClaw pairing code.`);",
    "  } else {",
    "    console.log('[armorer] No stale Telegram updates to flush before creating a fresh NanoClaw pairing code.');",
    "  }",
    "} catch (err) {",
    "  console.log(`[armorer] Telegram backlog flush was unavailable (${err instanceof Error ? err.name : typeof err}); continuing with pairing.`);",
    "}",
    "NODE"
  ].join("\n");
}

function nanoclawPatchTelegramPairingRuntimeScript(): string {
  const usernameBlock = [
    "/** ARMORER_TELEGRAM_PAIRING_RUNTIME_PATCH: resilient bot username lookup. */",
    "let cachedTelegramBotUsername: string | null = null;",
    "",
    "function normalizeBotUsername(value: string | null | undefined): string | null {",
    "  const normalized = String(value || '').trim().replace(/^@+/, '');",
    "  return normalized || null;",
    "}",
    "",
    "async function resolveTelegramBotUsername(token: string, fallbackUsername?: string | null): Promise<string | null> {",
    "  const fallback = normalizeBotUsername(fallbackUsername);",
    "  if (fallback) {",
    "    cachedTelegramBotUsername = fallback;",
    "    return fallback;",
    "  }",
    "  if (cachedTelegramBotUsername) return cachedTelegramBotUsername;",
    "  for (let attempt = 1; attempt <= 3; attempt += 1) {",
    "    try {",
    "      const controller = new AbortController();",
    "      const timer = setTimeout(() => controller.abort(), 8000);",
    "      const res = await fetch(`https://api.telegram.org/bot${token}/getMe`, { signal: controller.signal });",
    "      clearTimeout(timer);",
    "      const json = (await res.json()) as { ok: boolean; result?: { username?: string } };",
    "      const username = normalizeBotUsername(json.ok ? json.result?.username : null);",
    "      if (username) {",
    "        cachedTelegramBotUsername = username;",
    "        return username;",
    "      }",
    "    } catch (err) {",
    "      log.warn('Telegram pairing getMe failed', { attempt, errorName: err instanceof Error ? err.name : typeof err });",
    "      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));",
    "    }",
    "  }",
    "  return null;",
    "}"
  ].join("\n");
  const pairingBlock = [
    "/** ARMORER_TELEGRAM_PAIRING_RUNTIME_PATCH: complete pairing authorization before routing. */",
    "type ConsumedPairingRecord = NonNullable<Awaited<ReturnType<typeof tryConsume>>>;",
    "",
    "function escapeRegExp(value: string): string {",
    "  return value.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&');",
    "}",
    "",
    "function hasExactPairingCandidate(text: string, botUsername: string | null): boolean {",
    "  let candidate = text.trim();",
    "  if (botUsername) {",
    "    const re = new RegExp(`^@${escapeRegExp(botUsername)}\\\\b`, 'i');",
    "    const match = candidate.match(re);",
    "    if (match) candidate = candidate.slice(match[0].length).trim();",
    "  }",
    "  return /^\\d{4}$/.test(candidate);",
    "}",
    "",
    "function telegramUserId(raw: string | null | undefined): string {",
    "  const value = String(raw || '').trim();",
    "  if (!value) return '';",
    "  return value.startsWith('telegram:') ? value : `telegram:${value}`;",
    "}",
    "",
    "function pairedTelegramUserId(consumed: ConsumedPairingRecord, platformId: string): string {",
    "  const details = consumed.consumed!;",
    "  return telegramUserId(details.adminUserId) || (details.isGroup ? '' : platformId);",
    "}",
    "",
    "function wireConsumedTelegramPairing(consumed: ConsumedPairingRecord, platformId: string): { pairedUserId: string; messagingGroupId: string; agentGroupId: string | null; promotedToOwner: boolean; wiredAgentGroup: boolean } {",
    "  const details = consumed.consumed!;",
    "  const now = new Date().toISOString();",
    "  const existing = getMessagingGroupByPlatform('telegram', platformId);",
    "  const messagingGroupId = existing?.id || `mg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;",
    "  if (existing) {",
    "    updateMessagingGroup(existing.id, {",
    "      name: details.name ?? existing.name,",
    "      is_group: details.isGroup ? 1 : 0,",
    "    });",
    "  } else {",
    "    createMessagingGroup({",
    "      id: messagingGroupId,",
    "      channel_type: 'telegram',",
    "      platform_id: platformId,",
    "      name: details.name,",
    "      is_group: details.isGroup ? 1 : 0,",
    "      unknown_sender_policy: 'strict',",
    "      created_at: now,",
    "    });",
    "  }",
    "",
    "  const pairedUserId = pairedTelegramUserId(consumed, platformId);",
    "  let promotedToOwner = false;",
    "  if (pairedUserId) {",
    "    upsertUser({",
    "      id: pairedUserId,",
    "      kind: 'telegram',",
    "      display_name: details.name || 'Telegram user',",
    "      created_at: now,",
    "    });",
    "    if (!hasAnyOwner()) {",
    "      grantRole({",
    "        user_id: pairedUserId,",
    "        role: 'owner',",
    "        agent_group_id: null,",
    "        granted_by: null,",
    "        granted_at: now,",
    "      });",
    "      promotedToOwner = true;",
    "    }",
    "  }",
    "",
    "  const agentGroup = getAllAgentGroups()[0] || null;",
    "  let wiredAgentGroup = false;",
    "  if (agentGroup && pairedUserId) {",
    "    addMember({ user_id: pairedUserId, agent_group_id: agentGroup.id, added_by: null, added_at: now });",
    "    if (!getMessagingGroupAgentByPair(messagingGroupId, agentGroup.id)) {",
    "      createMessagingGroupAgent({",
    "        id: `mga-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,",
    "        messaging_group_id: messagingGroupId,",
    "        agent_group_id: agentGroup.id,",
    "        engage_mode: details.isGroup ? 'mention-sticky' : 'pattern',",
    "        engage_pattern: details.isGroup ? null : '.',",
    "        sender_scope: 'known',",
    "        ignored_message_policy: 'accumulate',",
    "        session_mode: 'shared',",
    "        priority: 0,",
    "        created_at: now,",
    "      });",
    "    }",
    "    wiredAgentGroup = true;",
    "  }",
    "",
    "  return { pairedUserId, messagingGroupId, agentGroupId: agentGroup?.id || null, promotedToOwner, wiredAgentGroup };",
    "}",
    "",
    "function createPairingInterceptor(",
    "  botUsernamePromise: Promise<string | null>,",
    "  hostOnInbound: ChannelSetup['onInbound'],",
    "  token: string,",
    "): ChannelSetup['onInbound'] {",
    "  let missingBotUsernameLogged = false;",
    "  return async (platformId, threadId, message) => {",
    "    try {",
    "      const botUsername = await botUsernamePromise;",
    "      const isGroup = isGroupPlatformId(platformId);",
    "      if (!botUsername && !missingBotUsernameLogged) {",
    "        missingBotUsernameLogged = true;",
    "        log.warn('Telegram pairing bot username unavailable; exact private-DM codes remain accepted', { isGroup });",
    "      }",
    "      const { text, authorUserId } = readInboundFields(message);",
    "      if (!text) {",
    "        log.info('Telegram pairing skipped - no text', { platformId, isGroup });",
    "        hostOnInbound(platformId, threadId, message);",
    "        return;",
    "      }",
    "      const hasCandidate = hasExactPairingCandidate(text, botUsername);",
    "      if (hasCandidate) {",
    "        log.info('Telegram pairing candidate observed', { platformId, isGroup, botUsernameAvailable: Boolean(botUsername) });",
    "      }",
    "      const consumed = await tryConsume({",
    "        text,",
    "        botUsername: botUsername || '',",
    "        platformId,",
    "        isGroup,",
    "        adminUserId: authorUserId,",
    "      });",
    "      if (!consumed) {",
    "        if (hasCandidate) log.info('Telegram pairing candidate missed', { platformId, isGroup, reason: 'no_pending_or_mismatch' });",
    "        hostOnInbound(platformId, threadId, message);",
    "        return;",
    "      }",
    "      const wiring = wireConsumedTelegramPairing(consumed, platformId);",
    "      log.info('Telegram pairing consumed and wired', {",
    "        platformId,",
    "        pairedUser: wiring.pairedUserId,",
    "        messagingGroupId: wiring.messagingGroupId,",
    "        agentGroupId: wiring.agentGroupId,",
    "        promotedToOwner: wiring.promotedToOwner,",
    "        wiredAgentGroup: wiring.wiredAgentGroup,",
    "        intent: consumed.intent,",
    "      });",
    "      await sendPairingConfirmation(token, platformId);",
    "    } catch (err) {",
    "      log.error('Telegram pairing interceptor error', { errorName: err instanceof Error ? err.name : typeof err });",
    "      hostOnInbound(platformId, threadId, message);",
    "    }",
    "  };",
    "}"
  ].join("\n");
  return [
    '"${ARMORER_NANOCLAW_NODE_RESOLVED:-node}" --input-type=module <<\'NODE\'',
    "import fs from 'node:fs';",
    "const sourcePath = 'src/channels/telegram.ts';",
    "if (!fs.existsSync(sourcePath)) {",
    "  console.log('[armorer] NanoClaw Telegram source not found; runtime pairing patch skipped.');",
    "  process.exit(0);",
    "}",
    "let text = fs.readFileSync(sourcePath, 'utf8');",
    "const marker = 'ARMORER_TELEGRAM_PAIRING_RUNTIME_PATCH';",
    "if (text.includes(marker)) {",
    "  console.log('[armorer] NanoClaw Telegram runtime pairing patch already present.');",
    "  process.exit(0);",
    "}",
    "function replaceRequired(needle, replacement, label) {",
    "  if (!text.includes(needle)) throw new Error(`Could not patch NanoClaw Telegram runtime (${label}).`);",
    "  text = text.replace(needle, replacement);",
    "}",
    "replaceRequired(",
    "  \"import { createMessagingGroup, getMessagingGroupByPlatform, updateMessagingGroup } from '../db/messaging-groups.js';\",",
    "  \"import { getAllAgentGroups } from '../db/agent-groups.js';\\nimport { createMessagingGroup, createMessagingGroupAgent, getMessagingGroupAgentByPair, getMessagingGroupByPlatform, updateMessagingGroup } from '../db/messaging-groups.js';\",",
    "  'messaging group imports'",
    ");",
    "replaceRequired(",
    "  \"import { grantRole, hasAnyOwner } from '../modules/permissions/db/user-roles.js';\",",
    "  \"import { addMember } from '../modules/permissions/db/agent-group-members.js';\\nimport { grantRole, hasAnyOwner } from '../modules/permissions/db/user-roles.js';\",",
    "  'authorization imports'",
    ");",
    `const usernameBlock = ${JSON.stringify(usernameBlock)};`,
    "text = text.replace(/\\/\\*\\* Look up the bot username via Telegram getMe\\. Cached after first call\\. \\*\\/\\nasync function fetchBotUsername\\([\\s\\S]*?\\n}\\n\\nfunction isGroupPlatformId/, `${usernameBlock}\\nfunction isGroupPlatformId`);",
    "if (!text.includes('resolveTelegramBotUsername')) throw new Error('Could not patch Telegram bot username lookup.');",
    `const pairingBlock = ${JSON.stringify(pairingBlock)};`,
    "const pairingStart = text.indexOf('function createPairingInterceptor(');",
    "const pairingEnd = text.indexOf(\"\\nregisterChannelAdapter('telegram'\", pairingStart);",
    "if (pairingStart < 0 || pairingEnd < 0) throw new Error('Could not patch Telegram pairing interceptor.');",
    "text = text.slice(0, pairingStart) + pairingBlock + text.slice(pairingEnd);",
    "replaceRequired(\"const env = readEnvFile(['TELEGRAM_BOT_TOKEN']);\", \"const env = readEnvFile(['TELEGRAM_BOT_TOKEN', 'TELEGRAM_BOT_USERNAME']);\", 'Telegram env keys');",
    "replaceRequired(",
    "  \"const telegramAdapter = createTelegramAdapter({\\n      botToken: token,\\n      mode: 'polling',\\n    });\",",
    "  \"const telegramAdapter = createTelegramAdapter({\\n      botToken: token,\\n      mode: 'polling',\\n      userName: env.TELEGRAM_BOT_USERNAME || undefined,\\n    });\",",
    "  'Telegram adapter username'",
    ");",
    "replaceRequired(\"const botUsernamePromise = fetchBotUsername(token);\", \"const botUsernamePromise = resolveTelegramBotUsername(token, env.TELEGRAM_BOT_USERNAME);\", 'bot username promise');",
    "if (text.includes(\"log.warn('Telegram pairing confirmation failed', { err });\")) {",
    "  text = text.replace(\"log.warn('Telegram pairing confirmation failed', { err });\", \"log.warn('Telegram pairing confirmation failed', { errorName: err instanceof Error ? err.name : typeof err });\");",
    "}",
    "replaceRequired(",
    "  \"async setup(hostConfig: ChannelSetup) {\\n        const intercepted: ChannelSetup = {\",",
    "  \"async setup(hostConfig: ChannelSetup) {\\n        log.info('Telegram pairing adapter ready', { botUsernameAvailable: Boolean(env.TELEGRAM_BOT_USERNAME) });\\n        const intercepted: ChannelSetup = {\",",
    "  'adapter ready log'",
    ");",
    "fs.writeFileSync(sourcePath, text);",
    "console.log('[armorer] Patched NanoClaw Telegram runtime pairing interceptor.');",
    "NODE"
  ].join("\n");
}

function nanoclawCreateTelegramPairingCodeScript(intent: string): string {
  return [
    "node --input-type=module <<'NODE'",
    "import path from 'node:path';",
    "import fs from 'node:fs';",
    "const fromModule = (mod) => mod.default && typeof mod.default === 'object' ? { ...mod.default, ...mod } : mod;",
    "const { createPairing } = fromModule(await import('./dist/channels/telegram-pairing.js'));",
    "const { DATA_DIR } = fromModule(await import('./dist/config.js'));",
    "const { initDb } = fromModule(await import('./dist/db/connection.js'));",
    "const { runMigrations } = fromModule(await import('./dist/db/migrations/index.js'));",
    `const intent = ${JSON.stringify(intent)};`,
    "const db = initDb(path.join(DATA_DIR, 'v2.db'));",
    "runMigrations(db);",
    "const storePath = path.join(DATA_DIR, 'telegram-pairings.json');",
    "const store = fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, 'utf8')) : { pairings: [] };",
    "const existing = Array.isArray(store.pairings) ? store.pairings.find((item) => item?.status === 'consumed' && item?.consumed?.platformId) : null;",
    "const pending = Array.isArray(store.pairings) ? [...store.pairings].reverse().find((item) => item?.status === 'pending' && item?.code) : null;",
    "if (existing) {",
    "  console.log('=== NANOCLAW SETUP: PAIR_TELEGRAM ===');",
    "  console.log('STATUS: already-paired');",
    "  console.log(`PLATFORM_ID: ${existing.consumed.platformId}`);",
    "  console.log('=== END ===');",
    "  process.exit(0);",
    "}",
    "if (pending) {",
    "  console.log('=== NANOCLAW SETUP: PAIR_TELEGRAM_CODE ===');",
    "  console.log(`CODE: ${pending.code}`);",
    "  console.log('REASON: existing-pending');",
    "  console.log('ASYNC: true');",
    "  console.log('INSTRUCTION: In a private chat with the bot, send only this 4-digit code. In groups with privacy enabled, send @botname <code> instead.');",
    "  console.log('=== END ===');",
    "  process.exit(0);",
    "}",
    "const record = await createPairing(intent);",
    "console.log('=== NANOCLAW SETUP: PAIR_TELEGRAM_CODE ===');",
    "console.log(`CODE: ${record.code}`);",
    "console.log('REASON: initial');",
    "console.log('ASYNC: true');",
    "console.log('INSTRUCTION: In a private chat with the bot, send only this 4-digit code. In groups with privacy enabled, send @botname <code> instead.');",
    "console.log('=== END ===');",
    "NODE"
  ].join("\n");
}

function nanoclawWaitAndWireTelegramPairingScript(): string {
  return [
    '"${ARMORER_NANOCLAW_NODE_RESOLVED:-node}" --input-type=module <<\'NODE\'',
    "import path from 'node:path';",
    "import fs from 'node:fs';",
    "const fromModule = (mod) => mod.default && typeof mod.default === 'object' ? { ...mod.default, ...mod } : mod;",
    "const { DATA_DIR } = fromModule(await import('./dist/config.js'));",
    "const { initDb } = fromModule(await import('./dist/db/connection.js'));",
    "const { runMigrations } = fromModule(await import('./dist/db/migrations/index.js'));",
    "const agentGroupsModule = fromModule(await import('./dist/db/agent-groups.js'));",
    "const { getAllAgentGroups } = agentGroupsModule;",
    "const createAgentGroup = typeof agentGroupsModule.createAgentGroup === 'function' ? agentGroupsModule.createAgentGroup : null;",
    "const getAgentGroupByFolder = typeof agentGroupsModule.getAgentGroupByFolder === 'function' ? agentGroupsModule.getAgentGroupByFolder : null;",
    "const { createMessagingGroup, createMessagingGroupAgent, getMessagingGroupAgentByPair, getMessagingGroupByPlatform, updateMessagingGroup } = fromModule(await import('./dist/db/messaging-groups.js'));",
    "const { addMember } = fromModule(await import('./dist/modules/permissions/db/agent-group-members.js'));",
    "const { getUserRoles, grantRole, hasAnyOwner } = fromModule(await import('./dist/modules/permissions/db/user-roles.js'));",
    "const { upsertUser } = fromModule(await import('./dist/modules/permissions/db/users.js'));",
    "const storePath = path.join(DATA_DIR, 'telegram-pairings.json');",
    "const waitMs = Math.max(60000, Number(process.env.ARMORER_NANOCLAW_TELEGRAM_PAIRING_WAIT_MS || 600000));",
    "const deadline = Date.now() + waitMs;",
    "let consumed = null;",
    "while (Date.now() < deadline) {",
    "  const store = fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, 'utf8')) : { pairings: [] };",
    "  consumed = [...(Array.isArray(store.pairings) ? store.pairings : [])].reverse().find((item) => item?.status === 'consumed' && item?.consumed?.platformId) || null;",
    "  if (!consumed) {",
    "    const logPath = path.join(process.cwd(), '.armorer-run.log');",
    "    const logTail = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').slice(-120000) : '';",
    "    if (/Conflict:\\s*terminated by other getUpdates request|only one bot instance is running/i.test(logTail)) {",
    "      console.error('[armorer] Telegram bot token is already being polled by another running bot instance. Stop the other NanoClaw/Telegram runtime that uses this bot token, or use a different Telegram bot token, then retry pairing.');",
    "      process.exit(8);",
    "    }",
    "  }",
    "  if (consumed) break;",
    "  await new Promise((resolve) => setTimeout(resolve, 1000));",
    "}",
    "if (!consumed) {",
    "  console.log(`[armorer] Pairing code is still pending after ${Math.round(waitMs / 1000)}s; send the exact NanoClaw code shown above to the bot, then refresh setup status.`);",
    "  process.exit(0);",
    "}",
    "const db = initDb(path.join(DATA_DIR, 'v2.db'));",
    "runMigrations(db);",
    "const platformId = String(consumed.consumed.platformId);",
    "let group = getMessagingGroupByPlatform('telegram', platformId);",
    "if (group) {",
    "  updateMessagingGroup(group.id, {",
    "    name: consumed.consumed.name ?? group.name,",
    "    is_group: consumed.consumed.isGroup ? 1 : 0,",
    "  });",
    "} else {",
    "  const groupId = `mg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;",
    "  createMessagingGroup({",
    "    id: groupId,",
    "    channel_type: 'telegram',",
    "    platform_id: platformId,",
    "    name: consumed.consumed.name ?? null,",
    "    is_group: consumed.consumed.isGroup ? 1 : 0,",
    "    unknown_sender_policy: 'strict',",
    "    created_at: new Date().toISOString(),",
    "  });",
    "  group = getMessagingGroupByPlatform('telegram', platformId);",
    "}",
    "function normalizeName(value) {",
    "  return String(value || 'operator').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'operator';",
    "}",
    "function generateGroupId() {",
    "  return `ag-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;",
    "}",
    "function readLocalEnvKey(key) {",
    "  try {",
    "    const raw = fs.existsSync('.env') ? fs.readFileSync('.env', 'utf8') : '';",
    "    const line = raw.split(/\\r?\\n/).find((entry) => entry.startsWith(`${key}=`));",
    "    return line ? line.slice(key.length + 1).trim().replace(/^['\\\"]|['\\\"]$/g, '') : '';",
    "  } catch {",
    "    return '';",
    "  }",
    "}",
    "async function ensureDefaultAgentGroup() {",
    "  let agentGroup = getAllAgentGroups()[0];",
    "  if (agentGroup) return agentGroup;",
    "  const displayName = String(process.env.NANOCLAW_DISPLAY_NAME || readLocalEnvKey('NANOCLAW_DISPLAY_NAME') || process.env.USER || 'Operator').trim() || 'Operator';",
    "  const agentName = String(process.env.NANOCLAW_AGENT_NAME || readLocalEnvKey('NANOCLAW_AGENT_NAME') || 'Terminal Agent').trim() || 'Terminal Agent';",
    "  const folder = `cli-with-${normalizeName(displayName)}`;",
    "  agentGroup = getAgentGroupByFolder ? getAgentGroupByFolder(folder) : null;",
    "  if (!agentGroup && createAgentGroup && getAgentGroupByFolder) {",
    "    createAgentGroup({ id: generateGroupId(), name: agentName, folder, agent_provider: null, created_at: new Date().toISOString() });",
    "    agentGroup = getAgentGroupByFolder(folder);",
    "    if (agentGroup) {",
    "      const groupInitModule = fromModule(await import('./dist/group-init.js'));",
    "      const initGroupFilesystem = typeof groupInitModule.initGroupFilesystem === 'function' ? groupInitModule.initGroupFilesystem : null;",
    "      if (!initGroupFilesystem) throw new Error('NanoClaw group filesystem initializer is unavailable.');",
    "      initGroupFilesystem(agentGroup, { instructions: `# ${agentName}\\n\\nYou are ${agentName}, a personal NanoClaw agent for ${displayName}. When the user reaches out, introduce yourself briefly and invite them to chat. Keep replies concise.` });",
    "      console.log(`[armorer] Created missing NanoClaw default agent group ${agentGroup.id} (${folder}).`);",
    "    }",
    "  }",
    "  if (agentGroup) {",
    "    const provider = String(process.env.NANOCLAW_PROVIDER || process.env.PROVIDER || readLocalEnvKey('NANOCLAW_PROVIDER') || readLocalEnvKey('PROVIDER') || 'codex').trim() || 'codex';",
    "    const model = String(process.env.NANOCLAW_MODEL || process.env.MODEL || process.env.CODEX_MODEL || readLocalEnvKey('NANOCLAW_MODEL') || readLocalEnvKey('MODEL') || readLocalEnvKey('CODEX_MODEL') || '').trim();",
    "    const assistantName = String(process.env.NANOCLAW_AGENT_NAME || readLocalEnvKey('NANOCLAW_AGENT_NAME') || agentName).trim() || agentName;",
    "    db.prepare('update agent_groups set agent_provider = ? where id = ?').run(provider, agentGroup.id);",
    "    db.prepare(\"update container_configs set provider = ?, model = ?, assistant_name = coalesce(nullif(assistant_name, ''), ?), updated_at = datetime('now') where agent_group_id = ?\").run(provider, model, assistantName, agentGroup.id);",
    "  }",
    "  return agentGroup || getAllAgentGroups()[0];",
    "}",
    "const agentGroup = await ensureDefaultAgentGroup();",
    "if (!group || !agentGroup) {",
    "  console.log('[armorer] Telegram paired, but NanoClaw agent group wiring is not ready yet.');",
    "  process.exit(0);",
    "}",
    "function telegramUserId(raw) {",
    "  const value = String(raw || '').trim();",
    "  if (!value) return '';",
    "  return value.startsWith('telegram:') ? value : `telegram:${value}`;",
    "}",
    "const paired = consumed.consumed || {};",
    "const userId = telegramUserId(paired.adminUserId) || (paired.isGroup ? '' : String(paired.platformId || '').trim());",
    "if (!userId) {",
    "  console.log('[armorer] Telegram paired, but NanoClaw could not resolve the paired user identity yet.');",
    "  process.exit(0);",
    "}",
    "const displayName = String(paired.name || process.env.NANOCLAW_DISPLAY_NAME || process.env.USER || 'Telegram user');",
    "upsertUser({ id: userId, kind: 'telegram', display_name: displayName, created_at: new Date().toISOString() });",
    "const existingRoles = getUserRoles(userId);",
    "if (!hasAnyOwner() && !existingRoles.some((role) => role.role === 'owner' && role.agent_group_id === null)) {",
    "  grantRole({ user_id: userId, role: 'owner', agent_group_id: null, granted_by: null, granted_at: new Date().toISOString() });",
    "}",
    "addMember({ user_id: userId, agent_group_id: agentGroup.id, added_by: null, added_at: new Date().toISOString() });",
    "if (!getMessagingGroupAgentByPair(group.id, agentGroup.id)) {",
    "  createMessagingGroupAgent({",
    "    id: `mga-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,",
    "    messaging_group_id: group.id,",
    "    agent_group_id: agentGroup.id,",
    "    engage_mode: consumed.consumed.isGroup ? 'mention-sticky' : 'pattern',",
    "    engage_pattern: consumed.consumed.isGroup ? null : '.',",
    "    sender_scope: 'known',",
    "    ignored_message_policy: 'accumulate',",
    "    session_mode: 'shared',",
    "    priority: 0,",
    "    created_at: new Date().toISOString(),",
    "  });",
    "}",
    "console.log(`[armorer] Wired Telegram ${group.platform_id} to NanoClaw agent group ${agentGroup.id} for ${userId}.`);",
    "NODE"
  ].join("\n");
}

function sh(value: string): string {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}
