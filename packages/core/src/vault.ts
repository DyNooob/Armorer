import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";

import { resolveArmorerConfigDir, writeJsonAtomic } from "./storage.js";

type JsonRecord = Record<string, unknown>;

interface EncryptedValue {
  alg: "aes-256-gcm";
  iv: string;
  tag: string;
  ciphertext: string;
}

interface VaultSecretRecord {
  key: string;
  label: string;
  type: "model_credential" | "channel_credential" | "connection_credential" | "custom_secret" | "secret";
  value: EncryptedValue;
  source: "armorer_vault";
  aliases: string[];
  description: string;
  created_at: string;
  updated_at: string;
}

interface VaultModelCredential {
  provider: string;
  model: string;
  secret_key: string;
  updated_at: string;
}

export interface VaultConnectionOAuthClient {
  id: string;
  provider: string;
  label: string;
  client_id: string;
  client_secret_key: string;
  redirect_uri: string;
  default_for_provider: boolean;
  created_at: string;
  updated_at: string;
}

export interface VaultConnectionAccount {
  id: string;
  provider: string;
  oauth_client_id: string;
  oauth_client_label: string;
  account_id: string;
  account_label: string;
  scopes: string[];
  capabilities: string[];
  access_token_key: string;
  refresh_token_key: string;
  expires_at: string;
  metadata: JsonRecord;
  health: JsonRecord;
  created_at: string;
  updated_at: string;
}

export interface VaultConnectionGrant {
  id: string;
  connection_id: string;
  grantee_type: "armorer_agent" | "installed_agent" | "user" | string;
  grantee_id: string;
  access: "read" | "write" | "admin" | string;
  scopes: string[];
  tools: string[];
  default_for_provider: boolean;
  created_at: string;
  updated_at: string;
}

export interface VaultConnectionOAuthState {
  state: string;
  provider: string;
  oauth_client_id: string;
  scopes: string[];
  redirect_uri: string;
  created_at: string;
  expires_at: string;
}

interface ArmorerVaultPayload {
  version: 1;
  secrets: Record<string, VaultSecretRecord>;
  model_credentials: Record<string, VaultModelCredential>;
  custom_secret_keys: string[];
  connection_oauth_clients: Record<string, VaultConnectionOAuthClient>;
  connections: Record<string, VaultConnectionAccount>;
  connection_grants: Record<string, VaultConnectionGrant>;
  oauth_states: Record<string, VaultConnectionOAuthState>;
}

export interface ArmorerVaultOptions {
  configDir?: string;
}

export interface ArmorerVaultSecretInput {
  key: string;
  value: string;
  label?: string;
  type?: VaultSecretRecord["type"];
  description?: string;
  aliases?: string[];
}

export interface ArmorerVaultModelCredentialInput {
  provider: string;
  model: string;
  secretKey: string;
  value?: string;
}

export class ArmorerVaultStore {
  readonly configDir: string;
  readonly vaultPath: string;
  readonly keyPath: string;

  constructor(options: ArmorerVaultOptions = {}) {
    this.configDir = resolveArmorerConfigDir(options.configDir);
    this.vaultPath = join(this.configDir, "armorer-vault.json");
    this.keyPath = join(this.configDir, "armorer-vault.key");
  }

  async ensureFiles(): Promise<void> {
    await mkdir(this.configDir, { recursive: true, mode: 0o700 });
    if (!existsSync(this.keyPath)) {
      await writeFile(this.keyPath, randomBytes(32).toString("base64"), { encoding: "utf8", mode: 0o600 });
      await chmod(this.keyPath, 0o600).catch(() => undefined);
    }
    if (!existsSync(this.vaultPath)) {
      await writeJsonAtomic(this.vaultPath, emptyArmorerVault());
      await chmod(this.vaultPath, 0o600).catch(() => undefined);
    }
  }

  async load(): Promise<ArmorerVaultPayload> {
    await this.ensureFiles();
    try {
      return normalizeArmorerVault(JSON.parse(await readFile(this.vaultPath, "utf8")));
    } catch {
      return emptyArmorerVault();
    }
  }

  async save(payload: ArmorerVaultPayload): Promise<void> {
    await this.ensureFiles();
    await writeJsonAtomic(this.vaultPath, normalizeArmorerVault(payload));
    await chmod(this.vaultPath, 0o600).catch(() => undefined);
  }

  async getSecret(key: string): Promise<string> {
    const normalized = normalizeSecretKey(key);
    if (!normalized) return "";
    const payload = await this.load();
    const record = payload.secrets[normalized];
    if (!record) return "";
    return decryptValue(await this.key(), record.value);
  }

  async setSecret(input: ArmorerVaultSecretInput): Promise<void> {
    const normalized = normalizeSecretKey(input.key);
    if (!normalized) throw new Error("Secret key is required.");
    const value = String(input.value ?? "").trim();
    const payload = await this.load();
    if (!value) {
      delete payload.secrets[normalized];
      payload.custom_secret_keys = payload.custom_secret_keys.filter((key) => key !== normalized);
      await this.save(payload);
      return;
    }
    const now = new Date().toISOString();
    const existing = payload.secrets[normalized];
    payload.secrets[normalized] = {
      key: normalized,
      label: String(input.label || existing?.label || normalized).trim(),
      type: input.type || existing?.type || "secret",
      value: encryptValue(await this.key(), value),
      source: "armorer_vault",
      aliases: Array.isArray(input.aliases) ? input.aliases.map(String).filter(Boolean) : existing?.aliases || [],
      description: String(input.description ?? existing?.description ?? "").trim(),
      created_at: existing?.created_at || now,
      updated_at: now
    };
    if (payload.secrets[normalized].type === "custom_secret" && !payload.custom_secret_keys.includes(normalized)) {
      payload.custom_secret_keys.push(normalized);
      payload.custom_secret_keys.sort();
    }
    await this.save(payload);
  }

  async deleteSecret(key: string): Promise<void> {
    await this.setSecret({ key, value: "" });
  }

  async deleteModelCredential(provider: string): Promise<void> {
    const normalized = String(provider || "").trim().toLowerCase();
    if (!normalized) return;
    const payload = await this.load();
    delete payload.model_credentials[normalized];
    await this.save(payload);
  }

  async setModelCredential(input: ArmorerVaultModelCredentialInput): Promise<void> {
    const provider = String(input.provider || "").trim().toLowerCase();
    const model = String(input.model || "").trim();
    const secretKey = normalizeSecretKey(input.secretKey);
    if (!provider) throw new Error("Model provider is required.");
    if (!model) throw new Error("Model id is required.");
    if (!secretKey) throw new Error("Model credential secret key is required.");
    if (input.value !== undefined && String(input.value || "").trim()) {
      await this.setSecret({
        key: secretKey,
        value: String(input.value || "").trim(),
        label: `${provider} model credential`,
        type: "model_credential",
        description: `Armorer Vault model credential for ${provider}.`
      });
    }
    const payload = await this.load();
    payload.model_credentials[provider] = {
      provider,
      model,
      secret_key: secretKey,
      updated_at: new Date().toISOString()
    };
    await this.save(payload);
  }

  async listSecrets(): Promise<JsonRecord[]> {
    const payload = await this.load();
    return Object.values(payload.secrets)
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((record) => sanitizeSecretRecord(record));
  }

  async customSecrets(): Promise<JsonRecord[]> {
    const payload = await this.load();
    return payload.custom_secret_keys
      .map((key) => payload.secrets[key])
      .filter(Boolean)
      .map((record) => sanitizeSecretRecord(record));
  }

  async summary(): Promise<JsonRecord> {
    const payload = await this.load();
    const secrets = await this.listSecrets();
    return {
      ok: true,
      brand: "Armorer Vault",
      storage: {
        healthy: await this.health(),
        path: this.vaultPath,
        key_path: this.keyPath,
        encrypted: true
      },
      model_credentials: Object.values(payload.model_credentials).sort((a, b) => a.provider.localeCompare(b.provider)),
      connections: Object.values(payload.connections).sort((a, b) => a.provider.localeCompare(b.provider) || a.account_label.localeCompare(b.account_label)).map(sanitizeConnectionRecord),
      connection_grants: Object.values(payload.connection_grants).sort((a, b) => a.grantee_id.localeCompare(b.grantee_id) || a.connection_id.localeCompare(b.connection_id)),
      oauth_clients: Object.values(payload.connection_oauth_clients).sort((a, b) => a.provider.localeCompare(b.provider)).map(sanitizeOAuthClientRecord),
      custom_secrets: await this.customSecrets(),
      secrets,
      counts: {
        secrets: secrets.length,
        model_credentials: Object.keys(payload.model_credentials).length,
        custom_secrets: payload.custom_secret_keys.length,
        connections: Object.keys(payload.connections).length,
        connection_grants: Object.keys(payload.connection_grants).length,
        oauth_clients: Object.keys(payload.connection_oauth_clients).length
      }
    };
  }

  async runtimeSummary(input: { modelReady: boolean; telegramReady: boolean; gateway?: JsonRecord }): Promise<JsonRecord> {
    const storageHealthy = await this.health();
    const gateway = recordValue(input.gateway) || {};
    const gatewayReady = Boolean(gateway.ready);
    return {
      ok: storageHealthy && input.modelReady && gatewayReady,
      brand: "Armorer Vault",
      storage: { healthy: storageHealthy, encrypted: true },
      model: { ready: input.modelReady },
      telegram: { ready: input.telegramReady },
      gateway: {
        ready: gatewayReady,
        mode: "armorer-gateway",
        status: String(gateway.status || (gatewayReady ? "healthy" : "unavailable")),
        message: String(gateway.message || ""),
        path: String(gateway.path || "")
      }
    };
  }

  private async key(): Promise<Buffer> {
    await this.ensureFiles();
    const envKey = String(process.env.ARMORER_VAULT_KEY || "").trim();
    const raw = envKey || (await readFile(this.keyPath, "utf8")).trim();
    const decoded = decodeKey(raw);
    if (decoded.length !== 32) throw new Error("Armorer Vault encryption key must decode to 32 bytes.");
    return decoded;
  }

  private async health(): Promise<boolean> {
    try {
      const probeKey = "__ARMORER_VAULT_HEALTH__";
      const payload = await this.load();
      if (!payload.secrets[probeKey]) return true;
      await this.getSecret(probeKey);
      return true;
    } catch {
      return false;
    }
  }
}

export function armorerVaultCustomSecretKey(name: string): string {
  const normalized = String(name || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!normalized) throw new Error("Custom secret name is required.");
  return `ARMORER_CUSTOM_${normalized}_SECRET`;
}

function encryptValue(key: Buffer, value: string): EncryptedValue {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64")
  };
}

function decryptValue(key: Buffer, value: EncryptedValue): string {
  const iv = Buffer.from(value.iv, "base64");
  const tag = Buffer.from(value.tag, "base64");
  const ciphertext = Buffer.from(value.ciphertext, "base64");
  if (iv.length !== 12) throw new Error("Invalid Armorer Vault IV length.");
  if (tag.length !== 16) throw new Error("Invalid Armorer Vault auth tag length.");
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

function decodeKey(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[a-f0-9]{64}$/i.test(trimmed)) return Buffer.from(trimmed, "hex");
  return Buffer.from(trimmed, "base64");
}

function normalizeSecretKey(key: string): string {
  return String(key || "").trim().toUpperCase();
}

function sanitizeSecretRecord(record: VaultSecretRecord): JsonRecord {
  return {
    key: record.key,
    label: record.label,
    type: record.type,
    source: record.source,
    configured: true,
    masked: "••••••••",
    aliases: record.aliases,
    description: record.description,
    created_at: record.created_at,
    updated_at: record.updated_at
  };
}

function sanitizeOAuthClientRecord(record: VaultConnectionOAuthClient): JsonRecord {
  return {
    id: record.id,
    provider: record.provider,
    label: record.label,
    client_id: record.client_id,
    client_secret_key: record.client_secret_key,
    redirect_uri: record.redirect_uri,
    default_for_provider: record.default_for_provider,
    configured: Boolean(record.client_id && record.client_secret_key),
    masked: "••••••••",
    created_at: record.created_at,
    updated_at: record.updated_at
  };
}

function sanitizeConnectionRecord(record: VaultConnectionAccount): JsonRecord {
  return {
    id: record.id,
    provider: record.provider,
    oauth_client_id: record.oauth_client_id,
    oauth_client_label: record.oauth_client_label,
    account_id: record.account_id,
    account_label: record.account_label,
    scopes: record.scopes,
    capabilities: record.capabilities,
    metadata: record.metadata,
    health: record.health,
    configured: true,
    token_masked: "••••••••",
    expires_at: record.expires_at,
    created_at: record.created_at,
    updated_at: record.updated_at
  };
}

function normalizeArmorerVault(raw: unknown): ArmorerVaultPayload {
  const payload = recordValue(raw) || {};
  const secretsRaw = recordValue(payload.secrets) || {};
  const secrets: Record<string, VaultSecretRecord> = {};
  for (const [key, value] of Object.entries(secretsRaw)) {
    const record = recordValue(value) || {};
    const encrypted = recordValue(record.value) || {};
    if (!encrypted.iv || !encrypted.tag || !encrypted.ciphertext) continue;
    secrets[normalizeSecretKey(key)] = {
      key: normalizeSecretKey(String(record.key || key)),
      label: String(record.label || key),
      type: normalizeSecretType(record.type),
      value: {
        alg: "aes-256-gcm",
        iv: String(encrypted.iv),
        tag: String(encrypted.tag),
        ciphertext: String(encrypted.ciphertext)
      },
      source: normalizeSource(record.source),
      aliases: Array.isArray(record.aliases) ? record.aliases.map(String).filter(Boolean) : [],
      description: String(record.description || ""),
      created_at: String(record.created_at || new Date(0).toISOString()),
      updated_at: String(record.updated_at || new Date(0).toISOString())
    };
  }
  const modelsRaw = recordValue(payload.model_credentials) || {};
  const model_credentials: Record<string, VaultModelCredential> = {};
  for (const [provider, value] of Object.entries(modelsRaw)) {
    const model = recordValue(value) || {};
    const normalizedProvider = String(model.provider || provider).trim().toLowerCase();
    if (!normalizedProvider) continue;
    model_credentials[normalizedProvider] = {
      provider: normalizedProvider,
      model: String(model.model || ""),
      secret_key: normalizeSecretKey(String(model.secret_key || "")),
      updated_at: String(model.updated_at || "")
    };
  }
  const clientsRaw = recordValue(payload.connection_oauth_clients) || {};
  const connection_oauth_clients: Record<string, VaultConnectionOAuthClient> = {};
  for (const [id, value] of Object.entries(clientsRaw)) {
    const client = recordValue(value) || {};
    const normalizedProvider = String(client.provider || id).trim().toLowerCase();
    if (!normalizedProvider) continue;
    const normalizedId = String(client.id || (String(id).includes("_") ? id : `${normalizedProvider}_default`)).trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_");
    connection_oauth_clients[normalizedId] = {
      id: normalizedId,
      provider: normalizedProvider,
      label: String(client.label || `${titleCase(normalizedProvider)} OAuth App`),
      client_id: String(client.client_id || ""),
      client_secret_key: normalizeSecretKey(String(client.client_secret_key || "")),
      redirect_uri: String(client.redirect_uri || ""),
      default_for_provider: Boolean(client.default_for_provider || normalizedId === `${normalizedProvider}_default`),
      created_at: String(client.created_at || client.updated_at || new Date(0).toISOString()),
      updated_at: String(client.updated_at || "")
    };
  }
  const connectionsRaw = recordValue(payload.connections) || {};
  const connections: Record<string, VaultConnectionAccount> = {};
  for (const [id, value] of Object.entries(connectionsRaw)) {
    const record = recordValue(value) || {};
    const normalizedId = String(record.id || id).trim();
    const provider = String(record.provider || "").trim().toLowerCase();
    if (!normalizedId || !provider) continue;
    connections[normalizedId] = {
      id: normalizedId,
      provider,
      oauth_client_id: String(record.oauth_client_id || `${provider}_default`).trim(),
      oauth_client_label: String(record.oauth_client_label || connection_oauth_clients[String(record.oauth_client_id || `${provider}_default`).trim()]?.label || `${titleCase(provider)} OAuth App`),
      account_id: String(record.account_id || ""),
      account_label: String(record.account_label || provider),
      scopes: stringArray(record.scopes),
      capabilities: stringArray(record.capabilities),
      access_token_key: normalizeSecretKey(String(record.access_token_key || "")),
      refresh_token_key: normalizeSecretKey(String(record.refresh_token_key || "")),
      expires_at: String(record.expires_at || ""),
      metadata: recordValue(record.metadata) || {},
      health: recordValue(record.health) || {},
      created_at: String(record.created_at || new Date(0).toISOString()),
      updated_at: String(record.updated_at || new Date(0).toISOString())
    };
  }
  const grantsRaw = recordValue(payload.connection_grants) || {};
  const connection_grants: Record<string, VaultConnectionGrant> = {};
  for (const [id, value] of Object.entries(grantsRaw)) {
    const grant = recordValue(value) || {};
    const normalizedId = String(grant.id || id).trim();
    const connectionId = String(grant.connection_id || "").trim();
    if (!normalizedId || !connectionId) continue;
    connection_grants[normalizedId] = {
      id: normalizedId,
      connection_id: connectionId,
      grantee_type: String(grant.grantee_type || "installed_agent"),
      grantee_id: String(grant.grantee_id || "").trim(),
      access: String(grant.access || "read"),
      scopes: stringArray(grant.scopes),
      tools: stringArray(grant.tools),
      default_for_provider: Boolean(grant.default_for_provider),
      created_at: String(grant.created_at || new Date(0).toISOString()),
      updated_at: String(grant.updated_at || new Date(0).toISOString())
    };
  }
  const statesRaw = recordValue(payload.oauth_states) || {};
  const oauth_states: Record<string, VaultConnectionOAuthState> = {};
  for (const [state, value] of Object.entries(statesRaw)) {
    const record = recordValue(value) || {};
    const normalizedState = String(record.state || state).trim();
    if (!normalizedState) continue;
    oauth_states[normalizedState] = {
      state: normalizedState,
      provider: String(record.provider || "").trim().toLowerCase(),
      oauth_client_id: String(record.oauth_client_id || "").trim(),
      scopes: stringArray(record.scopes),
      redirect_uri: String(record.redirect_uri || ""),
      created_at: String(record.created_at || new Date(0).toISOString()),
      expires_at: String(record.expires_at || "")
    };
  }
  return {
    version: 1,
    secrets,
    model_credentials,
    custom_secret_keys: Array.isArray(payload.custom_secret_keys)
      ? [...new Set(payload.custom_secret_keys.map((value) => normalizeSecretKey(String(value))).filter(Boolean))].sort()
      : Object.values(secrets).filter((record) => record.type === "custom_secret").map((record) => record.key).sort(),
    connection_oauth_clients,
    connections,
    connection_grants,
    oauth_states,
  };
}

function emptyArmorerVault(): ArmorerVaultPayload {
  return {
    version: 1,
    secrets: {},
    model_credentials: {},
    custom_secret_keys: [],
    connection_oauth_clients: {},
    connections: {},
    connection_grants: {},
    oauth_states: {}
  };
}

function normalizeSecretType(value: unknown): VaultSecretRecord["type"] {
  if (value === "model_credential" || value === "channel_credential" || value === "connection_credential" || value === "custom_secret") return value;
  return "secret";
}

function normalizeSource(value: unknown): VaultSecretRecord["source"] {
  return "armorer_vault";
}

function titleCase(value: string): string {
  return String(value || "")
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

function recordValue(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => String(entry || "").trim()).filter(Boolean);
}
