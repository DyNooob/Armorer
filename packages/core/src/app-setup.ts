import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { AppRegistryEntry, JsonObject } from "@armorer/shared";

import { grantArmorerVaultConnection } from "./connections.js";
import { ArmorerConfigStore } from "./config.js";
import { codexAuthPresent, codexHostAuthEnv } from "./codex-auth.js";
import { armorerGuardRuntimeEnv, armorerGuardStatus, defaultArmorerGuardSettings, loadArmorerGuardSettings } from "./guard.js";
import { runCommandJob } from "./jobs.js";
import { compatibleManagedNodeEnv } from "./node-runtime.js";
import { ensureObservabilityGatewayRuntime, observabilityEnvForAgent } from "./observability.js";
import { readRegistry, writeRegistry } from "./registry.js";
import { ArmorerCoreStorage } from "./storage.js";

type JsonRecord = Record<string, unknown>;

interface SetupOptions {
  configDir?: string;
  storage?: ArmorerCoreStorage;
  waitForCompletion?: boolean;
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
  minimax: ["MiniMax-M2.7"],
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
  minimax: "MiniMax-M2.7",
  custom: ""
};

const NANOCLAW_PROVIDER_MODELS: Record<string, string[]> = {
  claude: ["claude-sonnet-4-5-20250514", "claude-sonnet-4-6", "claude-opus-4-6"],
  codex: ["gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5"],
  opencode: ["kimi-k2.5", "claude-sonnet-4-6"],
  minimax: ["MiniMax-M2.7"],
  ollama: ["llama3.1", "qwen2.5-coder:32b", "mistral"]
};

const NANOCLAW_DEFAULT_MODELS: Record<string, string> = {
  claude: "claude-sonnet-4-5-20250514",
  codex: "gpt-5.5",
  opencode: "kimi-k2.5",
  minimax: "MiniMax-M2.7",
  ollama: "llama3.1"
};

const NANOCLAW_ARMORER_MANAGED_PROVIDERS = new Set(["claude", "codex"]);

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
  const provider = canonicalSetupProvider(state.primary_provider || state.provider || appEnv.MODEL_PROVIDER || "openai");
  const model = String(state.default_model || state.model || appEnv.ARMORER_MODEL || OPENCLAW_DEFAULT_MODELS[provider] || "").trim();
  const enabledChannels = stringArray(state.enabled_channels, appEnv.TELEGRAM_BOT_TOKEN ? ["telegram"] : []);
  const enabledSkills = stringArray(state.enabled_skills, []);
  const providerKey = OPENCLAW_PROVIDER_KEYS[provider] || "";
  const providerCredentialPresent = provider === "openai-codex"
    ? codexAuthPresent()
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
  const enabledSkills = stringArray(payload.enabledSkills, []);
  const currentVault = recordValue(entry.armorer_vault) || {};
  const connectionGrantIds = await applyConnectionGrantsForAgent(agent, payload, options, stringArray(currentVault.connection_grants));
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
  await updateRegistryEntry(agent, {
    ...entry,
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
  const provider = String(env.NANOCLAW_PROVIDER || env.PROVIDER || "claude").trim().toLowerCase();
  const managedProvider = NANOCLAW_ARMORER_MANAGED_PROVIDERS.has(provider);
  const model = String(env.NANOCLAW_MODEL || env.MODEL || NANOCLAW_DEFAULT_MODELS[provider] || "").trim();
  const credentialGateway = "armorer_vault";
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
  const configuredChannels = [telegramConfigured ? "telegram" : "", slackConfigured ? "slack" : "", discordConfigured ? "discord" : ""].filter(Boolean);
  const stateEnabledChannels = Array.isArray(state.enabled_channels) ? stringArray(state.enabled_channels, []) : null;
  const topLevelEnabledChannels = entry.channels_enabled?.length ? stringArray(entry.channels_enabled, []) : null;
  const enabledChannels = stateEnabledChannels ?? topLevelEnabledChannels ?? configuredChannels;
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
      provider_credential_present: providerRoute ? Boolean(secretKeys[providerRoute.key] || reusableProviderKey) : true
    },
    environment: {
      env_file_present: existsSync(join(resolved.installDir, ".env")),
      timezone: env.TZ || "",
      credential_gateway: credentialGateway,
      vault_provider: "armorer",
      provider_secret_keys: Object.keys(secretKeys),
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
      options: [
        { key: "telegram", name: "Telegram", description: "BotFather token plus pairing code.", configured: telegramConfigured, paired: telegramPairing.paired, paired_groups: telegramPairing.paired_groups, setup_mode: "guided" },
        { key: "slack", name: "Slack", description: "Slack bot token and signing secret.", configured: slackConfigured, setup_mode: "credentials" },
        { key: "discord", name: "Discord", description: "Discord bot token, application id, and public key.", configured: discordConfigured, setup_mode: "credentials" }
      ]
    },
    options: {
      providers: nanoclawManagedProviderList(),
      installed_providers: nanoclawManagedProviderList(),
      provider_default_models: pickNanoclawManagedProviders(NANOCLAW_DEFAULT_MODELS),
      provider_models: pickNanoclawManagedProviders(NANOCLAW_PROVIDER_MODELS),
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
      requires_setup: !managedProvider || !env.NANOCLAW_DISPLAY_NAME || (providerRoute ? !Boolean(secretKeys[providerRoute.key] || reusableProviderKey) : false),
      cli_agent_ready: Boolean(env.NANOCLAW_DISPLAY_NAME),
      unsupported_provider: managedProvider ? "" : provider,
      container_ready: false,
      container_images: [],
      service_managed_by_armorer: true,
      child_containers: []
    },
    defaults: {
      display_name: env.NANOCLAW_DISPLAY_NAME || process.env.USER || "Operator",
      agent_name: env.NANOCLAW_AGENT_NAME || "Terminal Agent",
      provider: managedProvider ? provider : "claude",
      model: managedProvider ? model || NANOCLAW_DEFAULT_MODELS[provider] || "claude-sonnet-4-5-20250514" : NANOCLAW_DEFAULT_MODELS.claude,
      credential_gateway: credentialGateway,
      enabled_channels: enabledChannels,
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
  if (!NANOCLAW_ARMORER_MANAGED_PROVIDERS.has(provider)) {
    return {
      ok: false,
      message: `NanoClaw provider '${provider}' is not available in Armorer-managed setup yet. Choose Claude or Codex; other NanoClaw providers need their provider add-on installed before Armorer can run them.`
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
    NANOCLAW_PROVIDER: provider,
    PROVIDER: provider,
    NANOCLAW_MODEL: model,
    MODEL: model,
    ONECLI_URL: String(payload.onecliUrl || "http://127.0.0.1:10254").trim(),
    TZ: String(payload.timezone || "UTC").trim(),
    WEBHOOK_PORT: String(await resolveNanoclawWebhookPort(resolved.installDir, payload.webhookPort)),
    ...observabilityEnvForAgent({
      configDir: options.configDir,
      agentId: "nanoclaw",
      agentAlias: agent,
      source: "nanoclaw"
    })
  };
  await ensureObservabilityGatewayRuntime({ configDir: options.configDir }).catch(() => undefined);
  if (provider === "codex") envWrites.CODEX_MODEL = model;
  const channelSecretPayloadKeys = {
    telegramBotToken: "TELEGRAM_BOT_TOKEN",
    slackBotToken: "SLACK_BOT_TOKEN",
    slackSigningSecret: "SLACK_SIGNING_SECRET",
    discordBotToken: "DISCORD_BOT_TOKEN",
    discordApplicationId: "DISCORD_APPLICATION_ID",
    discordPublicKey: "DISCORD_PUBLIC_KEY"
  };
  const enabledChannels = stringArray(payload.enabledChannels, []);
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
  if (anthropicBaseUrl) envWrites.ANTHROPIC_BASE_URL = anthropicBaseUrl;
  for (const [payloadKey, envKey] of Object.entries(channelSecretPayloadKeys)) {
    const value = String(payload[payloadKey] || "").trim();
    if (!value) continue;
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
  const connectionGrantIds = await applyConnectionGrantsForAgent(agent, payload, options, stringArray(currentVault.connection_grants));
  await mergeEnvFile(join(resolved.installDir, ".env"), envWrites, [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "MINIMAX_API_KEY",
    ...Object.values(channelSecretPayloadKeys)
  ]);
  await updateRegistryEntry(agent, {
    ...entry,
    channels_enabled: enabledChannels,
    app_config_state: {
      ...(recordValue(entry.app_config_state) || {}),
      primary_provider: provider,
      default_model: model,
      enabled_channels: enabledChannels
    },
    vault_provider: "armorer",
    armorer_vault: {
      provider: "armorer",
      secret_keys: nextSecretKeys,
      connection_grants: connectionGrantIds,
      last_provisioned_at: new Date().toISOString(),
      reuse_mode: "automatic"
    },
    guard: await guardStateForSetup(options.configDir)
  }, options.configDir);
  const job = await runCommandJob({
    type: "nanoclaw_setup",
    command: ["bash", "-lc", [
      "set -euo pipefail",
      "printf '%s\\n' '[armorer] NanoClaw setup saved. Verifying provider/runtime pieces...'",
      provider === "codex" ? nanoclawProviderAddonScript("codex") : "printf '%s\\n' '[armorer] Native provider does not require an add-on build.'",
      nanoclawEnsureOneCliScript(envWrites.ONECLI_URL),
      provider === "codex" ? "printf '%s\\n' '[armorer] Container image prepared by Codex provider add-on.'" : nanoclawEnsureContainerScript(),
      nanoclawEnsureCliAgentScript(displayName, envWrites.NANOCLAW_AGENT_NAME),
      nanoclawSyncProviderScript(provider, model, envWrites.NANOCLAW_AGENT_NAME),
      "printf '%s\\n' '[armorer] NanoClaw setup verification complete.'"
    ].join("\n")],
    cwd: resolved.installDir,
    description: "Applying NanoClaw TypeScript setup.",
    env: nanoclawProcessEnv(),
    storage: options.storage,
    waitForCompletion: options.waitForCompletion ?? false,
    observability: {
      traceType: "managed_app_setup",
      agentId: "nanoclaw",
      agentAlias: agent,
      source: "armorer-setup",
      name: `Apply NanoClaw setup for ${agent}`
    }
  });
  return {
    ok: true,
    message: "NanoClaw setup started. Armorer stored provider credentials in Armorer Vault and opened a tracked verification job.",
    job_id: job.job_id,
    agent,
    armorer_vault: {
      provider: "armorer",
      secret_keys: nextSecretKeys,
      connection_grants: connectionGrantIds,
      reuse_mode: "automatic"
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
    command: ["bash", "-lc", nanoclawProviderAddonScript(normalized)],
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
  const pairingStatus = await nanoclawTelegramPairingStatus(resolved.installDir);
  if (pairingStatus.paired) {
    return {
      ok: true,
      message: "NanoClaw Telegram is already paired.",
      agent,
      paired: true,
      paired_groups: pairingStatus.paired_groups
    };
  }
  const env = await loadEnvFile(join(resolved.installDir, ".env"));
  const runtimeEnv = await nanoclawRuntimeEnvForEntry(resolved.entry, options.storage);
  if (!env.TELEGRAM_BOT_TOKEN && !runtimeEnv.TELEGRAM_BOT_TOKEN) return { ok: false, message: "Save a Telegram bot token in NanoClaw setup before starting pairing." };
  if (!env.WEBHOOK_PORT || !(await isPortAvailable(Number(env.WEBHOOK_PORT)))) {
    await mergeEnvFile(join(resolved.installDir, ".env"), {
      WEBHOOK_PORT: String(await resolveNanoclawWebhookPort(resolved.installDir, env.WEBHOOK_PORT))
    });
  }
  const configDir = options.configDir || options.storage?.paths.configDir || "";
  const hostStateDir = configDir ? join(configDir, "host_processes") : join(resolved.installDir, ".armorer");
  const hostStatePath = join(hostStateDir, `${agent}.json`);
  const logPath = join(resolved.installDir, ".armorer-run.log");
  const pidPath = join(resolved.installDir, ".armorer-run.pid");
  const socketDir = join(tmpdir(), `armorer-nanoclaw-${agent.replace(/[^a-zA-Z0-9_.-]+/g, "-")}`);
  const script = [
    "set -euo pipefail",
    "read_env(){ node -e \"const fs=require('fs'); const key=process.argv[1]; const raw=fs.existsSync('.env')?fs.readFileSync('.env','utf8'):''; const m=raw.match(new RegExp('^'+key+'=(.*)$','m')); if(m) console.log(m[1].trim())\" \"$1\"; }",
    "export TELEGRAM_BOT_TOKEN=\"${TELEGRAM_BOT_TOKEN:-$(read_env TELEGRAM_BOT_TOKEN)}\"",
    "[ -n \"$TELEGRAM_BOT_TOKEN\" ] || { printf '%s\\n' '[armorer] TELEGRAM_BOT_TOKEN is missing.' >&2; exit 2; }",
    "export WEBHOOK_PORT=\"${WEBHOOK_PORT:-$(read_env WEBHOOK_PORT)}\"",
    "export ONECLI_URL=\"${ONECLI_URL:-$(read_env ONECLI_URL)}\"",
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
    "bash setup/add-telegram.sh",
    nanoclawShortSocketPatchScript(),
    "corepack pnpm run build",
    `mkdir -p ${sh(hostStateDir)}`,
    `mkdir -p ${sh(socketDir)}`,
    `export NANOCLAW_CLI_SOCKET_PATH=${sh(join(socketDir, "cli.sock"))}`,
    `export NANOCLAW_SOCKET_PATH=${sh(join(socketDir, "ncl.sock"))}`,
    `pid_file=${sh(pidPath)}`,
    "pid=''",
    "[ -f \"$pid_file\" ] && pid=\"$(cat \"$pid_file\" || true)\"",
    "if [ -n \"$pid\" ] && kill -0 \"$pid\" 2>/dev/null; then",
    "  printf '%s\\n' '[armorer] Restarting NanoClaw so Telegram credentials are loaded.'",
    "  kill \"$pid\" || true",
    "  sleep 2",
    "fi",
    "rm -f data/circuit-breaker.json data/cli.sock data/ncl.sock \"$NANOCLAW_CLI_SOCKET_PATH\" \"$NANOCLAW_SOCKET_PATH\"",
    `nohup env TELEGRAM_BOT_TOKEN="$TELEGRAM_BOT_TOKEN" WEBHOOK_PORT="$WEBHOOK_PORT" ONECLI_URL="$ONECLI_URL" NANOCLAW_PROVIDER="$NANOCLAW_PROVIDER" PROVIDER="$PROVIDER" NANOCLAW_MODEL="$NANOCLAW_MODEL" MODEL="$MODEL" CODEX_MODEL="$CODEX_MODEL" NANOCLAW_CLI_SOCKET_PATH="$NANOCLAW_CLI_SOCKET_PATH" NANOCLAW_SOCKET_PATH="$NANOCLAW_SOCKET_PATH" ARMORER_OBSERVABILITY_ENDPOINT="$ARMORER_OBSERVABILITY_ENDPOINT" ARMORER_AGENT_ID="$ARMORER_AGENT_ID" ARMORER_AGENT_ALIAS="$ARMORER_AGENT_ALIAS" ARMORER_SESSION_ID="$ARMORER_SESSION_ID" ARMORER_TRACE_SOURCE="$ARMORER_TRACE_SOURCE" node dist/index.js >> ${sh(logPath)} 2>&1 &`,
    "pid=$!",
    "printf '%s' \"$pid\" > \"$pid_file\"",
    `node -e ${sh("const fs=require('fs'); const p=process.argv[1]; const row={pid:Number(process.argv[2]),log_path:process.argv[3],started_at:Date.now()/1000}; fs.mkdirSync(require('path').dirname(p),{recursive:true}); fs.writeFileSync(p, JSON.stringify(row,null,2)+'\\n');")} ${sh(hostStatePath)} "$pid" ${sh(logPath)}`,
    "sleep 5",
    "if ! kill -0 \"$pid\" 2>/dev/null; then printf '%s\\n' '[armorer] NanoClaw runtime exited before Telegram pairing could start. Check .armorer-run.log.' >&2; exit 3; fi",
    nanoclawScrubLocalSecretsScript(),
    nanoclawCreateTelegramPairingCodeScript("main"),
    nanoclawWaitAndWireTelegramPairingScript(),
    "printf '%s\\n' '[armorer] Pairing is now waiting asynchronously. Open a private chat with the Telegram bot, send only the 4-digit code, then refresh setup status.'"
  ].join("\n");
  const job = await runCommandJob({
    type: "nanoclaw_telegram_pairing",
    command: ["bash", "-c", script],
    cwd: resolved.installDir,
    description: "Starting NanoClaw Telegram pairing with the native NanoClaw adapter.",
    env: runtimeEnv,
    storage: options.storage,
    waitForCompletion: options.waitForCompletion ?? false,
    observability: {
      traceType: "managed_app_setup",
      agentId: "nanoclaw",
      agentAlias: agent,
      source: "armorer-setup",
      name: `Start NanoClaw Telegram pairing for ${agent}`
    }
  });
  return { ok: true, message: "NanoClaw Telegram pairing is starting asynchronously. Open a private chat with the bot and send only the 4-digit code shown in the job output.", job_id: job.job_id, agent, runtime_started: true };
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

async function nanoclawRuntimeEnvForEntry(entry: AppRegistryEntry, storage?: ArmorerCoreStorage): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  const installDir = resolve(String(entry.install_path || ""));
  const appEnv = await loadEnvFile(join(installDir, ".env"));
  for (const key of [
    "WEBHOOK_PORT",
    "TZ",
    "NANOCLAW_PROVIDER",
    "NANOCLAW_MODEL",
    "PROVIDER",
    "MODEL",
    "ONECLI_URL",
    "CODEX_MODEL",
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
  Object.assign(env, nanoclawSocketRuntimeEnv(String(entry.name || "nanoclaw")));
  Object.assign(env, nanoclawProcessEnv());
  Object.assign(env, await armorerGuardRuntimeEnv(storage?.paths.configDir).catch(() => ({})));
  const secretKeys = recordValue(recordValue(entry.armorer_vault)?.secret_keys) || {};
  const store = new ArmorerConfigStore({ configDir: storage?.paths.configDir });
  for (const [envKey, vaultKey] of Object.entries(secretKeys)) {
    const value = await store.getKey(String(vaultKey || ""));
    if (value) env[String(envKey)] = value;
  }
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
  if (process.platform === "darwin") {
    const socket = join(process.env.HOME || "", ".colima", "default", "docker.sock");
    if (socket && existsSync(socket)) {
      out.DOCKER_HOST = `unix://${socket}`;
      out.DOCKER_CONTEXT = "";
      out.PATH = `${nodeBin}:/opt/homebrew/bin:/opt/homebrew/sbin:${process.env.PATH || ""}`;
    }
  }
  if (!out.PATH) out.PATH = `${nodeBin}:${process.env.PATH || ""}`;
  if (process.env.DOCKER_CONFIG) out.DOCKER_CONFIG = process.env.DOCKER_CONFIG;
  if (!out.DOCKER_HOST && process.env.DOCKER_HOST) out.DOCKER_HOST = process.env.DOCKER_HOST;
  if (!out.DOCKER_HOST && process.env.DOCKER_CONTEXT) out.DOCKER_CONTEXT = process.env.DOCKER_CONTEXT;
  return out;
}

function nanoclawSocketRuntimeEnv(alias: string): Record<string, string> {
  const socketDir = join(tmpdir(), `armorer-nanoclaw-${String(alias || "nanoclaw").replace(/[^a-zA-Z0-9_.-]+/g, "-")}`);
  return {
    NANOCLAW_CLI_SOCKET_PATH: join(socketDir, "cli.sock"),
    NANOCLAW_SOCKET_PATH: join(socketDir, "ncl.sock")
  };
}

function nanoclawProcessEnv(base: Record<string, string> = dockerClientEnv()): Record<string, string> {
  const nodeEnv = compatibleManagedNodeEnv(base.PATH || process.env.PATH || "");
  return {
    ...base,
    CI: "true",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    PNPM_CONFIG_CONFIRM_MODULES_PURGE: "false",
    ...nodeEnv,
    ...codexHostAuthEnv()
  };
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
    "node --input-type=module <<'NODE'",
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
    "function ensureDockerCliInstall(path, marker, insert) {",
    "  let text = fs.readFileSync(path, 'utf8');",
    "  text = text.replace(/RUN --mount=type=cache,target=\\/root\\/\\.cache\\/pnpm\\s+n\\s+pnpm install -g \"@openai\\/codex@\\$\\{CODEX_VERSION\\}\"/g, insert.trim());",
    "  fs.writeFileSync(path, text);",
    "  if (text.includes(insert.trim())) return;",
    "  const markerIndex = text.indexOf(marker);",
    "  if (markerIndex < 0) throw new Error(`Could not find ${marker} in ${path}`);",
    "  const lineEnd = text.indexOf('\\n', markerIndex);",
    "  const insertAt = lineEnd < 0 ? text.length : lineEnd + 1;",
    "  fs.writeFileSync(path, `${text.slice(0, insertAt)}\\n${insert}\\n${text.slice(insertAt)}`);",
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
    "  const after = \"  const onecliApplied = await onecli.applyContainerConfig(args, { addHostMapping: false, agent: agentIdentifier });\\n  if (!onecliApplied) {\\n    throw new Error('OneCLI gateway not applied — refusing to spawn container without credentials');\\n  }\";",
    "  if (!text.includes('relocateOneCliCertMounts(args);')) {",
    "    if (!text.includes(after)) throw new Error(`Could not find OneCLI apply block in ${path}`);",
    "    text = text.replace(after, `${after}\\n  relocateOneCliCertMounts(args);`);",
    "  }",
    "  fs.writeFileSync(path, text);",
    "}",
    "function ensureDockerMountRealpathPatch() {",
    "  const path = 'src/container-runner.ts';",
    "  let text = fs.readFileSync(path, 'utf8');",
    "  if (!text.includes('ARMORER_DOCKER_MOUNT_REALPATH_PATCH')) {",
    "    const helper = String.raw`",
    "// ARMORER_DOCKER_MOUNT_REALPATH_PATCH",
    "function canonicalHostMountPath(hostPath: string): string {",
    "  try {",
    "    return fs.realpathSync(hostPath);",
    "  } catch {",
    "    return hostPath;",
    "  }",
    "}",
    "`;",
    "    const marker = '/**\\n * Sync skill symlinks in .claude-shared/skills/ to match the container.json';",
    "    if (!text.includes(marker)) throw new Error(`Could not find buildMounts close marker in ${path}`);",
    "    text = text.replace(marker, `${helper}\\n\\n${marker}`);",
    "  }",
    "  const needle = '  return mounts;\\n}\\n\\n/**\\n * Sync skill symlinks';",
    "  const replacement = '  return mounts.map((mount) => ({ ...mount, hostPath: canonicalHostMountPath(mount.hostPath) }));\\n}\\n\\n/**\\n * Sync skill symlinks';",
    "  if (!text.includes(replacement)) {",
    "    if (!text.includes(needle)) throw new Error(`Could not find buildMounts return in ${path}`);",
    "    text = text.replace(needle, replacement);",
    "  }",
    "  fs.writeFileSync(path, text);",
    "}",
    "function ensureCodexHomeAuthPatch() {",
    "  const path = 'src/providers/codex.ts';",
    "  let text = fs.readFileSync(path, 'utf8');",
    "  if (text.includes('ARMORER_CODEX_HOME_AUTH_PATCH')) return;",
    "  const needle = \"  const hostHome = ctx.hostEnv.HOME;\\n  if (hostHome) {\\n    const hostAuth = path.join(hostHome, '.codex', 'auth.json');\\n    if (fs.existsSync(hostAuth)) {\\n      fs.copyFileSync(hostAuth, path.join(codexDir, 'auth.json'));\\n    }\\n  }\";",
    "  const insert = \"  // ARMORER_CODEX_HOME_AUTH_PATCH\\n  const hostCodexDirs = [ctx.hostEnv.ARMORER_HOST_CODEX_DIR, ctx.hostEnv.CODEX_HOME, ctx.hostEnv.ARMORER_HOST_CODEX_LOGIN_HOME ? path.join(ctx.hostEnv.ARMORER_HOST_CODEX_LOGIN_HOME, '.codex') : '', ctx.hostEnv.HOME ? path.join(ctx.hostEnv.HOME, '.codex') : ''].filter((value): value is string => Boolean(value));\\n  for (const hostCodexDir of hostCodexDirs) {\\n    const hostAuth = path.join(hostCodexDir, 'auth.json');\\n    if (fs.existsSync(hostAuth)) {\\n      fs.copyFileSync(hostAuth, path.join(codexDir, 'auth.json'));\\n      break;\\n    }\\n  }\";",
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
    "ensureAfter('container/Dockerfile', 'ARG CLAUDE_CODE_VERSION=2.1.128', 'ARG CODEX_VERSION=0.124.0');",
    "ensureDockerCliInstall('container/Dockerfile', 'pnpm install -g \"@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}\"', 'RUN --mount=type=cache,target=/root/.cache/pnpm pnpm install -g \"@openai/codex@${CODEX_VERSION}\"');",
    "ensureCodexHomeAuthPatch();",
    "ensureOneCliCertRelocationPatch();",
    "ensureDockerMountRealpathPatch();",
    "ensureProviderErrorVisibilityPatch();",
    "NODE",
    nanoclawShortSocketPatchScript(),
    "corepack pnpm add -D @types/bun",
    "corepack pnpm run build",
    "corepack pnpm exec tsx setup/index.ts --step container",
    "printf '%s\\n' '[armorer] NanoClaw Codex provider add-on installed.'"
  ].join("\n");
}

function nanoclawDockerShellExports(): string {
  const nodePath = compatibleManagedNodeEnv(process.env.PATH || "").ARMORER_NANOCLAW_NODE_RESOLVED || process.execPath;
  const nodeBin = dirname(nodePath).replace(/"/g, "\\\"");
  return [
    "export DOCKER_BUILDKIT=1",
    `export PATH="${nodeBin}:/opt/homebrew/bin:/opt/homebrew/sbin:$PATH"`,
    "if [ \"$(uname -s)\" = \"Darwin\" ] && [ -S \"$HOME/.colima/default/docker.sock\" ]; then",
    "  export DOCKER_CONTEXT=\"\"",
    "  export DOCKER_HOST=\"unix://$HOME/.colima/default/docker.sock\"",
    "  printf '%s\\n' '[armorer] Using Colima Docker socket for NanoClaw.'",
    "fi"
  ].join("\n");
}

function nanoclawSyncProviderScript(provider: string, model: string, assistantName: string): string {
  return [
    "node --input-type=module <<'NODE'",
    "import { initDb } from './dist/db/connection.js';",
    "import { runMigrations } from './dist/db/migrations/index.js';",
    `const provider = ${JSON.stringify(provider || "claude")};`,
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

function nanoclawEnsureOneCliScript(onecliUrl: string): string {
  const url = String(onecliUrl || "http://127.0.0.1:10254").trim();
  const defaultLocalUrl = "http://127.0.0.1:10254";
  return [
    `onecli_url=${shellQuote(url)}`,
    "if node --input-type=module <<'NODE'",
    `const url = ${JSON.stringify(url)};`,
    "const controller = new AbortController();",
    "const timer = setTimeout(() => controller.abort(), 3000);",
    "try {",
    "  const res = await fetch(`${url.replace(/\\/+$/, '')}/api/health`, { signal: controller.signal });",
    "  process.exit(res.ok ? 0 : 42);",
    "} catch {",
    "  process.exit(42);",
    "} finally {",
    "  clearTimeout(timer);",
    "}",
    "NODE",
    "then",
    "  printf '%s\\n' '[armorer] OneCLI gateway is reachable.'",
    "else",
    "  printf '%s\\n' '[armorer] Preparing OneCLI gateway for NanoClaw...'",
    url && url !== defaultLocalUrl
      ? `  pnpm exec tsx setup/index.ts --step onecli --remote-url "$onecli_url"`
      : "  pnpm exec tsx setup/index.ts --step onecli",
    "fi"
  ].join("\n");
}

function nanoclawEnsureContainerScript(): string {
  return [
    "printf '%s\\n' '[armorer] Building/verifying NanoClaw agent container...'",
    "corepack pnpm exec tsx setup/index.ts --step container"
  ].join("\n");
}

function nanoclawEnsureCliAgentScript(displayName: string, agentName: string): string {
  return [
    "if node --input-type=module <<'NODE'",
    "import { initDb } from './dist/db/connection.js';",
    "import { runMigrations } from './dist/db/migrations/index.js';",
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

function nanoclawScrubLocalSecretsScript(): string {
  return [
    "node --input-type=module <<'NODE'",
    "import fs from 'node:fs';",
    "const secretKeys = new Set(['TELEGRAM_BOT_TOKEN', 'SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET', 'DISCORD_BOT_TOKEN', 'DISCORD_APPLICATION_ID', 'DISCORD_PUBLIC_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'MINIMAX_API_KEY']);",
    "for (const file of ['.env', 'data/env/env']) {",
    "  if (!fs.existsSync(file)) continue;",
    "  const next = fs.readFileSync(file, 'utf8').split(/\\r?\\n/).filter((line) => {",
    "    const key = line.split('=', 1)[0]?.trim();",
    "    return !secretKeys.has(key);",
    "  }).filter(Boolean).join('\\n');",
    "  fs.writeFileSync(file, `${next}${next ? '\\n' : ''}`);",
    "}",
    "console.log('[armorer] Scrubbed local NanoClaw secret files; runtime secrets stay in Armorer Vault.');",
    "NODE"
  ].join("\n");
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

function nanoclawShortSocketPatchScript(): string {
  return [
    "node --input-type=module <<'NODE'",
    "import fs from 'node:fs';",
    "function replaceOnce(path, needle, replacement) {",
    "  let text = fs.readFileSync(path, 'utf8');",
    "  if (text.includes(replacement)) return;",
    "  if (!text.includes(needle)) throw new Error(`Could not patch ${path}; missing expected socket expression.`);",
    "  fs.writeFileSync(path, text.replace(needle, replacement));",
    "}",
    "replaceOnce('src/channels/cli.ts', \"return path.join(DATA_DIR, 'cli.sock');\", \"return process.env.NANOCLAW_CLI_SOCKET_PATH || path.join(DATA_DIR, 'cli.sock');\");",
    "replaceOnce('scripts/chat.ts', \"return path.join(DATA_DIR, 'cli.sock');\", \"return process.env.NANOCLAW_CLI_SOCKET_PATH || path.join(DATA_DIR, 'cli.sock');\");",
    "replaceOnce('src/cli/socket-client.ts', \"export const DEFAULT_SOCKET_PATH = path.join(DATA_DIR, 'ncl.sock');\", \"export const DEFAULT_SOCKET_PATH = process.env.NANOCLAW_SOCKET_PATH || path.join(DATA_DIR, 'ncl.sock');\");",
    "console.log('[armorer] Patched NanoClaw socket paths to support short Armorer runtime sockets.');",
    "NODE"
  ].join("\n");
}

function nanoclawCreateTelegramPairingCodeScript(intent: string): string {
  return [
    "node --input-type=module <<'NODE'",
    "import path from 'node:path';",
    "import fs from 'node:fs';",
    "import { createPairing } from './dist/channels/telegram-pairing.js';",
    "import { DATA_DIR } from './dist/config.js';",
    "import { initDb } from './dist/db/connection.js';",
    "import { runMigrations } from './dist/db/migrations/index.js';",
    `const intent = ${JSON.stringify(intent)};`,
    "const db = initDb(path.join(DATA_DIR, 'v2.db'));",
    "runMigrations(db);",
    "const storePath = path.join(DATA_DIR, 'telegram-pairings.json');",
    "const store = fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, 'utf8')) : { pairings: [] };",
    "const existing = Array.isArray(store.pairings) ? store.pairings.find((item) => item?.status === 'consumed' && item?.consumed?.platformId) : null;",
    "if (existing) {",
    "  console.log('=== NANOCLAW SETUP: PAIR_TELEGRAM ===');",
    "  console.log('STATUS: already-paired');",
    "  console.log(`PLATFORM_ID: ${existing.consumed.platformId}`);",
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
    "node --input-type=module <<'NODE'",
    "import path from 'node:path';",
    "import fs from 'node:fs';",
    "import { DATA_DIR } from './dist/config.js';",
    "import { initDb } from './dist/db/connection.js';",
    "import { runMigrations } from './dist/db/migrations/index.js';",
    "import { getAllAgentGroups } from './dist/db/agent-groups.js';",
    "import { createMessagingGroupAgent, getMessagingGroupAgentByPair, getMessagingGroupByPlatform } from './dist/db/messaging-groups.js';",
    "const storePath = path.join(DATA_DIR, 'telegram-pairings.json');",
    "const deadline = Date.now() + 180000;",
    "let consumed = null;",
    "while (Date.now() < deadline) {",
    "  const store = fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, 'utf8')) : { pairings: [] };",
    "  consumed = [...(Array.isArray(store.pairings) ? store.pairings : [])].reverse().find((item) => item?.status === 'consumed' && item?.consumed?.platformId) || null;",
    "  if (consumed) break;",
    "  await new Promise((resolve) => setTimeout(resolve, 1000));",
    "}",
    "if (!consumed) {",
    "  console.log('[armorer] Pairing code is waiting asynchronously; no consumed Telegram chat yet.');",
    "  process.exit(0);",
    "}",
    "const db = initDb(path.join(DATA_DIR, 'v2.db'));",
    "runMigrations(db);",
    "const group = getMessagingGroupByPlatform('telegram', String(consumed.consumed.platformId));",
    "const agentGroup = getAllAgentGroups()[0];",
    "if (!group || !agentGroup) {",
    "  console.log('[armorer] Telegram paired, but NanoClaw agent group wiring is not ready yet.');",
    "  process.exit(0);",
    "}",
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
    "console.log(`[armorer] Wired Telegram ${group.platform_id} to NanoClaw agent group ${agentGroup.id}.`);",
    "NODE"
  ].join("\n");
}

function sh(value: string): string {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}
