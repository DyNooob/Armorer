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
  type: "model_credential" | "channel_credential" | "custom_secret" | "secret";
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

interface ArmorerVaultPayload {
  version: 1;
  secrets: Record<string, VaultSecretRecord>;
  model_credentials: Record<string, VaultModelCredential>;
  custom_secret_keys: string[];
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
      custom_secrets: await this.customSecrets(),
      secrets,
      counts: {
        secrets: secrets.length,
        model_credentials: Object.keys(payload.model_credentials).length,
        custom_secrets: payload.custom_secret_keys.length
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
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(value.iv, "base64"));
  decipher.setAuthTag(Buffer.from(value.tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(value.ciphertext, "base64")), decipher.final()]).toString("utf8");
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
  return {
    version: 1,
    secrets,
    model_credentials,
    custom_secret_keys: Array.isArray(payload.custom_secret_keys)
      ? [...new Set(payload.custom_secret_keys.map((value) => normalizeSecretKey(String(value))).filter(Boolean))].sort()
      : Object.values(secrets).filter((record) => record.type === "custom_secret").map((record) => record.key).sort(),
  };
}

function emptyArmorerVault(): ArmorerVaultPayload {
  return { version: 1, secrets: {}, model_credentials: {}, custom_secret_keys: [] };
}

function normalizeSecretType(value: unknown): VaultSecretRecord["type"] {
  if (value === "model_credential" || value === "channel_credential" || value === "custom_secret") return value;
  return "secret";
}

function normalizeSource(value: unknown): VaultSecretRecord["source"] {
  return "armorer_vault";
}

function recordValue(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}
