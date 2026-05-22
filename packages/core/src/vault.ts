import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveArmorerConfigDir } from "./storage.js";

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
    await this.gateway("health");
  }

  async load(): Promise<ArmorerVaultPayload> {
    return await this.gateway("load") as unknown as ArmorerVaultPayload;
  }

  async save(payload: ArmorerVaultPayload): Promise<void> {
    await this.gateway("save", { payload });
  }

  async getSecret(key: string): Promise<string> {
    const result = await this.gateway("get", { key });
    return String(result.value || "");
  }

  async setSecret(input: ArmorerVaultSecretInput): Promise<void> {
    await this.gateway("set", {
      key: input.key,
      value: String(input.value ?? "").trim(),
      label: input.label || "",
      type: input.type || "",
      description: input.description || "",
      aliases: input.aliases || []
    });
  }

  async deleteSecret(key: string): Promise<void> {
    await this.gateway("delete", { key });
  }

  async deleteModelCredential(provider: string): Promise<void> {
    await this.gateway("delete-model-credential", { provider });
  }

  async setModelCredential(input: ArmorerVaultModelCredentialInput): Promise<void> {
    await this.gateway("set-model-credential", input as unknown as JsonRecord);
  }

  async listSecrets(): Promise<JsonRecord[]> {
    const summary = await this.summary();
    return Array.isArray(summary.secrets) ? summary.secrets as JsonRecord[] : [];
  }

  async customSecrets(): Promise<JsonRecord[]> {
    const summary = await this.summary();
    return Array.isArray(summary.custom_secrets) ? summary.custom_secrets as JsonRecord[] : [];
  }

  async summary(): Promise<JsonRecord> {
    return this.gateway("summary");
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

  private async health(): Promise<boolean> {
    try {
      const result = await this.gateway("health");
      return Boolean(result.ok);
    } catch {
      return false;
    }
  }

  private async gateway(operation: string, payload: JsonRecord = {}): Promise<JsonRecord> {
    return runGatewayJson(this.configDir, operation, payload);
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

export async function vaultReadRescueCredential(ref: string, options: ArmorerVaultOptions = {}): Promise<string> {
  const parsed = parseRescueCredentialRef(ref);
  const store = new ArmorerVaultStore(options);
  return store.getSecret(parsed.key);
}

function parseRescueCredentialRef(ref: string): { key: string } {
  const raw = String(ref || "").trim();
  if (!raw.startsWith("armorer-vault://")) throw new Error("Rescue credentials must use armorer-vault:// refs.");
  const path = raw.slice("armorer-vault://".length).replace(/^\/+/, "");
  const parts = path.split("/").map((part) => part.trim()).filter(Boolean);
  if (parts[0] !== "rescue" || parts.length !== 2) {
    throw new Error("Rescue credential refs must be scoped as armorer-vault://rescue/<provider>.");
  }
  const forbidden = new Set(["subagent", "subagents", "installed_agent", "installed-agent", "agent", "agents", "nanoclaw", "openclaw"]);
  if (parts.some((part) => forbidden.has(part.toLowerCase()))) {
    throw new Error("Rescue credentials cannot be scoped under a subagent or installed-agent path.");
  }
  const normalized = parts[1]
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!normalized) throw new Error("Rescue credential provider is required.");
  return { key: `ARMORER_RESCUE_${normalized}_SECRET` };
}

function repoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
}

export function armorerGatewayBinaryPath(): string {
  const configured = String(process.env.ARMORER_GATEWAY_BIN || "").trim();
  if (configured) return configured;
  const binaryName = process.platform === "win32" ? "armorer-gateway.exe" : "armorer-gateway";
  const root = repoRoot();
  const candidates = [
    join(root, "target", "debug", binaryName),
    join(root, "target", "release", binaryName),
    join("/usr/local/bin", binaryName)
  ];
  return candidates.find((candidate) => existsSync(candidate)) || candidates[0];
}

function runGatewayJson(configDir: string, operation: string, payload: JsonRecord): Promise<JsonRecord> {
  const binary = armorerGatewayBinaryPath();
  return new Promise((resolvePromise, reject) => {
    const child = spawn(binary, ["vault", operation], {
      env: {
        ...process.env,
        ARMORER_CONFIG_DIR: configDir
      },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`Armorer gateway vault ${operation} timed out.`));
    }, 15000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`Armorer gateway is required for Vault operations but could not start at ${binary}: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error((stderr || stdout || `Armorer gateway vault ${operation} failed with exit code ${code}.`).trim()));
        return;
      }
      try {
        resolvePromise(recordValue(JSON.parse(stdout.trim())) || {});
      } catch (error) {
        reject(new Error(`Armorer gateway vault ${operation} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`));
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

function recordValue(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}
