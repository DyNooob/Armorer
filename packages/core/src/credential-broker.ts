import type { AppRegistryEntry, JsonObject } from "@armorer/shared";

import { ArmorerConfigStore, type ArmorerConfigStoreOptions } from "./config.js";
import { readRegistry, writeRegistry } from "./registry.js";

export interface CredentialCaptureField {
  name: "username" | "password";
  env_key: string;
  vault_key: string;
}

export interface CredentialCaptureResult {
  ok: true;
  agent_alias: string;
  service: string;
  fields: CredentialCaptureField[];
  safe_text: string;
  user_message: string;
}

export const ARMORER_AGENT_ASSIGNED_CREDENTIAL_ENV_KEYS = "ARMORER_AGENT_ASSIGNED_CREDENTIAL_ENV_KEYS";

interface ParsedCredentialAssignment {
  service: string;
  username: string;
  password: string;
}

export async function captureManagedCredentialAssignment(
  input: {
    agentAlias: string;
    text: string;
    source?: string;
    channel?: string;
    userId?: string;
    chatId?: string;
  } & ArmorerConfigStoreOptions
): Promise<CredentialCaptureResult | null> {
  const parsed = parseCredentialAssignment(input.text);
  if (!parsed) return null;
  const agentAlias = String(input.agentAlias || "").trim();
  if (!agentAlias) return null;
  const store = new ArmorerConfigStore(input);
  const registry = await readRegistry(store.configDir);
  const entry = registry[agentAlias];
  if (!entry) return null;
  const servicePrefix = normalizeEnvComponent(parsed.service);
  const fields = [
    { name: "username" as const, env_key: `${servicePrefix}_USERNAME`, value: parsed.username },
    { name: "password" as const, env_key: `${servicePrefix}_PASSWORD`, value: parsed.password }
  ];
  const captured: CredentialCaptureField[] = [];
  const nextSecretKeys = {
    ...(recordValue(recordValue(entry.armorer_vault)?.secret_keys) || {})
  } as Record<string, string>;
  for (const field of fields) {
    const vaultKey = `${normalizeEnvComponent(agentAlias)}__${field.env_key}${field.name === "username" ? "_SECRET" : ""}`;
    await store.saveToVault(vaultKey, field.value, {
      description: `${agentAlias} ${parsed.service} ${field.name}`,
      aliases: [field.env_key, `${parsed.service}:${field.name}`]
    });
    delete process.env[vaultKey];
    delete process.env[field.env_key];
    nextSecretKeys[field.env_key] = vaultKey;
    captured.push({ name: field.name, env_key: field.env_key, vault_key: vaultKey });
  }
  registry[agentAlias] = mergeCredentialCaptureEntry(entry, parsed.service, nextSecretKeys);
  await writeRegistry(registry, store.configDir);
  const serviceLabel = parsed.service === "login" ? "login" : parsed.service;
  return {
    ok: true,
    agent_alias: agentAlias,
    service: serviceLabel,
    fields: captured,
    safe_text: `Armorer Vault now has ${serviceLabel} credentials available for ${agentAlias}. Use the agent-scoped Vault credentials when needed; do not ask the user to resend secrets.`,
    user_message: `I stored those ${serviceLabel} credentials in Armorer Vault for ${agentAlias}. I did not forward the raw credential text to the agent.`
  };
}

export async function assignedCredentialRuntimeEnvForAgentEntry(
  entry: AppRegistryEntry,
  _options: ArmorerConfigStoreOptions = {}
): Promise<Record<string, string>> {
  const secretKeys = recordValue(recordValue(entry.armorer_vault)?.secret_keys) || {};
  const env: Record<string, string> = {};
  const metadataKeys: string[] = [];
  const services = assignedCredentialServicesForAgentEntry(entry);
  for (const service of services) {
    const prefix = normalizeEnvComponent(service);
    const hasUsername = Boolean(secretKeys[`${prefix}_USERNAME`] || secretKeys[`${prefix}_USERNAME_SECRET`]);
    const hasPassword = Boolean(secretKeys[`${prefix}_PASSWORD`]);
    if (!hasUsername && !hasPassword) continue;
    const profile = service.toLowerCase();
    const availableKey = `${prefix}_CREDENTIAL_AVAILABLE`;
    const profileKey = `${prefix}_AGENT_BROWSER_AUTH_PROFILE`;
    env[availableKey] = hasUsername && hasPassword ? "true" : "partial";
    env[profileKey] = profile;
    metadataKeys.push(availableKey, profileKey);
  }
  if (services.length) env.ARMORER_AGENT_ASSIGNED_CREDENTIAL_SERVICES = services.join(",");
  if (metadataKeys.length) {
    env[ARMORER_AGENT_ASSIGNED_CREDENTIAL_ENV_KEYS] = mergeAssignedCredentialEnvKeyList(
      "",
      metadataKeys
    );
  }
  return env;
}

export function assignedCredentialEnvKeySetForAgentEntry(entry: AppRegistryEntry): Set<string> {
  const secretKeys = recordValue(recordValue(entry.armorer_vault)?.secret_keys) || {};
  const assigned = new Set<string>();
  for (const service of assignedCredentialServicesForAgentEntry(entry)) {
    const prefix = normalizeEnvComponent(service);
    const hasAssignedPair = Boolean(secretKeys[`${prefix}_USERNAME`] || secretKeys[`${prefix}_USERNAME_SECRET`])
      && Boolean(secretKeys[`${prefix}_PASSWORD`]);
    if (!hasAssignedPair) continue;
    for (const key of Object.keys(secretKeys)) {
      if (key === `${prefix}_USERNAME` || key === `${prefix}_USERNAME_SECRET` || key === `${prefix}_PASSWORD`) {
        assigned.add(key);
      }
    }
  }
  return assigned;
}

export function assignedCredentialServicesForAgentEntry(entry: AppRegistryEntry): string[] {
  const state = recordValue(entry.app_config_state) || {};
  const services = Array.isArray(state.credentials_available)
    ? state.credentials_available.map((item) => String(item || "").trim().toLowerCase()).filter(Boolean)
    : [];
  return [...new Set(services)].sort();
}

export function rememberAssignedCredentialEnvKeys(keys: string[]): void {
  process.env[ARMORER_AGENT_ASSIGNED_CREDENTIAL_ENV_KEYS] = mergeAssignedCredentialEnvKeyList(
    process.env[ARMORER_AGENT_ASSIGNED_CREDENTIAL_ENV_KEYS] || "",
    keys
  );
}

function mergeAssignedCredentialEnvKeyList(existing: string, keys: string[]): string {
  const out = new Set<string>();
  for (const key of String(existing || "").split(",")) {
    const normalized = normalizeEnvName(key);
    if (normalized) out.add(normalized);
  }
  for (const key of keys) {
    const normalized = normalizeEnvName(key);
    if (normalized) out.add(normalized);
  }
  return [...out].sort().join(",");
}

function normalizeEnvName(value: unknown): string {
  const normalized = String(value || "").trim();
  return /^[A-Z_][A-Z0-9_]*$/.test(normalized) ? normalized : "";
}

export function parseCredentialAssignment(text: string): ParsedCredentialAssignment | null {
  const value = String(text || "").trim();
  if (!value) return null;
  if (!looksLikeIntentionalCredentialAssignment(value)) return null;
  const username = extractUsername(value);
  const password = extractPassword(value);
  if (!username || !password) return null;
  return {
    service: inferCredentialService(value),
    username,
    password
  };
}

function mergeCredentialCaptureEntry(
  entry: AppRegistryEntry,
  service: string,
  secretKeys: Record<string, string>
): AppRegistryEntry {
  const state = recordValue(entry.app_config_state) || {};
  const currentVault = recordValue(entry.armorer_vault) || {};
  const currentAvailable = Array.isArray(state.credentials_available)
    ? state.credentials_available.map(String).filter(Boolean)
    : [];
  return {
    ...entry,
    app_config_state: {
      ...state,
      credentials_available: [...new Set([...currentAvailable, service])],
      last_credential_capture_at: new Date().toISOString()
    } as JsonObject,
    vault_provider: "armorer",
    armorer_vault: {
      ...currentVault,
      provider: "armorer",
      secret_keys: secretKeys,
      last_credential_capture_at: new Date().toISOString()
    } as JsonObject
  };
}

function looksLikeIntentionalCredentialAssignment(value: string): boolean {
  return /\b(?:use|store|save|assign|add|set|login|sign\s*in|authenticate|auth)\b/i.test(value)
    && /\b(?:user(?:name)?|login)\b/i.test(value)
    && /\b(?:password|passwd|pwd|pass|pw)\b/i.test(value);
}

function extractUsername(value: string): string {
  const patterns = [
    /\b(?:use|login|sign\s*in|authenticate|auth)\s+([^\s,;'"`]+)\s+(?:for|as)\s+(?:(?:[a-z][a-z0-9_-]{2,30})\s+)?user(?:name)?\b/i,
    /\b(?:user(?:name)?|login)\b\s*[:=]\s*([^\s,;'"`]+)/i,
    /\buser(?:name)?\s+is\s+([^\s,;'"`]+)/i
  ];
  for (const pattern of patterns) {
    const match = value.match(pattern);
    if (match?.[1]) return stripCredentialPunctuation(match[1]);
  }
  return "";
}

function extractPassword(value: string): string {
  const patterns = [
    /\b(?:and\s+)?([^\s,;'"`]+)\s+as\s+(?:password|passwd|pwd|pass|pw)\b/i,
    /\b(?:password|passwd|pwd|pass|pw)\b\s*[:=]\s*([^\s,;'"`]+)/i,
    /\b(?:password|passwd|pwd|pass|pw)\s+is\s+([^\s,;'"`]+)/i
  ];
  for (const pattern of patterns) {
    const match = value.match(pattern);
    if (match?.[1]) return stripCredentialPunctuation(match[1]);
  }
  return "";
}

function inferCredentialService(value: string): string {
  const lower = value.toLowerCase();
  const known = [
    "reddit",
    "github",
    "gitlab",
    "gmail",
    "google",
    "twitter",
    "x",
    "linkedin",
    "facebook",
    "instagram",
    "slack",
    "discord"
  ];
  for (const service of known) {
    if (new RegExp(`\\b${escapeRegExp(service)}\\b`, "i").test(lower)) return service === "x" ? "x" : service;
  }
  const explicit = lower.match(/\b(?:for|to|with|on)\s+([a-z][a-z0-9_-]{2,30})\s+(?:account|login|credentials?)\b/i);
  const candidate = explicit?.[1] || "";
  if (candidate && !["username", "password", "passwd", "pwd", "pass"].includes(candidate)) return candidate;
  return "login";
}

function stripCredentialPunctuation(value: string): string {
  return String(value || "").trim().replace(/^[<([{]+|[>.,;)\]}]+$/g, "");
}

function normalizeEnvComponent(value: string): string {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "CREDENTIAL";
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
