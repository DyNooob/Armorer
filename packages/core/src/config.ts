import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { armorerChannelsSummary, startArmorerChannelPairing, unpairArmorerChannel, updateArmorerChannels } from "./channels.js";
import { codexAuthStatus } from "./codex-auth.js";
import { ensureObservabilityGatewayRuntime } from "./observability.js";
import {
  armorerGuardStatus,
  defaultArmorerGuardSettings,
  loadArmorerGuardSettings,
  saveArmorerGuardSettings
} from "./guard.js";
import {
  armorerVaultConnectionsSummary,
  completeArmorerConnectionOAuth,
  deleteArmorerConnectionOAuthClient,
  deleteArmorerVaultConnection,
  grantArmorerVaultConnection,
  revokeArmorerVaultConnectionGrant,
  startArmorerConnectionOAuth,
  testArmorerVaultConnection,
  upsertArmorerConnectionOAuthClient,
  upsertArmorerConnectionToken
} from "./connections.js";
import { resolveArmorerConfigDir, writeJsonAtomic } from "./storage.js";
import { readRegistry, writeRegistry } from "./registry.js";
import { ArmorerVaultStore, armorerGatewayBinaryPath, armorerVaultCustomSecretKey } from "./vault.js";

type JsonRecord = Record<string, unknown>;
type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
) => Promise<{
  ok: boolean;
  status: number;
  statusText?: string;
  text: () => Promise<string>;
}>;

const execFileAsync = promisify(execFile);

export interface ArmorerConfigStoreOptions {
  configDir?: string;
  secretBackend?: "armorer" | "local";
}

interface VerifyLlmConnectionOptions extends ArmorerConfigStoreOptions {
  fetch?: FetchLike;
  live?: boolean;
  timeoutMs?: number;
}

interface UpdateSettingsOptions extends VerifyLlmConnectionOptions {
  skipLlmValidation?: boolean;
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
export const ARMORER_RECOVERY_ENABLED_KEY = "ARMORER_RECOVERY_ENABLED";
export const TELEGRAM_TOKEN_ALREADY_OWNED = "telegram_token_already_owned";

export type TelegramTokenOwnerType = "armorer" | "installed_agent";

export interface TelegramTokenOwner {
  owner_type: TelegramTokenOwnerType;
  owner_alias: string;
  secret_key?: string;
}

export interface TelegramTokenConflict extends JsonRecord {
  ok: false;
  conflict: typeof TELEGRAM_TOKEN_ALREADY_OWNED;
  owner_type: TelegramTokenOwnerType;
  owner_alias: string;
  message: string;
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

export const DEFAULT_MODELS: Record<string, string> = {
  "openai-codex": "gpt-5.5",
  openai: "gpt-5.5",
  anthropic: "claude-sonnet-4-6",
  gemini: "gemini-2.5-flash",
  openrouter: "openai/gpt-5.5",
  groq: "llama-3.3-70b-versatile",
  xai: "grok-4",
  mistral: "mistral-large-latest",
  cerebras: "llama3.1-8b",
  minimax: "MiniMax-M3",
  xiaomi: "mimo-v2-flash"
};

export const CURATED_MODELS: Record<string, string[]> = {
  "openai-codex": ["gpt-5.5", "gpt-5.4", "gpt-5.4-mini"],
  openai: ["gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5", "gpt-4.1"],
  anthropic: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"],
  gemini: ["gemini-3.1-pro-preview", "gemini-3-flash-preview", "gemini-2.5-pro", "gemini-2.5-flash"],
  openrouter: ["openai/gpt-5.5", "openai/gpt-5.4", "openai/gpt-5.4-mini", "google/gemini-2.5-pro"],
  groq: ["llama-3.3-70b-versatile", "openai/gpt-oss-120b", "qwen/qwen3-32b"],
  xai: ["grok-4", "grok-3", "grok-3-fast", "grok-3-mini"],
  mistral: ["mistral-large-latest", "mistral-medium-latest", "codestral-latest", "ministral-8b-latest"],
  cerebras: ["llama3.1-8b"],
  minimax: ["MiniMax-M3", "MiniMax-M2.7"],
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

const OPENAI_COMPATIBLE_VALIDATION_BASE_URLS: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  groq: "https://api.groq.com/openai/v1",
  xai: "https://api.x.ai/v1",
  mistral: "https://api.mistral.ai/v1",
  cerebras: "https://api.cerebras.ai/v1",
  xiaomi: "https://api.mini-max.chat/v1"
};

const envWriteLocks = new Map<string, Promise<void>>();

export class ArmorerConfigStore {
  readonly configDir: string;
  readonly envPath: string;
  readonly vaultPath: string;
  readonly armorerVault: ArmorerVaultStore;
  private readonly secretBackend: "armorer" | "local";

  constructor(options: ArmorerConfigStoreOptions = {}) {
    this.configDir = resolveArmorerConfigDir(options.configDir);
    this.envPath = join(this.configDir, ".env");
    this.vaultPath = join(this.configDir, "vault.json");
    this.armorerVault = new ArmorerVaultStore({ configDir: this.configDir });
    const configuredBackend = String(process.env.ARMORER_SECRET_BACKEND || "armorer").trim().toLowerCase();
    this.secretBackend = options.secretBackend || (configuredBackend === "local" ? "local" : "armorer");
  }

  async ensureFiles(): Promise<void> {
    await mkdir(this.configDir, { recursive: true, mode: 0o700 });
    if (!existsSync(this.envPath)) await writeFile(this.envPath, "# Armorer Configuration\n", "utf8");
    if (!existsSync(this.vaultPath)) await writeJsonAtomic(this.vaultPath, emptyVault());
    await this.armorerVault.ensureFiles();
    await this.ensureDefaultModelSettings();
  }

  private async ensureDefaultModelSettings(): Promise<void> {
    const env = parseEnv(await readFile(this.envPath, "utf8"));
    let changed = false;
    if (!env.MODEL_PROVIDER && !process.env.MODEL_PROVIDER) {
      env.MODEL_PROVIDER = "openai-codex";
      changed = true;
    }
    const provider = canonicalProvider(env.MODEL_PROVIDER || process.env.MODEL_PROVIDER || "openai-codex");
    const defaultModel = DEFAULT_MODELS[provider] || DEFAULT_MODELS["openai-codex"];
    if (!env.Armorer_MODEL && !env.ARMORER_MODEL && !process.env.Armorer_MODEL && !process.env.ARMORER_MODEL) {
      env.Armorer_MODEL = defaultModel;
      env.ARMORER_MODEL = defaultModel;
      changed = true;
    }
    if (!env[ARMORER_RECOVERY_ENABLED_KEY] && process.env[ARMORER_RECOVERY_ENABLED_KEY] === undefined) {
      env[ARMORER_RECOVERY_ENABLED_KEY] = "1";
      changed = true;
    }
    if (changed) await writeEnvFile(this.envPath, env);
  }

  async loadEnv(): Promise<Record<string, string>> {
    await this.ensureFiles();
    return parseEnv(await readFile(this.envPath, "utf8"));
  }

  async writeEnv(values: Record<string, string>): Promise<void> {
    await this.ensureFiles();
    const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`);
    await writeTextAtomic(this.envPath, `${lines.join("\n")}${lines.length ? "\n" : ""}`);
  }

  async updateEnv(mutator: (env: Record<string, string>) => void | Promise<void>): Promise<Record<string, string>> {
    return withEnvWriteLock(this.envPath, async () => {
      const env = await this.loadEnv();
      await mutator(env);
      await this.writeEnv(env);
      return env;
    });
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
      if (this.secretBackend === "armorer") {
        const armorerValue = await this.armorerVault.getSecret(normalized);
        if (armorerValue) return armorerValue;
        return String(vault.secrets[normalized] || "").trim();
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
        if (this.secretBackend === "armorer") {
          await this.armorerVault.setSecret({
            key: normalized,
            value: nextValue,
            type: normalized.startsWith("ARMORER_TELEGRAM_") || normalized === ARMORER_TELEGRAM_BOT_TOKEN_KEY ? "channel_credential" : "secret",
            label: normalized
          });
          delete vault.secrets[normalized];
          delete vault.secret_refs[normalized];
          vault.secret_sources[normalized] = "armorer_vault";
        } else {
          vault.secrets[normalized] = nextValue;
          delete vault.secret_refs[normalized];
          vault.secret_sources[normalized] = "local";
        }
      } else {
        if (this.secretBackend === "armorer") await this.armorerVault.deleteSecret(normalized);
        delete vault.secrets[normalized];
        delete vault.secret_refs[normalized];
        delete vault.secret_sources[normalized];
      }
      await this.saveVault(vault);
      await this.updateEnv((env) => {
        if (normalized in env) delete env[normalized];
      });
      if (nextValue) process.env[normalized] = nextValue;
      else delete process.env[normalized];
      return;
    }
    await this.updateEnv((env) => {
      env[normalized] = nextValue;
    });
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
    if (this.secretBackend === "armorer" && value) {
      await this.armorerVault.setSecret({
        key,
        value,
        label: metadata.description || key,
        description: metadata.description || "",
        aliases: metadata.aliases || [],
        type: key === ARMORER_TELEGRAM_BOT_TOKEN_KEY ? "channel_credential" : "secret"
      });
    }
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

  vaultProvider(): "armorer" | "local" {
    return this.secretBackend;
  }
}

export async function findTelegramTokenOwnerConflict(
  token: string,
  intendedOwner: TelegramTokenOwner,
  options: ArmorerConfigStoreOptions = {}
): Promise<TelegramTokenConflict | null> {
  const candidate = String(token || "").trim();
  if (!candidate) return null;
  const store = new ArmorerConfigStore(options);
  const owners = await listTelegramTokenOwners(store);
  const conflict = owners.find((owner) => {
    const sameOwner = owner.owner_type === intendedOwner.owner_type && owner.owner_alias === intendedOwner.owner_alias;
    return !sameOwner && owner.token === candidate;
  });
  if (!conflict) return null;
  const ownerName = conflict.owner_type === "armorer" ? "Armorer" : `agent '${conflict.owner_alias}'`;
  return {
    ok: false,
    conflict: TELEGRAM_TOKEN_ALREADY_OWNED,
    owner_type: conflict.owner_type,
    owner_alias: conflict.owner_alias,
    message: `Telegram bot tokens cannot be shared between runtimes. This token is already owned by ${ownerName}. Create a dedicated BotFather bot for each Armorer or agent runtime.`
  };
}

async function listTelegramTokenOwners(store: ArmorerConfigStore): Promise<Array<TelegramTokenOwner & { token: string }>> {
  const owners: Array<TelegramTokenOwner & { token: string }> = [];
  const armorerToken = await store.getArmorerTelegramBotToken();
  if (armorerToken) {
    owners.push({
      owner_type: "armorer",
      owner_alias: "armorer",
      secret_key: ARMORER_TELEGRAM_BOT_TOKEN_KEY,
      token: armorerToken
    });
  }
  const registry = await readRegistry(store.configDir);
  for (const entry of Object.values(registry)) {
    const secretKeys = recordValue(recordValue(entry.armorer_vault)?.secret_keys) || {};
    const secretKey = String(secretKeys.TELEGRAM_BOT_TOKEN || "").trim();
    if (!secretKey) continue;
    const value = await store.getKey(secretKey);
    if (!value) continue;
    owners.push({
      owner_type: "installed_agent",
      owner_alias: String(entry.name || ""),
      secret_key: secretKey,
      token: value
    });
  }
  return owners;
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

  const armorerSecrets = await store.armorerVault.listSecrets();
  const secretKeys = new Set<string>([
    ...Object.keys(vault.secrets),
    ...Object.keys(vault.secret_refs),
    ...armorerSecrets.map((secret) => String(secret.key || "")).filter(Boolean)
  ]);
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
      source: vault.secret_sources[key] || (armorerSecrets.some((secret) => secret.key === key) ? "armorer_vault" : key in vault.secrets ? "local_vault" : "environment"),
      ref: vault.secret_refs[key] || "",
      description: String(meta.description || "").trim(),
      aliases: (meta.aliases || []).map((alias) => String(alias || "").trim()).filter(Boolean)
    });
  }

  const guardSettings = await loadArmorerGuardSettings(store.configDir);
  const armorerVault = await store.armorerVault.summary();
  return {
    ok: true,
    config_dir: store.configDir,
    env_path: store.envPath,
    vault_path: store.armorerVault.vaultPath,
    vault_provider: store.vaultProvider(),
    vault: armorerVault,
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

export async function fetchProviderModels(provider: string): Promise<JsonRecord> {
  const normalized = canonicalProvider(provider);
  return { ok: true, provider: normalized, models: latestModels(normalized) };
}

export async function verifyLlmConnection(payload: JsonRecord, options: VerifyLlmConnectionOptions = {}): Promise<JsonRecord> {
  const provider = canonicalProvider(payload.provider);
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
  const apiKey = providedKey || configuredKey;
  const codexStatus = provider === "openai-codex" ? codexAuthStatus() : null;
  if (provider === "openai-codex" && !codexStatus?.usable) {
    return {
      ok: false,
      message: codexStatus?.reason || "Codex uses local Codex auth. Run `codex login` so ~/.codex/auth.json exists, then retry.",
      codex_auth: codexStatus
    };
  }
  if (requiredKey && !apiKey) {
    return { ok: false, message: `${requiredKey} is required for ${provider}.` };
  }
  if (shouldLiveValidateProvider(provider, options.live)) {
    const live = await liveValidateLlmProvider({
      provider,
      model,
      apiKey,
      fetch: options.fetch,
      timeoutMs: options.timeoutMs,
      customBaseUrl: String(payload.custom_base_url || "").trim(),
      customApiFormat: String(payload.custom_api_format || "").trim()
    });
    if (!live.ok) return live;
    return {
      ok: true,
      provider,
      model,
      validated: true,
      live: true,
      message: live.message || `${provider}/${model} validated successfully.`
    };
  }
  return {
    ok: true,
    provider,
    model,
    validated: provider === "openai-codex",
    live: false,
    message: "Configuration has the required provider, model, and credential fields."
  };
}

export async function armorerGatewayHealth(configDir?: string): Promise<JsonRecord> {
  const binaryPath = armorerGatewayBinaryPath();
  if (!existsSync(binaryPath)) {
    return {
      ready: false,
      status: "missing",
      mode: "armorer-gateway",
      path: binaryPath,
      message: "Rust Armorer gateway binary is missing. Run `cargo build -p armorer-gateway`."
    };
  }
  try {
    const { stdout } = await execFileAsync(binaryPath, ["health"], {
      env: {
        ...process.env,
        ARMORER_CONFIG_DIR: configDir || resolveArmorerConfigDir()
      },
      timeout: 5000
    });
    const payload = recordValue(JSON.parse(stdout.trim())) || {};
    const ok = Boolean(payload.ok && payload.service === "armorer-gateway");
    return {
      ready: ok,
      status: ok ? "healthy" : "unhealthy",
      mode: "armorer-gateway",
      path: binaryPath,
      health: payload,
      message: ok ? "Rust Armorer gateway health check passed." : "Rust Armorer gateway health check failed."
    };
  } catch (error) {
    return {
      ready: false,
      status: "error",
      mode: "armorer-gateway",
      path: binaryPath,
      message: error instanceof Error ? error.message : "Rust Armorer gateway health check failed."
    };
  }
}

async function installedAgentVaultCredentialsSummary(options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const store = new ArmorerConfigStore(options);
  const registry = await readRegistry(store.configDir);
  const agents: JsonRecord[] = [];
  const flat: JsonRecord[] = [];
  let configuredCount = 0;

  for (const [alias, entry] of Object.entries(registry).sort(([left], [right]) => left.localeCompare(right))) {
    const secretKeys = recordValue(recordValue(entry.armorer_vault)?.secret_keys) || {};
    const credentials: JsonRecord[] = [];
    for (const [envKey, vaultKeyValue] of Object.entries(secretKeys).sort(([left], [right]) => left.localeCompare(right))) {
      const vaultKey = String(vaultKeyValue || "").trim();
      if (!vaultKey) continue;
      const configured = Boolean(await store.getKey(vaultKey));
      if (configured) configuredCount += 1;
      const service = inferInstalledAgentCredentialService(envKey);
      const credential: JsonRecord = {
        env_key: envKey,
        vault_key: vaultKey,
        configured,
        service,
        description: `${service} credential stored for ${alias}`
      };
      credentials.push(credential);
      flat.push({
        agent_alias: alias,
        agent_id: String(entry.agent_id || ""),
        ...credential
      });
    }
    if (credentials.length) {
      agents.push({
        alias,
        agent_id: String(entry.agent_id || ""),
        name: String(entry.name || alias),
        credentials
      });
    }
  }

  return {
    count: flat.length,
    configured_count: configuredCount,
    agents_with_credentials: agents.length,
    agents,
    credentials: flat,
    note: "Agent-scoped Vault credentials are not counted as custom secrets, connected accounts, or connection grants."
  };
}

function inferInstalledAgentCredentialService(envKey: string): string {
  const normalized = String(envKey || "").trim().toUpperCase();
  if (normalized.startsWith("REDDIT_")) return "reddit";
  if (normalized.startsWith("TELEGRAM_")) return "telegram";
  if (normalized.includes("ANTHROPIC") || normalized.includes("CLAUDE")) return "anthropic";
  if (normalized.includes("OPENAI") || normalized.includes("CODEX")) return "openai";
  if (normalized.includes("GEMINI") || normalized.includes("GOOGLE")) return "google";
  const first = normalized.split("_").find(Boolean);
  return first ? first.toLowerCase() : "unknown";
}

export async function armorerVaultSummary(options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const summary = await settingsSummary(options);
  const sections = recordValue(summary.sections) || {};
  const installedAgentCredentials = await installedAgentVaultCredentialsSummary(options);
  return {
    ok: true,
    brand: "Armorer Vault",
    config_dir: summary.config_dir,
    vault_path: summary.vault_path,
    vault_provider: summary.vault_provider,
    vault: summary.vault,
    connections: await armorerVaultConnectionsSummary(options),
    installed_agent_credentials: installedAgentCredentials,
    llm: sections.llm || {},
    channels: sections.channels || {},
    telegram: sections.telegram || {},
    runtime: await armorerVaultRuntimeSummary(options)
  };
}

export async function armorerVaultRuntimeSummary(options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const store = new ArmorerConfigStore(options);
  const provider = canonicalProvider(await store.getKey("MODEL_PROVIDER"));
  const requiredKey = PROVIDER_KEY_MAP[provider] || "";
  const codexStatus = provider === "openai-codex" ? codexAuthStatus() : null;
  const modelReady = provider === "openai-codex"
    ? Boolean(codexStatus?.usable)
    : Boolean(provider && (!requiredKey || await store.getKey(requiredKey)));
  const channels = await armorerChannelsSummary(options);
  const catalog = Array.isArray(channels.catalog) ? channels.catalog as JsonRecord[] : [];
  const telegram = catalog.find((entry) => entry.key === "telegram");
  const gateway = await armorerGatewayHealth(store.configDir);
  const runtime = await store.armorerVault.runtimeSummary({
    modelReady,
    telegramReady: Boolean(telegram?.configured && telegram?.paired),
    gateway
  });
  if (codexStatus) runtime.model = { ...(recordValue(runtime.model) || {}), codex_auth: codexStatus };
  return runtime;
}

export async function updateArmorerVaultModelCredential(payload: JsonRecord, options: VerifyLlmConnectionOptions = {}): Promise<JsonRecord> {
  const store = new ArmorerConfigStore(options);
  const provider = canonicalProvider(payload.provider);
  const model = String(payload.model || "").trim();
  if (!provider) return { ok: false, message: "Model provider is required." };
  if (!(provider in CURATED_MODELS)) return { ok: false, message: `${provider} is not currently supported by the Armorer agent.` };
  if (!model) return { ok: false, message: "Model id is required." };
  const requiredKey = PROVIDER_KEY_MAP[provider] || "";
  const apiKey = String(payload.api_key || payload.apiKey || payload.value || "").trim();
  if (requiredKey && !apiKey && !(await store.getKey(requiredKey))) {
    return { ok: false, message: `${requiredKey} is required for ${provider}.` };
  }
  const validation = await verifyLlmConnection({ ...payload, provider, model, api_key: apiKey }, options);
  if (validation.ok === false) return validation;
  const llm: JsonRecord = { provider, model };
  if (requiredKey && apiKey) llm[requiredKey] = apiKey;
  if ("ollama_base_url" in payload) llm.ollama_base_url = String(payload.ollama_base_url || "").trim();
  if ("custom_base_url" in payload) llm.custom_base_url = String(payload.custom_base_url || "").trim();
  if ("custom_api_format" in payload) llm.custom_api_format = String(payload.custom_api_format || "").trim();
  await updateSettings({ llm }, { ...options, skipLlmValidation: true });
  const [summary, collector] = await Promise.all([
    armorerVaultSummary(options),
    ensureSetupObservabilityCollector(store)
  ]);
  return { ...summary, collector };
}

export async function deleteArmorerVaultModelCredential(provider: string, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const normalized = canonicalProvider(provider);
  const requiredKey = PROVIDER_KEY_MAP[normalized] || "";
  if (!normalized || !requiredKey) return { ok: false, message: "Model provider with a stored credential is required." };
  const store = new ArmorerConfigStore(options);
  await store.setKey(requiredKey, "");
  await store.armorerVault.deleteModelCredential(normalized);
  return armorerVaultSummary(options);
}

export async function writeArmorerVaultSecret(payload: JsonRecord, options: VerifyLlmConnectionOptions = {}): Promise<JsonRecord> {
  const targetType = String(payload.target_type || payload.targetType || "").trim().toLowerCase();
  const value = String(payload.value || "").trim();
  if (!targetType) return { ok: false, message: "Vault target_type is required." };
  if (!value) return { ok: false, message: "Secret value is required." };

  if (targetType === "manager_model") {
    const result = await updateArmorerVaultModelCredential({
      ...payload,
      api_key: value,
      value
    }, options);
    return {
      ok: result.ok !== false,
      target_type: "manager_model",
      provider: canonicalProvider(payload.provider),
      model: String(payload.model || "").trim(),
      credential_present: result.ok !== false,
      secrets_exposed: false,
      summary: result
    };
  }

  if (targetType === "custom") {
    const result = await upsertArmorerVaultCustomSecret({
      ...payload,
      key: String(payload.custom_key || payload.customKey || payload.key || "").trim(),
      value
    }, options);
    return {
      ok: result.ok !== false,
      target_type: "custom",
      key: String(payload.custom_key || payload.customKey || payload.key || payload.name || "").trim(),
      credential_present: result.ok !== false,
      secrets_exposed: false,
      summary: result
    };
  }

  if (targetType !== "installed_agent") {
    return { ok: false, message: `Unsupported Vault target_type '${targetType}'.` };
  }

  const agentAlias = String(payload.agent_alias || payload.agentAlias || payload.agent || "").trim();
  const envKey = normalizeScopedVaultEnvKey(payload.env_key || payload.envKey || payload.key);
  if (!agentAlias) return { ok: false, message: "agent_alias is required for installed_agent Vault writes." };
  if (!envKey) return { ok: false, message: "env_key is required for installed_agent Vault writes." };

  const store = new ArmorerConfigStore(options);
  const registry = await readRegistry(store.configDir);
  const entry = registry[agentAlias];
  if (!entry) return { ok: false, message: `Installed agent '${agentAlias}' was not found.` };

  const vaultKey = scopedVaultSecretKey(agentAlias, envKey);
  const aliases = Array.from(new Set([
    envKey,
    ...splitList(payload.aliases),
    String(payload.service || "").trim()
  ].filter(Boolean)));
  const service = String(payload.service || "").trim().toLowerCase() || inferInstalledAgentCredentialService(envKey);
  await store.saveToVault(vaultKey, value, {
    description: String(payload.description || `${agentAlias} ${envKey}`).trim(),
    aliases
  });

  const currentVault = recordValue(entry.armorer_vault) || {};
  const secretKeys = Object.fromEntries(
    Object.entries(recordValue(currentVault.secret_keys) || {})
      .map(([key, keyValue]) => [key, String(keyValue || "").trim()])
      .filter(([, keyValue]) => keyValue)
  );
  secretKeys[envKey] = vaultKey;
  const currentState = recordValue(entry.app_config_state) || {};
  const credentialsAvailable = splitList(currentState.credentials_available);
  if (service && service !== "unknown" && !credentialsAvailable.includes(service)) credentialsAvailable.push(service);
  registry[agentAlias] = {
    ...entry,
    vault_provider: "armorer",
    armorer_vault: {
      ...currentVault,
      provider: "armorer",
      secret_keys: secretKeys,
      last_secret_write_at: new Date().toISOString()
    },
    app_config_state: {
      ...currentState,
      credentials_available: credentialsAvailable,
      last_credential_write_at: new Date().toISOString()
    }
  };
  await writeRegistry(registry, store.configDir);
  const summary = await armorerVaultSummary(options);
  return {
    ok: true,
    target_type: "installed_agent",
    agent_alias: agentAlias,
    env_key: envKey,
    vault_key: vaultKey,
    service,
    credential_present: true,
    secrets_exposed: false,
    installed_agent_credentials: recordValue(summary.installed_agent_credentials) || {}
  };
}

function scopedVaultSecretKey(scope: unknown, key: unknown): string {
  const normalizedScope = String(scope || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const normalizedKey = normalizeScopedVaultEnvKey(key);
  return `${normalizedScope || "APP"}__${normalizedKey || "SECRET"}`;
}

function normalizeScopedVaultEnvKey(value: unknown): string {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

async function ensureSetupObservabilityCollector(store: ArmorerConfigStore): Promise<JsonRecord> {
  const enabled = boolSetting(await store.getKey("ARMORER_OTEL_COLLECTOR_ENABLED"), true);
  if (!enabled) {
    return {
      ok: false,
      status: "disabled",
      message: "Observability collector autostart is disabled in telemetry settings."
    };
  }
  const runtime = await ensureObservabilityGatewayRuntime({ configDir: store.configDir });
  const endpoint = String(runtime.endpoint || "").trim();
  if (!endpoint || runtime.ok === false) {
    return {
      ok: false,
      status: String(runtime.status || "unavailable"),
      runtime,
      message: String(runtime.message || "Observability collector could not be started.")
    };
  }
  try {
    const response = await fetch(`${endpoint.replace(/\/+$/, "")}/status`, {
      cache: "no-store",
      signal: AbortSignal.timeout(1500)
    });
    const payload = recordValue(await response.json().catch(() => ({}))) || {};
    const online = Boolean(response.ok && payload.service === "armorer-gateway");
    return {
      ok: online,
      status: online ? "online" : "unhealthy",
      endpoint,
      runtime,
      health: payload,
      message: online ? "Observability collector is online." : "Observability collector started but failed its status check."
    };
  } catch (error) {
    return {
      ok: false,
      status: "unreachable",
      endpoint,
      runtime,
      message: error instanceof Error ? error.message : "Observability collector status check failed."
    };
  }
}

export async function upsertArmorerVaultCustomSecret(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const name = String(payload.name || payload.label || payload.key || "").trim();
  const key = String(payload.key || "").trim() || armorerVaultCustomSecretKey(name);
  const value = String(payload.value || "").trim();
  if (!value) return { ok: false, message: "Secret value is required." };
  const store = new ArmorerConfigStore(options);
  await store.armorerVault.setSecret({
    key,
    value,
    label: name || key,
    type: "custom_secret",
    description: String(payload.description || "").trim()
  });
  return armorerVaultSummary(options);
}

export async function deleteArmorerVaultCustomSecret(key: string, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const normalized = String(key || "").trim();
  if (!normalized) return { ok: false, message: "Secret key is required." };
  const store = new ArmorerConfigStore(options);
  await store.armorerVault.deleteSecret(normalized);
  return armorerVaultSummary(options);
}

export async function armorerVaultConnectionsPayload(options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  return armorerVaultConnectionsSummary(options);
}

export async function upsertArmorerVaultConnectionOAuthClient(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const result = await upsertArmorerConnectionOAuthClient(payload, options);
  if (result.ok === false) return result;
  return armorerVaultSummary(options);
}

export async function deleteArmorerVaultConnectionOAuthClient(provider: string, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const result = await deleteArmorerConnectionOAuthClient(provider, options);
  if (result.ok === false) return result;
  return armorerVaultSummary(options);
}

export async function startArmorerVaultConnectionOAuth(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  return startArmorerConnectionOAuth(payload, options);
}

export async function upsertArmorerVaultConnectionToken(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const result = await upsertArmorerConnectionToken(payload, options);
  if (result.ok === false) return result;
  return armorerVaultSummary(options);
}

export async function completeArmorerVaultConnectionOAuth(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  return completeArmorerConnectionOAuth(payload, options);
}

export async function testArmorerVaultConnectionById(connectionId: string, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  return testArmorerVaultConnection(connectionId, options);
}

export async function deleteArmorerVaultConnectionById(connectionId: string, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const result = await deleteArmorerVaultConnection(connectionId, options);
  if (result.ok === false) return result;
  return armorerVaultSummary(options);
}

export async function grantArmorerVaultConnectionAccess(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const result = await grantArmorerVaultConnection(payload, options);
  if (result.ok === false) return result;
  return armorerVaultSummary(options);
}

export async function revokeArmorerVaultConnectionAccess(grantId: string, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const result = await revokeArmorerVaultConnectionGrant(grantId, options);
  if (result.ok === false) return result;
  return armorerVaultSummary(options);
}

export async function updateArmorerVaultChannels(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const channels = recordValue(payload.channels) || payload;
  const telegram = recordValue(payload.telegram);
  if (telegram) {
    const updated = await updateSettings({ telegram }, options);
    if (updated.ok === false) return updated;
  }
  const channelUpdate = await updateArmorerChannels(channels, options);
  if (channelUpdate.ok === false) return channelUpdate;
  return armorerVaultSummary(options);
}

export async function startArmorerVaultTelegramPairing(options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  return startArmorerChannelPairing("telegram", options);
}

export async function unpairArmorerVaultTelegram(options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  return unpairArmorerChannel("telegram", options);
}

export async function updateSettings(payload: JsonRecord, options: UpdateSettingsOptions = {}): Promise<JsonRecord> {
  const store = new ArmorerConfigStore(options);
  const guardSettings = await loadArmorerGuardSettings(store.configDir);
  const llm = recordValue(payload.llm);
  if (llm) {
    if (!options.skipLlmValidation) {
      const validation = await validateLlmSettingsMutation(store, llm, options);
      if (validation.ok === false) return validation;
    }
    if ("provider" in llm) await store.setKey("MODEL_PROVIDER", canonicalProvider(llm.provider));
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
    const provider = canonicalProvider(("provider" in llm ? llm.provider : await store.getKey("MODEL_PROVIDER")) || "");
    const model = String(("model" in llm ? llm.model : (await store.getKey("Armorer_MODEL")) || (await store.getKey("ARMORER_MODEL"))) || "").trim();
    const requiredKey = PROVIDER_KEY_MAP[provider] || "";
    if (provider && model && requiredKey) {
      await store.armorerVault.setModelCredential({
        provider,
        model,
        secretKey: requiredKey,
        value: keyValueFromRecord(llm, requiredKey)
      });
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
  if (channels) {
    const channelUpdate = await updateArmorerChannels(channels, options);
    if (channelUpdate.ok === false) return channelUpdate;
  }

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
      const conflict = await findTelegramTokenOwnerConflict(token, { owner_type: "armorer", owner_alias: "armorer" }, options);
      if (conflict) return conflict;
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
      "output_scanners",
      "mcp_proxy_enabled",
      "binary_path"
    ]) {
      if (key in security) guardSettings[key] = security[key];
    }
  }
  await saveArmorerGuardSettings(guardSettings, store.configDir);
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
  const env = await store.loadEnv();
  const rawProvider = await store.getKey("MODEL_PROVIDER");
  const provider = canonicalProvider(rawProvider || "openai-codex");
  const model = (await store.getKey("Armorer_MODEL")) || (await store.getKey("ARMORER_MODEL"));
  const providerSource = "MODEL_PROVIDER" in env ? "env_file" : rawProvider ? "environment" : "";
  const modelSource = "Armorer_MODEL" in env || "ARMORER_MODEL" in env ? "env_file" : model ? "environment" : "";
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
  const codexStatus = codexAuthStatus();
  const codexAuthenticated = codexStatus.usable;
  const guardDefaults = defaultArmorerGuardSettings();
  const effectiveGuardSettings = { ...guardDefaults, ...guardSettings };
  const guardStatus = await armorerGuardStatus({ configDir: store.configDir }).catch((error) => ({
    ok: false,
    available: false,
    enabled: false,
    status: "error",
    binary_path: String(effectiveGuardSettings.binary_path || process.env.ARMORER_GUARD_BIN || ""),
    version: String(effectiveGuardSettings.version || ""),
    required_version: "0.2.4",
    install_source: String(effectiveGuardSettings.install_source || ""),
    last_checked_at: String(effectiveGuardSettings.last_checked_at || ""),
    last_error: error instanceof Error ? error.message : String(error),
    message: "Armorer Guard status check failed.",
    config_dir: store.configDir,
    guard_home: ""
  }));
  return {
    llm: {
      provider,
      provider_source: providerSource,
      provider_persisted: providerSource === "env_file",
      model,
      model_source: modelSource,
      model_persisted: modelSource === "env_file",
      ollama_base_url: (await store.getKey("OLLAMA_BASE_URL")) || "",
      custom_base_url: (await store.getKey("CUSTOM_LLM_BASE_URL")) || "",
      custom_api_format: (await store.getKey("CUSTOM_LLM_API_FORMAT")) || "openai",
      required_key: requiredKey,
      credential_present: Boolean(provider && model && (provider === "openai-codex" ? codexAuthenticated : requiredKey ? await store.getKey(requiredKey) : true)),
      codex_auth_present: codexStatus.present,
      codex_auth_usable: codexStatus.usable,
      codex_auth_source: codexStatus.source,
      codex_auth_status: codexStatus.usable ? "usable" : codexStatus.present ? "stale" : "missing",
      codex_auth_reason: codexStatus.reason,
      codex_auth_expires_at: codexStatus.expires_at,
      codex_login_home: String(process.env.ARMORER_CODEX_LOGIN_HOME || process.env.ARMORER_HOST_CODEX_LOGIN_HOME || "").trim(),
      codex_auth_dir: String(process.env.ARMORER_CODEX_DIR || process.env.ARMORER_HOST_CODEX_DIR || "").trim(),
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
      guard_status: guardStatus,
      guard_enabled: Boolean(effectiveGuardSettings.guard_enabled ?? effectiveGuardSettings.alerting_enabled ?? true),
      alerting_enabled: Boolean(effectiveGuardSettings.alerting_enabled ?? true),
      proactive_security_enabled: Boolean(effectiveGuardSettings.proactive_security_enabled ?? false),
      alert_confidence_threshold: effectiveGuardSettings.alert_confidence_threshold ?? 0.0,
      input_block_enabled: Boolean(effectiveGuardSettings.input_block_enabled ?? true),
      input_block_confidence_threshold: effectiveGuardSettings.input_block_confidence_threshold ?? 0.85,
      block_on_flags: Array.isArray(effectiveGuardSettings.block_on_flags) ? effectiveGuardSettings.block_on_flags : [],
      disabled_alert_flags: Array.isArray(effectiveGuardSettings.disabled_alert_flags) ? effectiveGuardSettings.disabled_alert_flags : [],
      input_scanners: recordValue(effectiveGuardSettings.input_scanners) || {},
      output_scanners: recordValue(effectiveGuardSettings.output_scanners) || {},
      mcp_proxy_enabled: Boolean(effectiveGuardSettings.mcp_proxy_enabled ?? true)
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

async function writeEnvFile(path: string, values: Record<string, string>): Promise<void> {
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`);
  await writeTextAtomic(path, `${lines.join("\n")}${lines.length ? "\n" : ""}`);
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

async function validateLlmSettingsMutation(
  store: ArmorerConfigStore,
  llm: JsonRecord,
  options: VerifyLlmConnectionOptions
): Promise<JsonRecord> {
  const provider = canonicalProvider("provider" in llm ? llm.provider : await store.getKey("MODEL_PROVIDER"));
  const model = String(
    ("model" in llm ? llm.model : (await store.getKey("Armorer_MODEL")) || (await store.getKey("ARMORER_MODEL"))) || ""
  ).trim();
  const requiredKey = PROVIDER_KEY_MAP[provider] || "";
  const apiKey = requiredKey
    ? keyValueFromRecord(llm, requiredKey) || String(llm.api_key || llm.apiKey || llm.value || "").trim()
    : "";
  return verifyLlmConnection(
    {
      ...llm,
      provider,
      model,
      api_key: apiKey,
      custom_base_url: "custom_base_url" in llm ? llm.custom_base_url : await store.getKey("CUSTOM_LLM_BASE_URL"),
      ollama_base_url: "ollama_base_url" in llm ? llm.ollama_base_url : await store.getKey("OLLAMA_BASE_URL"),
      custom_api_format: "custom_api_format" in llm ? llm.custom_api_format : await store.getKey("CUSTOM_LLM_API_FORMAT")
    },
    options
  );
}

function canonicalProvider(value: unknown): string {
  const normalized = String(value || "").trim().toLowerCase();
  return normalized === "google" ? "gemini" : normalized;
}

function latestModels(provider: string, current = ""): string[] {
  const normalized = canonicalProvider(provider);
  const out = [...(CURATED_MODELS[normalized] || [])];
  const defaultModel = DEFAULT_MODELS[normalized] || "";
  for (const value of [current, defaultModel]) {
    const model = String(value || "").trim();
    if (model && !out.includes(model)) out.push(model);
  }
  return out;
}

function shouldLiveValidateProvider(provider: string, requested?: boolean): boolean {
  if (requested === false) return false;
  if (requested === true) return provider !== "openai-codex";
  return provider === "gemini" || provider === "minimax";
}

async function liveValidateLlmProvider(input: {
  provider: string;
  model: string;
  apiKey: string;
  fetch?: FetchLike;
  timeoutMs?: number;
  customBaseUrl?: string;
  customApiFormat?: string;
}): Promise<JsonRecord> {
  const fetchImpl = input.fetch || (globalThis as typeof globalThis & { fetch?: FetchLike }).fetch;
  if (!fetchImpl) return { ok: false, provider: input.provider, model: input.model, message: "No fetch implementation is available for live validation." };
  if (input.provider === "gemini") return validateGeminiProvider(input, fetchImpl);
  if (input.provider === "minimax") return validateMinimaxProvider(input, fetchImpl);
  if (input.provider === "anthropic") return validateAnthropicProvider(input, fetchImpl);
  if (input.provider in OPENAI_COMPATIBLE_VALIDATION_BASE_URLS) return validateOpenAiCompatibleProvider(input, fetchImpl);
  return { ok: true, provider: input.provider, model: input.model, live: false, message: "Provider fields are valid." };
}

async function validateGeminiProvider(input: { provider: string; model: string; apiKey: string; timeoutMs?: number }, fetchImpl: FetchLike): Promise<JsonRecord> {
  const model = input.model.replace(/^models\//, "");
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(input.apiKey)}`;
  const response = await fetchWithTimeout(fetchImpl, url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: "ping" }] }],
      generationConfig: { maxOutputTokens: 1, temperature: 0 }
    })
  }, input.timeoutMs);
  if (!response.ok) return validationHttpError(input.provider, input.model, response);
  return { ok: true, provider: input.provider, model: input.model, message: "Gemini key and model validated." };
}

async function validateMinimaxProvider(input: { provider: string; model: string; apiKey: string; timeoutMs?: number }, fetchImpl: FetchLike): Promise<JsonRecord> {
  const response = await fetchWithTimeout(fetchImpl, "https://api.minimax.io/anthropic/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Api-Key": input.apiKey,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({
      model: input.model,
      max_tokens: 1,
      messages: [{ role: "user", content: "ping" }]
    })
  }, input.timeoutMs);
  if (!response.ok) return validationHttpError(input.provider, input.model, response);
  return { ok: true, provider: input.provider, model: input.model, message: "Minimax key and model validated." };
}

async function validateAnthropicProvider(
  input: { provider: string; model: string; apiKey: string; timeoutMs?: number; customBaseUrl?: string },
  fetchImpl: FetchLike
): Promise<JsonRecord> {
  const baseUrl = String(input.customBaseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
  const response = await fetchWithTimeout(fetchImpl, `${baseUrl}/v1/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": input.apiKey,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({
      model: input.model,
      max_tokens: 1,
      messages: [{ role: "user", content: "ping" }]
    })
  }, input.timeoutMs);
  if (!response.ok) return validationHttpError(input.provider, input.model, response);
  return { ok: true, provider: input.provider, model: input.model, message: `${input.provider}/${input.model} validated.` };
}

async function validateOpenAiCompatibleProvider(
  input: { provider: string; model: string; apiKey: string; timeoutMs?: number; customBaseUrl?: string },
  fetchImpl: FetchLike
): Promise<JsonRecord> {
  const configuredBaseUrl = OPENAI_COMPATIBLE_VALIDATION_BASE_URLS[input.provider] || "";
  const baseUrl = String(input.customBaseUrl || configuredBaseUrl).replace(/\/+$/, "");
  const response = await fetchWithTimeout(fetchImpl, `${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${input.apiKey}`
    },
    body: JSON.stringify({
      model: input.model,
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 1,
      temperature: 0
    })
  }, input.timeoutMs);
  if (!response.ok) return validationHttpError(input.provider, input.model, response);
  return { ok: true, provider: input.provider, model: input.model, message: `${input.provider}/${input.model} validated.` };
}

async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: NonNullable<Parameters<FetchLike>[1]>,
  timeoutMs = 8000
): Promise<Awaited<ReturnType<FetchLike>>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return { ok: false, status: 408, statusText: "timeout", text: async () => "" };
    }
    const message = error instanceof Error ? error.message : "Request failed";
    return { ok: false, status: 0, statusText: sanitizeValidationMessage(message), text: async () => "" };
  } finally {
    clearTimeout(timeout);
  }
}

async function validationHttpError(provider: string, model: string, response: Awaited<ReturnType<FetchLike>>): Promise<JsonRecord> {
  const status = response.status || 0;
  const statusText = sanitizeValidationMessage(response.statusText || "");
  return {
    ok: false,
    provider,
    model,
    status,
    validated: false,
    live: true,
    message: status === 408
      ? `${provider}/${model} validation timed out.`
      : `${provider}/${model} validation failed with HTTP ${status}${statusText ? ` ${statusText}` : ""}.`
  };
}

function sanitizeValidationMessage(value: string): string {
  return String(value || "")
    .replace(/AIza[0-9A-Za-z_-]+/g, "[redacted]")
    .replace(/sk-[0-9A-Za-z_-]+/g, "[redacted]")
    .slice(0, 180);
}

async function withEnvWriteLock<T>(envPath: string, fn: () => Promise<T>): Promise<T> {
  const previous = envWriteLocks.get(envPath) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolveRelease) => {
    release = resolveRelease;
  });
  const chained = previous.then(() => current, () => current);
  envWriteLocks.set(envPath, chained);
  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (envWriteLocks.get(envPath) === chained) envWriteLocks.delete(envPath);
  }
}

async function writeTextAtomic(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  await writeFile(tmp, contents, "utf8");
  await rename(tmp, path);
}

function recordValue(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function keyValueFromRecord(record: JsonRecord, key: string): string | undefined {
  return key in record ? String(record[key] || "").trim() : undefined;
}

function boolString(value: unknown): string {
  return Boolean(value) ? "true" : "false";
}

function boolSetting(value: unknown, defaultValue = false): boolean {
  if (value === undefined || value === null || value === "") return defaultValue;
  if (typeof value === "boolean") return value;
  return !["0", "false", "off", "no", ""].includes(String(value).trim().toLowerCase());
}

export function armorerRecoveryEnabled(value = process.env[ARMORER_RECOVERY_ENABLED_KEY]): boolean {
  return boolSetting(value ?? "1", true);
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
