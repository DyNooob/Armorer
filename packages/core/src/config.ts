import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { armorerChannelsSummary, updateArmorerChannels } from "./channels.js";
import {
  makeOneCliVaultRef,
  OneCliUnavailable,
  oneCliAuthLogin,
  oneCliAuthStatus,
  oneCliVaultDelete,
  oneCliVaultGet,
  oneCliVaultSet,
  type OneCliVaultOptions
} from "./onecli.js";
import { resolveArmorerConfigDir, writeJsonAtomic } from "./storage.js";

type JsonRecord = Record<string, unknown>;

export interface ArmorerConfigStoreOptions {
  configDir?: string;
  secretBackend?: "onecli" | "local";
  oneCli?: OneCliVaultOptions;
}

export interface SecretMetadata {
  description?: string;
  aliases?: string[];
  last_updated?: number;
}

export interface VaultPayload {
  keys: Record<string, SecretMetadata>;
  secrets: Record<string, string>;
  secret_refs: Record<string, string>;
  secret_sources: Record<string, string>;
}

export const ARMORER_TELEGRAM_BOT_TOKEN_KEY = "ARMORER_TELEGRAM_BOT_TOKEN";
export const LEGACY_TELEGRAM_BOT_TOKEN_KEY = "TELEGRAM_BOT_TOKEN";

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

export const DEFAULT_MODELS: Record<string, string> = {
  openai: "gpt-5.4",
  "openai-codex": "gpt-5.4",
  anthropic: "claude-sonnet-4-6",
  gemini: "gemini-2.5-flash",
  google: "gemini-3.1-pro-preview",
  openrouter: "openai/gpt-5.4",
  groq: "llama-3.3-70b-versatile",
  xai: "grok-4",
  mistral: "mistral-large-latest",
  cerebras: "llama3.1-8b",
  minimax: "MiniMax-M2.7",
  xiaomi: "mimo-v2-flash"
};

export const CURATED_MODELS: Record<string, string[]> = {
  openai: ["gpt-5.4", "gpt-5.4-mini", "gpt-5", "gpt-4.1"],
  "openai-codex": ["gpt-5.4", "gpt-5.4-mini"],
  anthropic: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
  gemini: ["gemini-3.1-pro-preview", "gemini-3-flash-preview", "gemini-2.5-pro", "gemini-2.5-flash"],
  google: ["gemini-3.1-pro-preview", "gemini-3-flash-preview", "gemini-2.5-pro", "gemini-2.5-flash"],
  openrouter: ["openai/gpt-5.4", "openai/gpt-5.4-mini", "google/gemini-2.5-pro"],
  groq: ["llama-3.3-70b-versatile", "openai/gpt-oss-120b", "qwen/qwen3-32b"],
  xai: ["grok-4", "grok-3", "grok-3-fast", "grok-3-mini"],
  mistral: ["mistral-large-latest", "mistral-medium-latest", "codestral-latest", "ministral-8b-latest"],
  cerebras: ["llama3.1-8b"],
  minimax: ["MiniMax-M2.7"],
  xiaomi: ["mimo-v2-flash", "mimo-v2-pro", "mimo-v2-omni"]
};

const LLM_SECRET_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "MISTRAL_API_KEY",
  "CEREBRAS_API_KEY",
  "MINIMAX_API_KEY",
  "XIAOMI_API_KEY"
];

function codexAuthPresent(): boolean {
  return existsSync(join(homedir(), ".codex", "auth.json"));
}

export class ArmorerConfigStore {
  readonly configDir: string;
  readonly envPath: string;
  readonly vaultPath: string;
  private readonly secretBackend: "onecli" | "local";
  private readonly oneCli: OneCliVaultOptions;

  constructor(options: ArmorerConfigStoreOptions = {}) {
    this.configDir = resolveArmorerConfigDir(options.configDir);
    this.envPath = join(this.configDir, ".env");
    this.vaultPath = join(this.configDir, "vault.json");
    const configuredBackend = String(process.env.ARMORER_SECRET_BACKEND || "onecli").trim().toLowerCase();
    this.secretBackend = options.secretBackend || (configuredBackend === "local" ? "local" : "onecli");
    this.oneCli = options.oneCli || {};
  }

  async ensureFiles(): Promise<void> {
    await mkdir(this.configDir, { recursive: true, mode: 0o700 });
    if (!existsSync(this.envPath)) await writeFile(this.envPath, "# Armorer Configuration\n", "utf8");
    if (!existsSync(this.vaultPath)) await writeJsonAtomic(this.vaultPath, emptyVault());
  }

  async loadEnv(): Promise<Record<string, string>> {
    await this.ensureFiles();
    return parseEnv(await readFile(this.envPath, "utf8"));
  }

  async writeEnv(values: Record<string, string>): Promise<void> {
    await this.ensureFiles();
    const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`);
    await writeFile(this.envPath, `${lines.join("\n")}${lines.length ? "\n" : ""}`, "utf8");
  }

  async loadVault(): Promise<VaultPayload> {
    await this.ensureFiles();
    try {
      const parsed = JSON.parse(await readFile(this.vaultPath, "utf8"));
      return normalizeVault(parsed);
    } catch {
      return emptyVault();
    }
  }

  async saveVault(vault: VaultPayload): Promise<void> {
    await writeJsonAtomic(this.vaultPath, normalizeVault(vault));
  }

  async getKey(key: string): Promise<string> {
    const normalized = String(key || "").trim();
    if (!normalized) return "";
    if (isSecretKey(normalized)) {
      const vault = await this.loadVault();
      const envValue = String(process.env[normalized] || "").trim();
      if (envValue) return envValue;
      if (this.secretBackend === "onecli") {
        const ref = vault.secret_refs[normalized] || makeOneCliVaultRef(secretVaultName(normalized)).ref;
        const name = ref.startsWith("onecli://vault/") ? ref.slice("onecli://vault/".length) : secretVaultName(normalized);
        try {
          return (await oneCliVaultGet(name, this.oneCli)).trim();
        } catch {
          return String(vault.secrets[normalized] || "").trim();
        }
      }
      return String(vault.secrets[normalized] || "").trim();
    }
    const env = await this.loadEnv();
    return String(env[normalized] || process.env[normalized] || "").trim();
  }

  async setKey(key: string, value: string): Promise<void> {
    const normalized = String(key || "").trim();
    if (!normalized) return;
    const nextValue = String(value ?? "").trim();
    if (isSecretKey(normalized)) {
      const vault = await this.loadVault();
      if (nextValue) {
        if (this.secretBackend === "onecli") {
          const ref = makeOneCliVaultRef(secretVaultName(normalized));
          try {
            await oneCliVaultSet(ref.name, nextValue, this.oneCli);
            delete vault.secrets[normalized];
            vault.secret_refs[normalized] = ref.ref;
            vault.secret_sources[normalized] = "onecli";
          } catch (error) {
            if (!(error instanceof OneCliUnavailable)) throw error;
            vault.secrets[normalized] = nextValue;
            vault.secret_sources[normalized] = "local_fallback_onecli_unavailable";
            delete vault.secret_refs[normalized];
          }
        } else {
          vault.secrets[normalized] = nextValue;
          delete vault.secret_refs[normalized];
          vault.secret_sources[normalized] = "local";
        }
      } else {
        delete vault.secrets[normalized];
        delete vault.secret_refs[normalized];
        delete vault.secret_sources[normalized];
        if (this.secretBackend === "onecli") {
          try {
            await oneCliVaultDelete(secretVaultName(normalized), this.oneCli);
          } catch {
            // Clearing local metadata should still succeed if the external secret is already absent.
          }
        }
      }
      await this.saveVault(vault);
      const env = await this.loadEnv();
      if (normalized in env) {
        delete env[normalized];
        await this.writeEnv(env);
      }
      if (nextValue) process.env[normalized] = nextValue;
      else delete process.env[normalized];
      return;
    }
    const env = await this.loadEnv();
    env[normalized] = nextValue;
    await this.writeEnv(env);
    process.env[normalized] = nextValue;
  }

  async saveToVault(key: string, value: string, metadata: SecretMetadata = {}): Promise<void> {
    await this.setKey(key, value);
    const vault = await this.loadVault();
    vault.keys[key] = {
      description: metadata.description || "",
      aliases: Array.isArray(metadata.aliases) ? metadata.aliases.map(String).filter(Boolean) : [],
      last_updated: Date.now() / 1000
    };
    await this.saveVault(vault);
  }

  async getArmorerTelegramBotToken(): Promise<string> {
    const dedicated = await this.getKey(ARMORER_TELEGRAM_BOT_TOKEN_KEY);
    if (dedicated) return dedicated;
    const legacy = await this.getKey(LEGACY_TELEGRAM_BOT_TOKEN_KEY);
    if (!legacy) return "";
    const vault = await this.loadVault();
    const meta = vault.keys[LEGACY_TELEGRAM_BOT_TOKEN_KEY] || {};
    const description = String(meta.description || "").toLowerCase();
    const aliases = (meta.aliases || []).map((value) => String(value || "").toUpperCase());
    if (!description.includes("armorer telegram bot token") && !aliases.includes(ARMORER_TELEGRAM_BOT_TOKEN_KEY)) {
      const scopedValues = Object.entries(vault.secrets)
        .filter(([key, value]) => key.toUpperCase().endsWith("__TELEGRAM_BOT_TOKEN") && String(value || "").trim())
        .map(([, value]) => value);
      if (scopedValues.includes(legacy)) return "";
    }
    await this.saveToVault(ARMORER_TELEGRAM_BOT_TOKEN_KEY, legacy, {
      description: "Armorer Telegram Bot Token",
      aliases: [LEGACY_TELEGRAM_BOT_TOKEN_KEY]
    });
    return legacy;
  }

  async setArmorerTelegramBotToken(value: string): Promise<void> {
    const token = String(value || "").trim();
    if (token) {
      await this.saveToVault(ARMORER_TELEGRAM_BOT_TOKEN_KEY, token, {
        description: "Armorer Telegram Bot Token",
        aliases: [LEGACY_TELEGRAM_BOT_TOKEN_KEY]
      });
    } else {
      await this.setKey(ARMORER_TELEGRAM_BOT_TOKEN_KEY, "");
    }
  }

  vaultProvider(): "onecli" | "local" {
    return this.secretBackend;
  }
}

export async function settingsSummary(options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const store = new ArmorerConfigStore(options);
  const env = await store.loadEnv();
  const vault = await store.loadVault();
  const nonSecretKeys = new Set<string>();
  for (const key of Object.keys(env)) nonSecretKeys.add(key);
  for (const [key, value] of Object.entries(process.env)) {
    if (!value || isSecretKey(key)) continue;
    if (key.startsWith("ARMORER_") || ["MODEL_PROVIDER", "Armorer_MODEL", "ARMORER_MODEL", "OLLAMA_BASE_URL", "CUSTOM_LLM_BASE_URL", "CUSTOM_LLM_API_FORMAT"].includes(key)) {
      nonSecretKeys.add(key);
    }
  }
  const nonSecretSettings = [];
  for (const key of [...nonSecretKeys].sort()) {
    nonSecretSettings.push({
      key,
      value: await store.getKey(key),
      source: key in env ? "env_file" : "environment"
    });
  }

  const secretKeys = new Set<string>([...Object.keys(vault.secrets), ...Object.keys(vault.secret_refs)]);
  for (const [key, value] of Object.entries(process.env)) {
    if (!value || !isSecretKey(key)) continue;
    if (key.startsWith("ARMORER_") || key.endsWith("_API_KEY") || key === LEGACY_TELEGRAM_BOT_TOKEN_KEY) secretKeys.add(key);
  }
  const secretSettings = [];
  for (const key of [...secretKeys].sort()) {
    const meta = vault.keys[key] || {};
    secretSettings.push({
      key,
      configured: Boolean(await store.getKey(key)),
      source: vault.secret_sources[key] || (key in vault.secret_refs ? "onecli" : key in vault.secrets ? "local_vault" : "environment"),
      ref: vault.secret_refs[key] || "",
      description: String(meta.description || "").trim(),
      aliases: (meta.aliases || []).map((alias) => String(alias || "").trim()).filter(Boolean)
    });
  }

  const guardSettings = await loadGuardSettings(store.configDir);
  return {
    ok: true,
    config_dir: store.configDir,
    env_path: store.envPath,
    vault_path: store.vaultPath,
    vault_provider: store.vaultProvider(),
    onecli: await oneCliAuthStatus(options.oneCli),
    non_secret_settings: nonSecretSettings,
    secret_settings: secretSettings,
    guard_settings: guardSettings,
    sections: await structuredSettingsPayload(store, nonSecretSettings, secretSettings, guardSettings)
  };
}

export async function revealSecretValue(key: string, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const normalized = String(key || "").trim();
  if (!normalized) return { ok: false, message: "Secret key is required." };
  if (!isSecretKey(normalized)) return { ok: false, message: `${normalized} is not a secret setting.` };
  const store = new ArmorerConfigStore(options);
  const value = await store.getKey(normalized);
  return { ok: true, key: normalized, configured: Boolean(value), value };
}

export async function oneCliSettingsStatus(options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  return {
    ok: true,
    vault_provider: new ArmorerConfigStore(options).vaultProvider(),
    onecli: await oneCliAuthStatus(options.oneCli)
  };
}

export async function loginOneCliForArmorer(apiKey: string, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  try {
    const onecli = await oneCliAuthLogin(apiKey, options.oneCli);
    return {
      ok: true,
      message: "OneCLI is authenticated. Armorer can now store secrets and provision agent tokens through OneCLI.",
      vault_provider: new ArmorerConfigStore(options).vaultProvider(),
      onecli
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "OneCLI authentication failed.",
      vault_provider: new ArmorerConfigStore(options).vaultProvider(),
      onecli: await oneCliAuthStatus(options.oneCli)
    };
  }
}

export async function fetchProviderModels(provider: string): Promise<JsonRecord> {
  const normalized = String(provider || "").trim().toLowerCase();
  return { ok: true, provider: normalized, models: latestModels(normalized) };
}

export async function verifyLlmConnection(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const provider = String(payload.provider || "").trim().toLowerCase();
  const model = String(payload.model || "").trim();
  if (!provider) return { ok: false, message: "Choose a provider first." };
  if (!(provider in CURATED_MODELS)) {
    return { ok: false, message: `${provider} is not currently supported by the Flue-backed Armorer agent.` };
  }
  if (!model) return { ok: false, message: "Choose a model first." };
  if (!latestModels(provider).includes(model)) return { ok: false, message: `${provider}/${model} is not currently supported by Flue.` };
  const requiredKey = PROVIDER_KEY_MAP[provider] || "";
  const providedKey = String(payload.api_key || "").trim();
  const configuredKey = requiredKey ? await new ArmorerConfigStore(options).getKey(requiredKey) : "";
  if (provider === "openai-codex" && !codexAuthPresent()) {
    return {
      ok: false,
      message: "Codex uses local Codex auth. Run `codex login` so ~/.codex/auth.json exists, then retry."
    };
  }
  if (requiredKey && !providedKey && !configuredKey) {
    return { ok: false, message: `${requiredKey} is required for ${provider}.` };
  }
  return { ok: true, message: "Configuration has the required provider, model, and credential fields." };
}

export async function updateSettings(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const store = new ArmorerConfigStore(options);
  const guardSettings = await loadGuardSettings(store.configDir);
  const llm = recordValue(payload.llm);
  if (llm) {
    if ("provider" in llm) await store.setKey("MODEL_PROVIDER", String(llm.provider || "").trim().toLowerCase());
    if ("model" in llm) {
      const model = String(llm.model || "").trim();
      await store.setKey("Armorer_MODEL", model);
      await store.setKey("ARMORER_MODEL", model);
    }
    if ("ollama_base_url" in llm) await store.setKey("OLLAMA_BASE_URL", String(llm.ollama_base_url || "").trim());
    if ("custom_base_url" in llm) await store.setKey("CUSTOM_LLM_BASE_URL", String(llm.custom_base_url || "").trim());
    if ("custom_api_format" in llm) {
      const apiFormat = String(llm.custom_api_format || "openai").trim().toLowerCase();
      await store.setKey("CUSTOM_LLM_API_FORMAT", ["openai", "anthropic"].includes(apiFormat) ? apiFormat : "openai");
    }
    for (const key of LLM_SECRET_KEYS) {
      if (key in llm) await store.setKey(key, String(llm[key] || "").trim());
    }
  }

  const dailyReports = recordValue(payload.daily_reports);
  if (dailyReports) {
    if ("enabled" in dailyReports) await store.setKey("ARMORER_DAILY_REPORT_ENABLED", boolString(dailyReports.enabled));
    if ("time" in dailyReports) await store.setKey("ARMORER_DAILY_REPORT_TIME", String(dailyReports.time || "").trim());
    if ("window_hours" in dailyReports) await store.setKey("ARMORER_DAILY_REPORT_WINDOW_HOURS", String(dailyReports.window_hours || "").trim());
  }

  const telemetry = recordValue(payload.telemetry);
  if (telemetry) {
    if ("collector_enabled" in telemetry) await store.setKey("ARMORER_OTEL_COLLECTOR_ENABLED", boolString(telemetry.collector_enabled));
    if ("collector_port" in telemetry) await store.setKey("ARMORER_OTEL_COLLECTOR_PORT", String(telemetry.collector_port || "").trim());
    if ("collector_image" in telemetry) await store.setKey("ARMORER_OTEL_COLLECTOR_IMAGE", String(telemetry.collector_image || "").trim());
    if ("endpoint" in telemetry) await store.setKey("ARMORER_OTEL_ENDPOINT", String(telemetry.endpoint || "").trim());
  }

  const channels = recordValue(payload.channels);
  if (channels) await updateArmorerChannels(channels, options);

  const telegram = recordValue(payload.telegram);
  let telegramRestartRequired = false;
  if (telegram) {
    const previousEnabled = boolSetting(await store.getKey("ARMORER_GATEWAY_TELEGRAM_ENABLED"), true);
    const previousToken = await store.getArmorerTelegramBotToken();
    if ("gateway_enabled" in telegram) {
      const nextEnabled = Boolean(telegram.gateway_enabled);
      telegramRestartRequired = telegramRestartRequired || nextEnabled !== previousEnabled;
      await store.setKey("ARMORER_GATEWAY_TELEGRAM_ENABLED", boolString(nextEnabled));
    }
    if ("bot_token" in telegram) {
      const token = String(telegram.bot_token || "").trim();
      telegramRestartRequired = telegramRestartRequired || Boolean(token && token !== previousToken);
      await store.setArmorerTelegramBotToken(token);
    }
    if ("alert_chat_id" in telegram) {
      const value = String(telegram.alert_chat_id || "").trim();
      await store.setKey("TELEGRAM_ALERT_CHAT_ID", value);
      guardSettings.telegram_alert_chat_id = value;
    }
    if ("admin_chat_ids" in telegram) {
      const values = splitList(telegram.admin_chat_ids);
      await store.setKey("ARMORER_TELEGRAM_ADMIN_CHAT_IDS", values.join(","));
      guardSettings.telegram_admin_chat_ids = values;
    }
    if ("admin_user_ids" in telegram) {
      const values = splitList(telegram.admin_user_ids);
      await store.setKey("ARMORER_TELEGRAM_ADMIN_USER_IDS", values.join(","));
      guardSettings.telegram_admin_user_ids = values;
    }
    if ("allow_unconfigured_admins" in telegram) {
      const allow = Boolean(telegram.allow_unconfigured_admins);
      await store.setKey("ARMORER_TELEGRAM_ALLOW_UNCONFIGURED_ADMINS", boolString(allow));
      guardSettings.telegram_allow_unconfigured_admins = allow;
    }
  }

  const security = recordValue(payload.security);
  if (security) {
    for (const key of [
      "guard_enabled",
      "alerting_enabled",
      "proactive_security_enabled",
      "alert_confidence_threshold",
      "input_block_enabled",
      "input_block_confidence_threshold",
      "block_on_flags",
      "disabled_alert_flags",
      "input_scanners",
      "output_scanners"
    ]) {
      if (key in security) guardSettings[key] = security[key];
    }
  }
  await saveGuardSettings(store.configDir, guardSettings);
  const summary = await settingsSummary(options);
  if (telegramRestartRequired) {
    summary.message = "Telegram settings were saved. Restart the Telegram gateway for the change to take effect.";
  }
  return summary;
}

export async function syncTelegramSetup(options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const store = new ArmorerConfigStore(options);
  const token = await store.getArmorerTelegramBotToken();
  if (!token) return { ok: false, message: "Telegram bot token is not configured yet." };
  const summary = await settingsSummary(options);
  summary.message = "Telegram token is configured. Send a direct message to the bot, then add the returned chat/user IDs if routing is still missing.";
  return summary;
}

export async function syncTelegramShortcuts(options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const store = new ArmorerConfigStore(options);
  const token = await store.getArmorerTelegramBotToken();
  if (!token) return { ok: false, message: "Telegram bot token is not configured yet." };
  return {
    ...(await settingsSummary(options)),
    message: "Telegram shortcut definitions are ready; command push is handled by the Telegram gateway runtime."
  };
}

export function isSecretKey(key: string): boolean {
  const upper = String(key || "").toUpperCase();
  return upper.endsWith("_KEY") || upper.endsWith("_SECRET") || upper.endsWith("_TOKEN") || upper.includes("PASSWORD");
}

async function structuredSettingsPayload(
  store: ArmorerConfigStore,
  nonSecretSettings: JsonRecord[],
  secretSettings: JsonRecord[],
  guardSettings: JsonRecord
): Promise<JsonRecord> {
  const provider = (await store.getKey("MODEL_PROVIDER")).toLowerCase();
  const model = (await store.getKey("Armorer_MODEL")) || (await store.getKey("ARMORER_MODEL"));
  const requiredKey = PROVIDER_KEY_MAP[provider] || "";
  const modelChoices = latestModels(provider, model);
  const providerModelChoices = Object.fromEntries(
    Object.keys(CURATED_MODELS).map((name) => [name, CURATED_MODELS[name] || []])
  );
  const providerDefaultModels = Object.fromEntries(
    Object.keys(CURATED_MODELS).map((name) => [name, DEFAULT_MODELS[name] || ""])
  );
  const telegramToken = await store.getArmorerTelegramBotToken();
  const telegramShortcuts = telegramShortcutCommands();
  const codexAuthenticated = codexAuthPresent();
  return {
    llm: {
      provider,
      model,
      ollama_base_url: (await store.getKey("OLLAMA_BASE_URL")) || "",
      custom_base_url: (await store.getKey("CUSTOM_LLM_BASE_URL")) || "",
      custom_api_format: (await store.getKey("CUSTOM_LLM_API_FORMAT")) || "openai",
      required_key: requiredKey,
      credential_present: provider === "openai-codex" ? codexAuthenticated : requiredKey ? Boolean(await store.getKey(requiredKey)) : true,
      codex_auth_present: codexAuthenticated,
      model_choices: modelChoices,
      provider_model_choices: providerModelChoices,
      provider_default_models: providerDefaultModels,
      credentials: Object.fromEntries(await Promise.all(LLM_SECRET_KEYS.map(async (key) => [key, Boolean(await store.getKey(key))])))
    },
    daily_reports: {
      enabled: boolSetting(await store.getKey("ARMORER_DAILY_REPORT_ENABLED"), true),
      time: (await store.getKey("ARMORER_DAILY_REPORT_TIME")) || "09:00",
      window_hours: (await store.getKey("ARMORER_DAILY_REPORT_WINDOW_HOURS")) || "24"
    },
    telemetry: {
      collector_enabled: boolSetting(await store.getKey("ARMORER_OTEL_COLLECTOR_ENABLED"), true),
      collector_port: (await store.getKey("ARMORER_OTEL_COLLECTOR_PORT")) || "4318",
      collector_image: (await store.getKey("ARMORER_OTEL_COLLECTOR_IMAGE")) || "otel/opentelemetry-collector-contrib:0.120.0",
      endpoint: (await store.getKey("ARMORER_OTEL_ENDPOINT")) || ""
    },
    telegram: {
      gateway_enabled: boolSetting(await store.getKey("ARMORER_GATEWAY_TELEGRAM_ENABLED"), true),
      bot_token_configured: Boolean(telegramToken),
      bot_handle: "",
      bot_username: "",
      bot_name: "",
      alert_chat_id: String(guardSettings.telegram_alert_chat_id || (await store.getKey("TELEGRAM_ALERT_CHAT_ID")) || "").trim(),
      admin_chat_ids: arrayOrSplit(guardSettings.telegram_admin_chat_ids, await store.getKey("ARMORER_TELEGRAM_ADMIN_CHAT_IDS")),
      admin_user_ids: arrayOrSplit(guardSettings.telegram_admin_user_ids, await store.getKey("ARMORER_TELEGRAM_ADMIN_USER_IDS")),
      allow_unconfigured_admins: Boolean(guardSettings.telegram_allow_unconfigured_admins ?? boolSetting(await store.getKey("ARMORER_TELEGRAM_ALLOW_UNCONFIGURED_ADMINS"), false)),
      shortcut_commands: telegramShortcuts,
      shortcuts_synced: false,
      shortcuts_error: ""
    },
    channels: await armorerChannelsSummary({ configDir: store.configDir }),
    security: {
      guard_enabled: Boolean(guardSettings.guard_enabled ?? guardSettings.alerting_enabled ?? true),
      alerting_enabled: Boolean(guardSettings.alerting_enabled ?? true),
      proactive_security_enabled: Boolean(guardSettings.proactive_security_enabled ?? false),
      alert_confidence_threshold: guardSettings.alert_confidence_threshold ?? 0.0,
      input_block_enabled: Boolean(guardSettings.input_block_enabled ?? true),
      input_block_confidence_threshold: guardSettings.input_block_confidence_threshold ?? 0.85,
      block_on_flags: Array.isArray(guardSettings.block_on_flags) ? guardSettings.block_on_flags : [],
      disabled_alert_flags: Array.isArray(guardSettings.disabled_alert_flags) ? guardSettings.disabled_alert_flags : [],
      input_scanners: recordValue(guardSettings.input_scanners) || {},
      output_scanners: recordValue(guardSettings.output_scanners) || {}
    },
    advanced: {
      non_secret_settings: nonSecretSettings,
      secret_settings: secretSettings
    },
    tailscale: null
  };
}

function parseEnv(contents: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const raw of contents.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const [key, ...rest] = line.split("=");
    values[key.trim()] = rest.join("=").trim();
  }
  return values;
}

function normalizeVault(raw: unknown): VaultPayload {
  const payload = recordValue(raw) || {};
  const keysRaw = recordValue(payload.keys) || {};
  const secretsRaw = recordValue(payload.secrets) || {};
  const refsRaw = recordValue(payload.secret_refs) || {};
  const sourcesRaw = recordValue(payload.secret_sources) || {};
  const keys: Record<string, SecretMetadata> = {};
  for (const [key, value] of Object.entries(keysRaw)) {
    const meta = recordValue(value) || {};
    keys[key] = {
      description: String(meta.description || ""),
      aliases: Array.isArray(meta.aliases) ? meta.aliases.map(String) : [],
      last_updated: typeof meta.last_updated === "number" ? meta.last_updated : undefined
    };
  }
  return {
    keys,
    secrets: Object.fromEntries(Object.entries(secretsRaw).map(([key, value]) => [key, String(value ?? "")])),
    secret_refs: Object.fromEntries(Object.entries(refsRaw).map(([key, value]) => [key, String(value ?? "")])),
    secret_sources: Object.fromEntries(Object.entries(sourcesRaw).map(([key, value]) => [key, String(value ?? "")]))
  };
}

function emptyVault(): VaultPayload {
  return { keys: {}, secrets: {}, secret_refs: {}, secret_sources: {} };
}

function secretVaultName(key: string): string {
  return `armorer/${String(key || "").trim()}`;
}

async function loadGuardSettings(configDir: string): Promise<JsonRecord> {
  const path = join(configDir, "guard_settings.json");
  if (!existsSync(path)) return {};
  try {
    return recordValue(JSON.parse(await readFile(path, "utf8"))) || {};
  } catch {
    return {};
  }
}

async function saveGuardSettings(configDir: string, settings: JsonRecord): Promise<void> {
  await writeJsonAtomic(join(configDir, "guard_settings.json"), settings);
}

function latestModels(provider: string, current = ""): string[] {
  const normalized = String(provider || "").trim().toLowerCase();
  const out = [...(CURATED_MODELS[normalized] || [])];
  const defaultModel = DEFAULT_MODELS[normalized] || "";
  for (const value of [current, defaultModel]) {
    const model = String(value || "").trim();
    if (model && !out.includes(model)) out.push(model);
  }
  return out;
}

function recordValue(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function boolString(value: unknown): string {
  return Boolean(value) ? "true" : "false";
}

function boolSetting(value: unknown, defaultValue = false): boolean {
  if (value === undefined || value === null || value === "") return defaultValue;
  if (typeof value === "boolean") return value;
  return !["0", "false", "off", "no", ""].includes(String(value).trim().toLowerCase());
}

function splitList(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : String(value || "").split(/[\n,]+/);
  return [...new Set(raw.map((item) => String(item || "").trim()).filter(Boolean))];
}

function arrayOrSplit(value: unknown, fallback: string): string[] {
  if (Array.isArray(value)) return splitList(value);
  return splitList(fallback);
}

function telegramShortcutCommands(): Array<{ command: string; description: string }> {
  return [
    { command: "urls", description: "Show Armorer and agent URLs" },
    { command: "status", description: "Show Armorer and agent health" },
    { command: "help", description: "Show supported Telegram commands" }
  ];
}
