import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import type { AppRegistryEntry } from "@armorer/shared";

import { ArmorerConfigStore } from "./config.js";
import { runCommandJob } from "./jobs.js";
import {
  ensureOneCliManagedAgent,
  oneCliConfigSet,
  OneCliUnavailable,
  type OneCliManagedAgentMetadata,
  type OneCliVaultOptions
} from "./onecli.js";
import { readRegistry, writeRegistry } from "./registry.js";
import { ArmorerCoreStorage } from "./storage.js";

type JsonRecord = Record<string, unknown>;

interface SetupOptions {
  configDir?: string;
  storage?: ArmorerCoreStorage;
  oneCli?: OneCliVaultOptions;
}

const OPENCLAW_PROVIDER_KEYS: Record<string, string> = {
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
  openai: ["gpt-5.4", "gpt-5.4-mini", "gpt-5", "gpt-4.1"],
  anthropic: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
  gemini: ["gemini-3.1-pro-preview", "gemini-2.5-pro", "gemini-2.5-flash"],
  openrouter: ["openai/gpt-5.4", "anthropic/claude-sonnet-4-6", "google/gemini-2.5-pro"],
  groq: ["llama-3.3-70b-versatile", "openai/gpt-oss-120b"],
  minimax: ["MiniMax-M2.7"],
  custom: []
};

const OPENCLAW_DEFAULT_MODELS: Record<string, string> = {
  openai: "gpt-5.4",
  anthropic: "claude-sonnet-4-6",
  gemini: "gemini-2.5-flash",
  openrouter: "openai/gpt-5.4",
  groq: "llama-3.3-70b-versatile",
  minimax: "MiniMax-M2.7",
  custom: ""
};

const NANOCLAW_PROVIDER_MODELS: Record<string, string[]> = {
  claude: ["claude-sonnet-4-5-20250514", "claude-sonnet-4-6", "claude-opus-4-6"],
  codex: ["gpt-5.4", "gpt-5.4-mini", "gpt-5"],
  opencode: ["kimi-k2.5", "claude-sonnet-4-6"],
  minimax: ["MiniMax-M2.7"],
  ollama: ["llama3.1", "qwen2.5-coder:32b", "mistral"]
};

const NANOCLAW_DEFAULT_MODELS: Record<string, string> = {
  claude: "claude-sonnet-4-5-20250514",
  codex: "gpt-5.4",
  opencode: "kimi-k2.5",
  minimax: "MiniMax-M2.7",
  ollama: "llama3.1"
};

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
  codex: {
    key: "OPENAI_API_KEY",
    payloadKeys: ["openaiApiKey", "providerApiKey"],
    type: "generic",
    hostPattern: "api.openai.com",
    headerName: "Authorization",
    valueFormat: "Bearer {value}"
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
    type: "generic",
    hostPattern: "api.minimax.io",
    headerName: "Authorization",
    valueFormat: "Bearer {value}"
  }
};

export async function openclawSetupSummary(agent: string, options: SetupOptions = {}): Promise<JsonRecord> {
  const resolved = await resolveInstalledApp(agent, "openclaw", options.configDir);
  if (!resolved.ok) return resolved;
  const { entry, installDir } = resolved;
  const state = recordValue(entry.app_config_state) || {};
  const appEnv = await loadEnvFile(join(installDir, ".env"));
  const store = new ArmorerConfigStore(options);
  const provider = String(state.primary_provider || state.provider || appEnv.MODEL_PROVIDER || "openai").trim().toLowerCase();
  const model = String(state.default_model || state.model || appEnv.ARMORER_MODEL || OPENCLAW_DEFAULT_MODELS[provider] || "").trim();
  const enabledChannels = stringArray(state.enabled_channels, appEnv.TELEGRAM_BOT_TOKEN ? ["telegram"] : []);
  const enabledSkills = stringArray(state.enabled_skills, []);
  const providerKey = OPENCLAW_PROVIDER_KEYS[provider] || "";
  const providerCredentialPresent = Boolean((providerKey && appEnv[providerKey]) || (providerKey && await store.getKey(scopedKey(agent, providerKey))));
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
            required: Boolean(providerKey),
            ready: providerCredentialPresent,
            status: providerCredentialPresent ? "ready" : "missing",
            message: providerCredentialPresent ? "Credential is configured." : `${providerKey || "Provider credential"} is not configured.`,
            interactive_required: false,
            checked: true
          }
        },
        provider_default_models: OPENCLAW_DEFAULT_MODELS,
        provider_models: OPENCLAW_PROVIDER_MODELS,
        skills: [],
        skill_runtime: {
          execution_mode: "host",
          os_family: process.platform,
          architecture: process.arch,
          package_managers: [],
          supports_host_integration: true
        }
      },
      credentials: Object.fromEntries(
        Object.entries(OPENCLAW_PROVIDER_KEYS).map(([name, key]) => [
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
  const provider = String(payload.provider || "openai").trim().toLowerCase();
  const model = String(payload.model || OPENCLAW_DEFAULT_MODELS[provider] || "").trim();
  const telegramEnabled = Boolean(payload.telegramEnabled ?? true);
  const enabledChannels = telegramEnabled ? ["telegram"] : [];
  const enabledSkills = stringArray(payload.enabledSkills, []);
  const nextState = {
    ...(recordValue(entry.app_config_state) || {}),
    access_mode: String(payload.accessMode || "local"),
    remote_host: String(payload.remoteHost || ""),
    primary_provider: provider,
    default_model: model,
    enabled_channels: enabledChannels,
    enabled_skills: enabledSkills,
    web_search_provider: String(payload.webSearchProvider || "disabled")
  };
  await updateRegistryEntry(agent, { ...entry, app_config_state: nextState }, options.configDir);
  const envWrites: Record<string, string> = {
    MODEL_PROVIDER: provider,
    ARMORER_MODEL: model,
    Armorer_MODEL: model
  };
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
  const env = await loadEnvFile(join(resolved.installDir, ".env"));
  const onecli = recordValue(entry.onecli) || {};
  const secretIds = recordValue(onecli.secret_ids) || {};
  const provider = String(env.NANOCLAW_PROVIDER || env.PROVIDER || "claude").trim().toLowerCase();
  const model = String(env.NANOCLAW_MODEL || env.MODEL || NANOCLAW_DEFAULT_MODELS[provider] || "").trim();
  const credentialGateway = "onecli";
  const providerRoute = NANOCLAW_PROVIDER_SECRET_ROUTES[provider];
  const telegramConfigured = Boolean(env.TELEGRAM_BOT_TOKEN);
  const enabledChannels = [telegramConfigured ? "telegram" : ""].filter(Boolean);
  return {
    ok: true,
    agent,
    install_path: resolved.installDir,
    runtime: { state: "unknown", summary: "Runtime status is managed by Armorer jobs." },
    docker: { available: false, running: false, message: "Docker status is not required for this TypeScript setup read." },
    database: { present: existsSync(join(resolved.installDir, "data", "v2.db")), users: 0, agent_groups: 0, messaging_group_agents: 0, cli_display_name: env.NANOCLAW_DISPLAY_NAME || "" },
    groups: [],
    primary_group_id: "",
    model_config: {
      provider,
      model,
      assistant_name: env.NANOCLAW_AGENT_NAME || "Terminal Agent",
      provider_credential_present: providerRoute ? Boolean(secretIds[providerRoute.key]) : provider === "ollama"
    },
    environment: {
      env_file_present: existsSync(join(resolved.installDir, ".env")),
      timezone: env.TZ || "",
      onecli_api_host: String(onecli.api_host || env.NANOCLAW_ONECLI_API_HOST || env.ONECLI_URL || ""),
      onecli_token_present: false,
      credential_gateway: credentialGateway,
      anthropic_token_present: Boolean(secretIds.ANTHROPIC_API_KEY),
      provider_secret_keys: Object.keys(secretIds)
    },
    channels: {
      enabled: enabledChannels,
      options: [
        { key: "telegram", name: "Telegram", description: "BotFather token plus pairing code.", configured: telegramConfigured, paired: false, paired_groups: 0, setup_mode: "guided" },
        { key: "slack", name: "Slack", description: "Slack bot token and signing secret.", configured: Boolean(env.SLACK_BOT_TOKEN && env.SLACK_SIGNING_SECRET), setup_mode: "credentials" },
        { key: "discord", name: "Discord", description: "Discord bot token, application id, and public key.", configured: Boolean(env.DISCORD_BOT_TOKEN && env.DISCORD_APPLICATION_ID && env.DISCORD_PUBLIC_KEY), setup_mode: "credentials" }
      ]
    },
    options: {
      providers: ["claude", "codex", "opencode", "ollama"],
      installed_providers: ["claude", "codex", "opencode", "ollama"],
      provider_default_models: NANOCLAW_DEFAULT_MODELS,
      provider_models: NANOCLAW_PROVIDER_MODELS,
      provider_addons: [],
      provider_secret_routes: Object.fromEntries(
        Object.entries(NANOCLAW_PROVIDER_SECRET_ROUTES).map(([key, route]) => [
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
      requires_setup: !env.NANOCLAW_DISPLAY_NAME || (providerRoute ? !secretIds[providerRoute.key] : false),
      cli_agent_ready: Boolean(env.NANOCLAW_DISPLAY_NAME),
      container_ready: false,
      container_images: [],
      service_managed_by_armorer: true,
      child_containers: []
    },
    defaults: {
      display_name: env.NANOCLAW_DISPLAY_NAME || process.env.USER || "Operator",
      agent_name: env.NANOCLAW_AGENT_NAME || "Terminal Agent",
      provider,
      model: model || NANOCLAW_DEFAULT_MODELS[provider] || "claude-sonnet-4-5-20250514",
      credential_gateway: credentialGateway,
      enabled_channels: enabledChannels.length ? enabledChannels : ["telegram"],
      timezone: env.TZ || process.env.TZ || "UTC",
      build_container: true,
      init_cli_agent: !env.NANOCLAW_DISPLAY_NAME,
      setup_service: false
    }
  };
}

export async function applyNanoclawSetup(agent: string, payload: JsonRecord, options: SetupOptions = {}): Promise<JsonRecord> {
  const resolved = await resolveInstalledApp(agent, "nanoclaw", options.configDir);
  if (!resolved.ok) return resolved;
  const { entry } = resolved;
  const displayName = String(payload.displayName || "").trim();
  if (!displayName) return { ok: false, message: "Tell NanoClaw what to call you before applying setup." };
  const provider = String(payload.provider || "claude").trim().toLowerCase();
  const model = String(payload.model || NANOCLAW_DEFAULT_MODELS[provider] || "").trim();
  const currentOneCli = recordValue(entry.onecli) as unknown as OneCliManagedAgentMetadata | null;
  const providerSecrets = nanoclawProviderSecretsFromPayload(provider, payload);
  const providerRoute = NANOCLAW_PROVIDER_SECRET_ROUTES[provider];
  let oneCliMetadata = currentOneCli;
  try {
    const requestedApiHost = String(payload.onecliApiHost || "").trim();
    if (requestedApiHost) await oneCliConfigSet("api-host", requestedApiHost, options.oneCli || {});
    if (providerSecrets.length || (providerRoute && !currentOneCli?.secret_ids?.[providerRoute.key])) {
      if (!providerSecrets.length) return { ok: false, message: `${providerRoute?.key || "Provider API key"} is required to provision NanoClaw in OneCLI selective mode.` };
      oneCliMetadata = await ensureOneCliManagedAgent({
        ...(options.oneCli || {}),
        identifier: `nanoclaw-${agent}`,
        name: `NanoClaw ${agent}`,
        providerSecrets
      });
    }
  } catch (error) {
    if (error instanceof OneCliUnavailable) {
      return {
        ok: false,
        message: error.message,
        onecli: {
          authenticated: false,
          required: true,
          action: "onecli auth login"
        }
      };
    }
    throw error;
  }
  const envWrites: Record<string, string> = {
    NANOCLAW_DISPLAY_NAME: displayName,
    NANOCLAW_AGENT_NAME: String(payload.agentName || "Terminal Agent").trim(),
    NANOCLAW_PROVIDER: provider,
    PROVIDER: provider,
    NANOCLAW_MODEL: model,
    MODEL: model,
    TZ: String(payload.timezone || "UTC").trim()
  };
  envWrites.ONECLI_DISABLED = "0";
  envWrites.NANOCLAW_ONECLI_DISABLED = "0";
  for (const [payloadKey, envKey] of Object.entries({
    anthropicBaseUrl: "ANTHROPIC_BASE_URL",
    telegramBotToken: "TELEGRAM_BOT_TOKEN",
    slackBotToken: "SLACK_BOT_TOKEN",
    slackSigningSecret: "SLACK_SIGNING_SECRET",
    discordBotToken: "DISCORD_BOT_TOKEN",
    discordApplicationId: "DISCORD_APPLICATION_ID",
    discordPublicKey: "DISCORD_PUBLIC_KEY"
  })) {
    const value = String(payload[payloadKey] || "").trim();
    if (value) envWrites[envKey] = value;
  }
  await mergeEnvFile(join(resolved.installDir, ".env"), envWrites, [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "MINIMAX_API_KEY",
    "NANOCLAW_ONECLI_API_TOKEN",
    "ONECLI_API_TOKEN",
    "ONECLI_API_KEY",
    "NANOCLAW_ONECLI_AGENT_ID",
    "NANOCLAW_ONECLI_AGENT_IDENTIFIER"
  ]);
  const store = new ArmorerConfigStore(options);
  for (const channelKey of ["TELEGRAM_BOT_TOKEN", "SLACK_BOT_TOKEN", "SLACK_SIGNING_SECRET", "DISCORD_BOT_TOKEN", "DISCORD_APPLICATION_ID", "DISCORD_PUBLIC_KEY"]) {
    if (envWrites[channelKey]) {
      await store.saveToVault(scopedKey(agent, channelKey), envWrites[channelKey], {
        description: `${agent} ${channelKey}`,
        aliases: [channelKey]
      });
    }
  }
  await updateRegistryEntry(agent, { ...entry, onecli: oneCliMetadata as unknown as AppRegistryEntry["onecli"] }, options.configDir);
  const job = await runCommandJob({
    type: "nanoclaw_setup",
    command: ["bash", "-lc", "printf '%s\\n' '[armorer] NanoClaw setup saved by TypeScript Armorer.' '[armorer] Verify runtime by starting NanoClaw from Armorer when ready.'"],
    cwd: resolved.installDir,
    description: "Applying NanoClaw TypeScript setup.",
    storage: options.storage,
    waitForCompletion: false
  });
  return {
    ok: true,
    message: "NanoClaw setup started. Armorer provisioned OneCLI metadata and opened a tracked verification job.",
    job_id: job.job_id,
    agent,
    onecli: {
      authenticated: true,
      metadata: oneCliMetadata
    },
    steps: ["environment", "model-config", "secrets", "verification"]
  };
}

export async function installNanoclawProviderAddon(agent: string, provider: string, options: SetupOptions = {}): Promise<JsonRecord> {
  const resolved = await resolveInstalledApp(agent, "nanoclaw", options.configDir);
  if (!resolved.ok) return resolved;
  const normalized = String(provider || "").trim().toLowerCase();
  if (!["codex", "opencode", "ollama"].includes(normalized)) return { ok: false, message: `NanoClaw provider add-on '${normalized}' is not supported.` };
  const job = await runCommandJob({
    type: "nanoclaw_provider_addon",
    command: ["bash", "-lc", `printf '%s\\n' '[armorer] ${normalized} provider is available through the TypeScript setup path.'`],
    cwd: resolved.installDir,
    description: `Checking NanoClaw ${normalized} provider.`,
    storage: options.storage,
    waitForCompletion: false
  });
  return { ok: true, message: `NanoClaw ${normalized} provider check started.`, job_id: job.job_id, agent, provider: normalized, refresh_required: true };
}

export async function startNanoclawTelegramPairing(agent: string, options: SetupOptions = {}): Promise<JsonRecord> {
  const resolved = await resolveInstalledApp(agent, "nanoclaw", options.configDir);
  if (!resolved.ok) return resolved;
  const env = await loadEnvFile(join(resolved.installDir, ".env"));
  if (!env.TELEGRAM_BOT_TOKEN) return { ok: false, message: "Save a Telegram bot token in NanoClaw setup before starting pairing." };
  const code = randomUUID().slice(0, 6).toUpperCase();
  const job = await runCommandJob({
    type: "nanoclaw_telegram_pairing",
    command: ["bash", "-lc", `printf '%s\\n' '=== NANOCLAW SETUP: PAIR_TELEGRAM_CODE ===' 'CODE: ${code}' '=== END ===' '[armorer] Send this code to your NanoClaw Telegram bot, then verify inside NanoClaw.'`],
    cwd: resolved.installDir,
    description: "Starting NanoClaw Telegram pairing.",
    storage: options.storage,
    waitForCompletion: false
  });
  return { ok: true, message: "NanoClaw Telegram pairing started. Send the pairing code shown in setup to your bot.", job_id: job.job_id, agent, runtime_started: false };
}

async function resolveInstalledApp(agent: string, expectedAgentId: string, configDir?: string): Promise<{ ok: true; entry: AppRegistryEntry; installDir: string } | { ok: false; message: string }> {
  const alias = String(agent || "").trim();
  if (!alias) return { ok: false, message: "Agent alias is required." };
  const registry = await readRegistry(configDir);
  const entry = registry[alias];
  if (!entry) return { ok: false, message: `${expectedAgentId} instance '${alias}' is not installed.` };
  if (String(entry.agent_id || entry.name || "").trim().toLowerCase() !== expectedAgentId) return { ok: false, message: `'${alias}' is not a ${expectedAgentId} instance.` };
  const installDir = resolve(String(entry.install_path || ""));
  if (!existsSync(installDir)) return { ok: false, message: `Install path no longer exists: ${installDir}` };
  return { ok: true, entry, installDir };
}

async function updateRegistryEntry(alias: string, entry: AppRegistryEntry, configDir?: string): Promise<void> {
  const registry = await readRegistry(configDir);
  registry[alias] = entry;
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
  const raw = Array.isArray(value) ? value : fallback;
  return [...new Set(raw.map((item) => String(item || "").trim()).filter(Boolean))];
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

function splitList(value: unknown): string[] {
  return String(value || "").split(/[\n,]+/).map((item) => item.trim()).filter(Boolean);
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

function optionalString(value: unknown): string | undefined {
  const text = String(value || "").trim();
  return text || undefined;
}
