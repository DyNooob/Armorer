import { randomUUID } from "node:crypto";

import type { ArmorerConfigStoreOptions } from "./config.js";
import { ArmorerVaultStore, type VaultConnectionAccount, type VaultConnectionGrant, type VaultConnectionOAuthClient } from "./vault.js";

type JsonRecord = Record<string, unknown>;

type ConnectionManifest = {
  key: string;
  name: string;
  description: string;
  implemented: boolean;
  auth_type: "oauth_user_owned" | "api_token";
  authorization_url?: string;
  token_url?: string;
  default_scopes: string[];
  optional_scopes: string[];
  capabilities: string[];
  tools: string[];
  injection: {
    env_prefix: string;
    token_env: string;
    refresh_token_env: string;
  };
};

const GOOGLE_GMAIL_READ_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const GOOGLE_GMAIL_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
const GOOGLE_DRIVE_READ_SCOPE = "https://www.googleapis.com/auth/drive.metadata.readonly";
const GOOGLE_DRIVE_WRITE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const GOOGLE_SHEETS_READ_SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";
const GOOGLE_SHEETS_WRITE_SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const GOOGLE_CALENDAR_READ_SCOPE = "https://www.googleapis.com/auth/calendar.events.readonly";
const GOOGLE_CALENDAR_WRITE_SCOPE = "https://www.googleapis.com/auth/calendar.events";

const CONNECTION_MANIFESTS: ConnectionManifest[] = [
  {
    key: "gmail",
    name: "Gmail",
    description: "Connect a Google account for Gmail plus approved Drive, Sheets, and Calendar tools.",
    implemented: true,
    auth_type: "oauth_user_owned",
    authorization_url: "https://accounts.google.com/o/oauth2/v2/auth",
    token_url: "https://oauth2.googleapis.com/token",
    default_scopes: [GOOGLE_GMAIL_READ_SCOPE],
    optional_scopes: [
      GOOGLE_GMAIL_SEND_SCOPE,
      GOOGLE_DRIVE_READ_SCOPE,
      GOOGLE_DRIVE_WRITE_SCOPE,
      GOOGLE_SHEETS_READ_SCOPE,
      GOOGLE_SHEETS_WRITE_SCOPE,
      GOOGLE_CALENDAR_READ_SCOPE,
      GOOGLE_CALENDAR_WRITE_SCOPE
    ],
    capabilities: ["gmail.read", "gmail.send", "drive.read", "drive.write", "sheets.read", "sheets.write", "calendar.read", "calendar.write"],
    tools: [
      "gmail.search",
      "gmail.read",
      "gmail.send",
      "drive.search",
      "drive.metadata",
      "drive.export",
      "drive.create",
      "sheets.read",
      "sheets.append",
      "sheets.update",
      "calendar.list",
      "calendar.freebusy",
      "calendar.create",
      "calendar.update"
    ],
    injection: {
      env_prefix: "GMAIL",
      token_env: "GMAIL_ACCESS_TOKEN",
      refresh_token_env: "GMAIL_REFRESH_TOKEN"
    }
  },
  {
    key: "notion",
    name: "Notion",
    description: "Connect a Notion workspace with an internal integration token for page/database search, reading, and approved updates.",
    implemented: true,
    auth_type: "api_token",
    default_scopes: [],
    optional_scopes: [],
    capabilities: ["notion.read", "notion.update", "notion.insert", "notion.comment", "notion.user_info"],
    tools: ["notion.search", "notion.read", "notion.update"],
    injection: {
      env_prefix: "NOTION",
      token_env: "NOTION_ACCESS_TOKEN",
      refresh_token_env: "NOTION_REFRESH_TOKEN"
    }
  },
  ...["google-calendar", "google-drive", "slack", "github", "jira", "linear"].map((key) => ({
    key,
    name: titleCase(key),
    description: `${titleCase(key)} connections are coming soon.`,
    implemented: false,
    auth_type: "oauth_user_owned" as const,
    default_scopes: [],
    optional_scopes: [],
    capabilities: [],
    tools: [],
    injection: {
      env_prefix: key.toUpperCase().replace(/[^A-Z0-9]+/g, "_"),
      token_env: `${key.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_ACCESS_TOKEN`,
      refresh_token_env: `${key.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_REFRESH_TOKEN`
    }
  }))
];

export function armorerConnectionManifests(): JsonRecord[] {
  return CONNECTION_MANIFESTS.map((manifest) => ({ ...manifest }));
}

export async function armorerVaultConnectionsSummary(options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const store = new ArmorerVaultStore({ configDir: options.configDir });
  const payload = await store.load();
  const oauthProviders = new Set(CONNECTION_MANIFESTS.filter((manifest) => manifest.auth_type === "oauth_user_owned").map((manifest) => manifest.key));
  const clients = Object.values(payload.connection_oauth_clients).filter((client) => oauthProviders.has(client.provider));
  const connections = Object.values(payload.connections).map((connection) => sanitizeConnection(connection, Object.values(payload.connection_grants)));
  const grants = Object.values(payload.connection_grants).sort((a, b) => a.grantee_id.localeCompare(b.grantee_id));
  return {
    ok: true,
    catalog: CONNECTION_MANIFESTS.map((manifest) => {
      const providerClients = manifest.auth_type === "oauth_user_owned"
        ? clients.filter((client) => client.provider === manifest.key).sort((a, b) => Number(b.default_for_provider) - Number(a.default_for_provider) || a.label.localeCompare(b.label))
        : [];
      const oauthClient = providerClients.find((client) => client.default_for_provider) || providerClients[0];
      const providerConnections = connections.filter((connection) => connection.provider === manifest.key);
      return {
        ...manifest,
        oauth_client: oauthClient ? sanitizeOAuthClient(oauthClient) : null,
        oauth_clients: providerClients.map(sanitizeOAuthClient),
        configured: manifest.auth_type === "api_token" ? providerConnections.length > 0 : providerClients.some((client) => client.client_id && client.client_secret_key),
        connected_accounts: providerConnections,
        grants: grants.filter((grant) => providerConnections.some((connection) => connection.id === grant.connection_id))
      };
    }),
    oauth_clients: clients.map(sanitizeOAuthClient),
    connections,
    grants,
    counts: {
      oauth_clients: clients.length,
      connections: connections.length,
      grants: grants.length
    }
  };
}

export async function upsertArmorerConnectionOAuthClient(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const provider = normalizeProvider(payload.provider);
  const manifest = implementedManifest(provider);
  if (!manifest) return { ok: false, message: `${provider || "Provider"} is not supported for Vault connections yet.` };
  if (manifest.auth_type !== "oauth_user_owned") return { ok: false, message: `${manifest.name} uses token setup in Armorer.` };
  const label = String(payload.label || payload.name || `${manifest.name} OAuth App`).trim();
  const requestedId = String(payload.oauth_client_id || payload.oauthClientId || payload.id || "").trim();
  const clientId = String(payload.client_id || payload.clientId || "").trim();
  const clientSecret = String(payload.client_secret || payload.clientSecret || "").trim();
  const redirectUri = String(payload.redirect_uri || payload.redirectUri || "").trim();
  const defaultForProvider = Boolean(payload.default_for_provider ?? payload.defaultForProvider);
  if (!clientId) return { ok: false, message: "OAuth client ID is required." };
  if (!redirectUri) return { ok: false, message: "OAuth redirect URI is required." };

  const store = new ArmorerVaultStore({ configDir: options.configDir });
  const current = await store.load();
  const oauthClientId = requestedId || stableConnectionId(provider, label || clientId || "default");
  const existing = current.connection_oauth_clients[oauthClientId];
  const providerClientCount = Object.values(current.connection_oauth_clients).filter((client) => client.provider === provider).length;
  const clientSecretKey = existing?.client_secret_key || connectionSecretKey(provider, `${oauthClientId}_OAUTH_CLIENT_SECRET`);
  if (!clientSecret && !existing?.client_secret_key) return { ok: false, message: "OAuth client secret is required." };
  if (clientSecret) {
    await store.setSecret({
      key: clientSecretKey,
      value: clientSecret,
      type: "connection_credential",
      label: `${manifest.name} OAuth client secret`,
      description: `Armorer Vault connection OAuth client secret for ${manifest.name}.`
    });
  }
  const next = await store.load();
  const now = new Date().toISOString();
  if (defaultForProvider || providerClientCount === 0) {
    for (const client of Object.values(next.connection_oauth_clients)) {
      if (client.provider === provider) {
        client.default_for_provider = false;
        client.updated_at = now;
      }
    }
  }
  next.connection_oauth_clients[oauthClientId] = {
    id: oauthClientId,
    provider,
    label,
    client_id: clientId,
    client_secret_key: clientSecretKey,
    redirect_uri: redirectUri,
    default_for_provider: defaultForProvider || providerClientCount === 0 || Boolean(existing?.default_for_provider),
    created_at: existing?.created_at || now,
    updated_at: now
  };
  await store.save(next);
  return armorerVaultConnectionsSummary(options);
}

export async function deleteArmorerConnectionOAuthClient(oauthClientIdOrProvider: string, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const normalized = String(oauthClientIdOrProvider || "").trim();
  const store = new ArmorerVaultStore({ configDir: options.configDir });
  const payload = await store.load();
  const existing = payload.connection_oauth_clients[normalized] || Object.values(payload.connection_oauth_clients).find((client) => client.provider === normalizeProvider(normalized) && client.default_for_provider);
  if (!existing) return { ok: false, message: "OAuth app was not found." };
  const inUse = Object.values(payload.connections).some((connection) => connection.oauth_client_id === existing.id);
  if (inUse) return { ok: false, message: "Delete connected accounts that use this OAuth app before deleting the app." };
  if (existing?.client_secret_key) await store.deleteSecret(existing.client_secret_key);
  const next = await store.load();
  delete next.connection_oauth_clients[existing.id];
  await store.save(next);
  return armorerVaultConnectionsSummary(options);
}

export async function startArmorerConnectionOAuth(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const provider = normalizeProvider(payload.provider);
  const manifest = implementedManifest(provider);
  if (!manifest || !manifest.authorization_url) return { ok: false, message: `${provider || "Provider"} is not connectable yet.` };
  if (manifest.auth_type !== "oauth_user_owned") return { ok: false, message: `${manifest.name} uses token setup in Armorer.` };
  const store = new ArmorerVaultStore({ configDir: options.configDir });
  const vault = await store.load();
  const selectedClientId = String(payload.oauth_client_id || payload.oauthClientId || "").trim();
  const providerClients = Object.values(vault.connection_oauth_clients).filter((client) => client.provider === provider);
  const client = selectedClientId
    ? vault.connection_oauth_clients[selectedClientId]
    : providerClients.length === 1
      ? providerClients[0]
      : providerClients.find((item) => item.default_for_provider);
  if (selectedClientId && !client) return { ok: false, message: `${manifest.name} OAuth app was not found.` };
  if (!client && providerClients.length > 1) {
    return { ok: false, message: `Choose which ${manifest.name} OAuth app to use before adding an account.` };
  }
  if (!client?.client_id || !client.client_secret_key || !client.redirect_uri) {
    return { ok: false, message: `${manifest.name} OAuth app is not configured yet.` };
  }
  const scopes = requestedScopes(manifest, payload.scopes);
  const state = randomUUID();
  const now = Date.now();
  vault.oauth_states[state] = {
    state,
    provider,
    oauth_client_id: client.id,
    scopes,
    redirect_uri: client.redirect_uri,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + 10 * 60 * 1000).toISOString()
  };
  await store.save(vault);
  const url = new URL(authorizationUrlForManifest(manifest));
  url.searchParams.set("client_id", client.client_id);
  url.searchParams.set("redirect_uri", client.redirect_uri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", state);
  if (provider === "gmail") {
    url.searchParams.set("scope", scopes.join(" "));
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("include_granted_scopes", "true");
  }
  if (provider === "notion") url.searchParams.set("owner", "user");
  return {
    ok: true,
    provider,
    oauth_client_id: client.id,
    oauth_client_label: client.label,
    auth_url: url.toString(),
    state,
    redirect_uri: client.redirect_uri,
    scopes,
    message: `Open the ${manifest.name} authorization URL to connect your account.`
  };
}

export async function upsertArmorerConnectionToken(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const provider = normalizeProvider(payload.provider);
  const manifest = implementedManifest(provider);
  if (!manifest) return { ok: false, message: `${provider || "Provider"} is not supported for Vault connections yet.` };
  if (manifest.auth_type !== "api_token") return { ok: false, message: `${manifest.name} uses OAuth setup in Armorer.` };
  const token = String(payload.token || payload.access_token || payload.accessToken || "").trim();
  const label = String(payload.label || payload.name || "").trim();
  if (!token) return { ok: false, message: `${manifest.name} token is required.` };
  const store = new ArmorerVaultStore({ configDir: options.configDir });
  const account = await accountMetadata(manifest, token);
  const health = await providerHealth(manifest, token);
  if (health.ok === false) return { ok: false, message: String(health.message || `${manifest.name} token test failed.`), health };
  const accountLabel = label || account.account_label || `${manifest.name} workspace`;
  const connectionId = stableConnectionId(manifest.key, account.account_id || accountLabel);
  const accessTokenKey = connectionSecretKey(manifest.key, `${connectionId}_ACCESS_TOKEN`);
  await store.setSecret({ key: accessTokenKey, value: token, type: "connection_credential", label: `${manifest.name} integration token` });
  const next = await store.load();
  const now = new Date().toISOString();
  next.connections[connectionId] = {
    id: connectionId,
    provider: manifest.key,
    oauth_client_id: "",
    oauth_client_label: "Internal integration token",
    account_id: account.account_id || connectionId,
    account_label: accountLabel,
    scopes: [],
    capabilities: connectionCapabilities(manifest, [], account.capabilities),
    access_token_key: accessTokenKey,
    refresh_token_key: "",
    expires_at: "",
    metadata: { ...account.metadata, auth_type: "api_token" },
    health: { ...health, message: String(health.message || "Token connection is healthy.") },
    created_at: next.connections[connectionId]?.created_at || now,
    updated_at: now
  };
  await store.save(next);
  return { ok: true, connection: sanitizeConnection(next.connections[connectionId], Object.values(next.connection_grants)), connections: await armorerVaultConnectionsSummary(options) };
}

export async function completeArmorerConnectionOAuth(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const state = String(payload.state || "").trim();
  const code = String(payload.code || "").trim();
  if (!state || !code) return { ok: false, message: "OAuth callback requires code and state." };
  const store = new ArmorerVaultStore({ configDir: options.configDir });
  const vault = await store.load();
  const oauthState = vault.oauth_states[state];
  if (!oauthState) return { ok: false, message: "OAuth state was not found or has already been used." };
  delete vault.oauth_states[state];
  await store.save(vault);
  if (new Date(oauthState.expires_at).getTime() < Date.now()) return { ok: false, message: "OAuth state expired. Start the connection again." };
  const manifest = implementedManifest(oauthState.provider);
  if (!manifest?.token_url) return { ok: false, message: "OAuth provider is not implemented." };
  const selectedClient = oauthState.oauth_client_id
    ? vault.connection_oauth_clients[oauthState.oauth_client_id]
    : defaultOAuthClientForProvider(vault.connection_oauth_clients, oauthState.provider);
  if (!selectedClient) return { ok: false, message: "OAuth client configuration is missing." };
  const clientSecret = await store.getSecret(selectedClient.client_secret_key);
  const token = await exchangeOAuthCode(manifest, selectedClient, clientSecret, code, oauthState.redirect_uri);
  const account = await accountMetadata(manifest, token.access_token);
  const connectionId = oauthState.oauth_client_id
    ? stableConnectionId(manifest.key, `${selectedClient.id}-${account.account_id || account.account_label}`)
    : stableConnectionId(manifest.key, account.account_id || account.account_label);
  const accessTokenKey = connectionSecretKey(manifest.key, `${connectionId}_ACCESS_TOKEN`);
  const refreshTokenKey = connectionSecretKey(manifest.key, `${connectionId}_REFRESH_TOKEN`);
  await store.setSecret({ key: accessTokenKey, value: token.access_token, type: "connection_credential", label: `${manifest.name} access token` });
  if (token.refresh_token) {
    await store.setSecret({ key: refreshTokenKey, value: token.refresh_token, type: "connection_credential", label: `${manifest.name} refresh token` });
  }
  const next = await store.load();
  const now = new Date().toISOString();
  next.connections[connectionId] = {
    id: connectionId,
    provider: manifest.key,
    oauth_client_id: selectedClient.id,
    oauth_client_label: selectedClient.label,
    account_id: account.account_id || connectionId,
    account_label: account.account_label || `${manifest.name} account`,
    scopes: token.scopes.length ? token.scopes : oauthState.scopes,
    capabilities: connectionCapabilities(manifest, token.scopes.length ? token.scopes : oauthState.scopes, account.capabilities),
    access_token_key: accessTokenKey,
    refresh_token_key: token.refresh_token ? refreshTokenKey : "",
    expires_at: token.expires_at,
    metadata: account.metadata,
    health: { ok: true, checked_at: now, message: "OAuth connection completed." },
    created_at: next.connections[connectionId]?.created_at || now,
    updated_at: now
  };
  await store.save(next);
  return { ok: true, connection: sanitizeConnection(next.connections[connectionId], Object.values(next.connection_grants)), connections: await armorerVaultConnectionsSummary(options) };
}

export async function testArmorerVaultConnection(connectionId: string, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const store = new ArmorerVaultStore({ configDir: options.configDir });
  const payload = await store.load();
  const connection = payload.connections[String(connectionId || "").trim()];
  if (!connection) return { ok: false, message: "Connection was not found." };
  const manifest = implementedManifest(connection.provider);
  if (!manifest) return { ok: false, message: "Connection provider is not implemented." };
  const token = await connectionAccessToken(store, connection);
  const health = await providerHealth(manifest, token, connection);
  const next = await store.load();
  if (next.connections[connection.id]) {
    next.connections[connection.id].health = health;
    next.connections[connection.id].updated_at = new Date().toISOString();
    await store.save(next);
  }
  return { ok: Boolean(health.ok), connection: sanitizeConnection(next.connections[connection.id] || connection, Object.values(next.connection_grants)), health };
}

export async function deleteArmorerVaultConnection(connectionId: string, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const normalized = String(connectionId || "").trim();
  const store = new ArmorerVaultStore({ configDir: options.configDir });
  const payload = await store.load();
  const connection = payload.connections[normalized];
  if (connection) {
    if (connection.access_token_key) await store.deleteSecret(connection.access_token_key);
    if (connection.refresh_token_key) await store.deleteSecret(connection.refresh_token_key);
  }
  const next = await store.load();
  delete next.connections[normalized];
  for (const [grantId, grant] of Object.entries(next.connection_grants)) {
    if (grant.connection_id === normalized) delete next.connection_grants[grantId];
  }
  await store.save(next);
  return armorerVaultConnectionsSummary(options);
}

export async function grantArmorerVaultConnection(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const connectionId = String(payload.connection_id || payload.connectionId || "").trim();
  const granteeType = String(payload.grantee_type || payload.granteeType || "installed_agent").trim();
  const granteeId = String(payload.grantee_id || payload.granteeId || "").trim();
  const access = String(payload.access || "read").trim();
  if (!connectionId || !granteeId) return { ok: false, message: "Connection and grantee are required." };
  const store = new ArmorerVaultStore({ configDir: options.configDir });
  const vault = await store.load();
  const connection = vault.connections[connectionId];
  if (!connection) return { ok: false, message: "Connection was not found." };
  const manifest = implementedManifest(connection.provider);
  if (!manifest) return { ok: false, message: "Connection provider is not implemented." };
  const requestedTools = stringArray(payload.tools);
  const requestedScopes = stringArray(payload.scopes);
  const tools = requestedTools.length ? requestedTools.filter((tool) => manifest.tools.includes(tool)) : defaultToolsForAccess(manifest, access);
  const unavailableTool = tools.find((tool) => !connectionSupportsTool(connection, tool));
  if (unavailableTool) {
    return { ok: false, message: unavailableConnectionToolMessage(connection, unavailableTool) };
  }
  const scopes = requestedScopes.length ? requestedScopes.filter((scope) => connection.scopes.includes(scope)) : connection.scopes;
  const grantId = stableConnectionId("grant", `${connectionId}-${granteeType}-${granteeId}`);
  const existingGrant = vault.connection_grants[grantId];
  const defaultForProvider =
    Object.prototype.hasOwnProperty.call(payload, "default_for_provider") || Object.prototype.hasOwnProperty.call(payload, "defaultForProvider")
      ? Boolean(payload.default_for_provider ?? payload.defaultForProvider)
      : Boolean(existingGrant?.default_for_provider);
  const now = new Date().toISOString();
  if (defaultForProvider) {
    for (const grant of Object.values(vault.connection_grants)) {
      const otherConnection = vault.connections[grant.connection_id];
      if (grant.grantee_type === granteeType && grant.grantee_id === granteeId && otherConnection?.provider === connection.provider) {
        grant.default_for_provider = false;
        grant.updated_at = now;
      }
    }
  }
  vault.connection_grants[grantId] = {
    id: grantId,
    connection_id: connectionId,
    grantee_type: granteeType,
    grantee_id: granteeId,
    access,
    scopes,
    tools,
    default_for_provider: defaultForProvider,
    created_at: existingGrant?.created_at || now,
    updated_at: now
  };
  await store.save(vault);
  return { ok: true, grant: vault.connection_grants[grantId], connections: await armorerVaultConnectionsSummary(options) };
}

export async function revokeArmorerVaultConnectionGrant(grantId: string, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const normalized = String(grantId || "").trim();
  const store = new ArmorerVaultStore({ configDir: options.configDir });
  const vault = await store.load();
  delete vault.connection_grants[normalized];
  await store.save(vault);
  return armorerVaultConnectionsSummary(options);
}

export async function armorerConnectionRuntimeEnvForAgent(agent: string, options: ArmorerConfigStoreOptions = {}): Promise<Record<string, string>> {
  const granteeId = String(agent || "").trim();
  if (!granteeId) return {};
  const store = new ArmorerVaultStore({ configDir: options.configDir });
  const payload = await store.load();
  const grants = Object.values(payload.connection_grants).filter((grant) => grant.grantee_type === "installed_agent" && grant.grantee_id === granteeId);
  const env: Record<string, string> = {};
  const grantSummaries = [];
  const providerGrantCounts = new Map<string, number>();
  for (const grant of grants) {
    const connection = payload.connections[grant.connection_id];
    if (!connection) continue;
    providerGrantCounts.set(connection.provider, (providerGrantCounts.get(connection.provider) || 0) + 1);
  }
  for (const grant of grants) {
    const connection = payload.connections[grant.connection_id];
    const manifest = connection ? implementedManifest(connection.provider) : null;
    if (!connection || !manifest) continue;
    const accessToken = await connectionAccessToken(store, connection);
    const refreshToken = connection.refresh_token_key ? await store.getSecret(connection.refresh_token_key) : "";
    const prefix = manifest.injection.env_prefix;
    const grantEnvPrefix = `ARMORER_CONN_${envSafeId(grant.id)}`;
    env[`${grantEnvPrefix}_CONNECTION_ID`] = connection.id;
    env[`${grantEnvPrefix}_ACCESS_TOKEN`] = accessToken;
    if (refreshToken) env[`${grantEnvPrefix}_REFRESH_TOKEN`] = refreshToken;
    const isLegacyDefault = grant.default_for_provider || providerGrantCounts.get(connection.provider) === 1;
    if (isLegacyDefault) {
      env[`${prefix}_CONNECTION_ID`] = connection.id;
      env[manifest.injection.token_env] = accessToken;
      if (refreshToken) env[manifest.injection.refresh_token_env] = refreshToken;
    }
    grantSummaries.push({
      id: grant.id,
      connection_id: connection.id,
      provider: connection.provider,
      account_label: connection.account_label,
      default_for_provider: grant.default_for_provider,
      access: grant.access,
      scopes: grant.scopes,
      tools: grant.tools,
      token_env: `${grantEnvPrefix}_ACCESS_TOKEN`,
      refresh_token_env: refreshToken ? `${grantEnvPrefix}_REFRESH_TOKEN` : ""
    });
  }
  if (grantSummaries.length) env.ARMORER_CONNECTION_GRANTS = JSON.stringify(grantSummaries);
  return env;
}

export async function gmailSearchMessages(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { connection, token, grant } = await grantedConnection(payload, "gmail", "gmail.search", options);
  const query = String(payload.query || "").trim();
  const maxResults = Math.min(Math.max(Number(payload.max_results || payload.maxResults || 10) || 10, 1), 25);
  const url = googleApiUrl("/gmail/v1/users/me/messages");
  if (query) url.searchParams.set("q", query);
  url.searchParams.set("maxResults", String(maxResults));
  const response = await fetchJson(url.toString(), { headers: bearerHeaders(token) });
  return { ok: true, connection: sanitizeConnection(connection, [grant]), result: response };
}

export async function gmailReadMessage(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { connection, token, grant } = await grantedConnection(payload, "gmail", "gmail.read", options);
  const messageId = String(payload.message_id || payload.messageId || "").trim();
  if (!messageId) return { ok: false, message: "message_id is required." };
  const url = googleApiUrl(`/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}`);
  url.searchParams.set("format", "metadata");
  const response = await fetchJson(url.toString(), { headers: bearerHeaders(token) });
  return { ok: true, connection: sanitizeConnection(connection, [grant]), message: response };
}

export async function gmailSendMessage(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { connection, token, grant } = await grantedConnection(payload, "gmail", "gmail.send", options);
  if (!grant.scopes.includes(GOOGLE_GMAIL_SEND_SCOPE)) return { ok: false, message: "This grant does not include gmail.send scope." };
  const to = String(payload.to || "").trim();
  const subject = String(payload.subject || "").trim();
  const body = String(payload.body || "").trim();
  if (!to || !subject || !body) return { ok: false, message: "to, subject, and body are required." };
  const raw = Buffer.from(`To: ${to}\r\nSubject: ${subject}\r\nContent-Type: text/plain; charset=\"UTF-8\"\r\n\r\n${body}`).toString("base64url");
  const response = await fetchJson(googleApiUrl("/gmail/v1/users/me/messages/send").toString(), {
    method: "POST",
    headers: { ...bearerHeaders(token), "content-type": "application/json" },
    body: JSON.stringify({ raw })
  });
  return { ok: true, connection: sanitizeConnection(connection, [grant]), result: response };
}

export async function googleDriveSearchFiles(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { connection, token, grant } = await grantedConnection(payload, "gmail", "drive.search", options);
  const query = String(payload.query || "").trim();
  const pageSize = Math.min(Math.max(Number(payload.page_size || payload.pageSize || 10) || 10, 1), 50);
  const url = googleApiUrl("/drive/v3/files");
  if (query) url.searchParams.set("q", query);
  url.searchParams.set("pageSize", String(pageSize));
  url.searchParams.set("fields", "files(id,name,mimeType,modifiedTime,webViewLink)");
  const response = await fetchJson(url.toString(), { headers: bearerHeaders(token) });
  return { ok: true, connection: sanitizeConnection(connection, [grant]), result: response };
}

export async function googleDriveGetMetadata(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { connection, token, grant } = await grantedConnection(payload, "gmail", "drive.metadata", options);
  const fileId = requiredString(payload.file_id || payload.fileId, "file_id");
  const url = googleApiUrl(`/drive/v3/files/${encodeURIComponent(fileId)}`);
  url.searchParams.set("fields", "id,name,mimeType,modifiedTime,webViewLink");
  const response = await fetchJson(url.toString(), { headers: bearerHeaders(token) });
  return { ok: true, connection: sanitizeConnection(connection, [grant]), file: response };
}

export async function googleDriveExportFile(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { connection, token, grant } = await grantedConnection(payload, "gmail", "drive.export", options);
  const fileId = requiredString(payload.file_id || payload.fileId, "file_id");
  const mimeType = String(payload.mime_type || payload.mimeType || "text/plain").trim();
  const url = googleApiUrl(`/drive/v3/files/${encodeURIComponent(fileId)}/export`);
  url.searchParams.set("mimeType", mimeType);
  const response = await fetchJson(url.toString(), { headers: bearerHeaders(token) });
  return { ok: true, connection: sanitizeConnection(connection, [grant]), export: response };
}

export async function googleDriveCreateFile(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { connection, token, grant } = await grantedConnection(payload, "gmail", "drive.create", options);
  if (!grant.scopes.includes(GOOGLE_DRIVE_WRITE_SCOPE)) return { ok: false, message: "This grant does not include Google Drive write scope." };
  const name = requiredString(payload.name, "name");
  const mimeType = String(payload.mime_type || payload.mimeType || "text/plain").trim();
  const response = await fetchJson(googleApiUrl("/drive/v3/files").toString(), {
    method: "POST",
    headers: { ...bearerHeaders(token), "content-type": "application/json" },
    body: JSON.stringify({ name, mimeType })
  });
  return { ok: true, connection: sanitizeConnection(connection, [grant]), file: response };
}

export async function googleSheetsReadValues(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { connection, token, grant } = await grantedConnection(payload, "gmail", "sheets.read", options);
  const spreadsheetId = requiredString(payload.spreadsheet_id || payload.spreadsheetId, "spreadsheet_id");
  const range = requiredString(payload.range, "range");
  const response = await fetchJson(googleApiUrl(`/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`).toString(), { headers: bearerHeaders(token) });
  return { ok: true, connection: sanitizeConnection(connection, [grant]), values: response };
}

export async function googleSheetsAppendValues(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { connection, token, grant } = await grantedConnection(payload, "gmail", "sheets.append", options);
  if (!grant.scopes.includes(GOOGLE_SHEETS_WRITE_SCOPE)) return { ok: false, message: "This grant does not include Google Sheets write scope." };
  const spreadsheetId = requiredString(payload.spreadsheet_id || payload.spreadsheetId, "spreadsheet_id");
  const range = requiredString(payload.range, "range");
  const values = Array.isArray(payload.values) ? payload.values : [];
  const url = googleApiUrl(`/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}:append`);
  url.searchParams.set("valueInputOption", "USER_ENTERED");
  const response = await fetchJson(url.toString(), {
    method: "POST",
    headers: { ...bearerHeaders(token), "content-type": "application/json" },
    body: JSON.stringify({ values })
  });
  return { ok: true, connection: sanitizeConnection(connection, [grant]), result: response };
}

export async function googleSheetsUpdateValues(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { connection, token, grant } = await grantedConnection(payload, "gmail", "sheets.update", options);
  if (!grant.scopes.includes(GOOGLE_SHEETS_WRITE_SCOPE)) return { ok: false, message: "This grant does not include Google Sheets write scope." };
  const spreadsheetId = requiredString(payload.spreadsheet_id || payload.spreadsheetId, "spreadsheet_id");
  const range = requiredString(payload.range, "range");
  const values = Array.isArray(payload.values) ? payload.values : [];
  const url = googleApiUrl(`/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`);
  url.searchParams.set("valueInputOption", "USER_ENTERED");
  const response = await fetchJson(url.toString(), {
    method: "PUT",
    headers: { ...bearerHeaders(token), "content-type": "application/json" },
    body: JSON.stringify({ values })
  });
  return { ok: true, connection: sanitizeConnection(connection, [grant]), result: response };
}

export async function googleCalendarListEvents(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { connection, token, grant } = await grantedConnection(payload, "gmail", "calendar.list", options);
  const calendarId = String(payload.calendar_id || payload.calendarId || "primary").trim();
  const url = googleApiUrl(`/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`);
  const response = await fetchJson(url.toString(), { headers: bearerHeaders(token) });
  return { ok: true, connection: sanitizeConnection(connection, [grant]), events: response };
}

export async function googleCalendarFreebusy(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { connection, token, grant } = await grantedConnection(payload, "gmail", "calendar.freebusy", options);
  const calendarId = String(payload.calendar_id || payload.calendarId || "primary").trim();
  const response = await fetchJson(googleApiUrl("/calendar/v3/freeBusy").toString(), {
    method: "POST",
    headers: { ...bearerHeaders(token), "content-type": "application/json" },
    body: JSON.stringify({ items: [{ id: calendarId }] })
  });
  return { ok: true, connection: sanitizeConnection(connection, [grant]), freebusy: response };
}

export async function googleCalendarCreateEvent(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { connection, token, grant } = await grantedConnection(payload, "gmail", "calendar.create", options);
  if (!grant.scopes.includes(GOOGLE_CALENDAR_WRITE_SCOPE)) return { ok: false, message: "This grant does not include Google Calendar write scope." };
  const calendarId = String(payload.calendar_id || payload.calendarId || "primary").trim();
  const summary = requiredString(payload.summary, "summary");
  const response = await fetchJson(googleApiUrl(`/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`).toString(), {
    method: "POST",
    headers: { ...bearerHeaders(token), "content-type": "application/json" },
    body: JSON.stringify({ summary, start: recordValue(payload.start) || {}, end: recordValue(payload.end) || {} })
  });
  return { ok: true, connection: sanitizeConnection(connection, [grant]), event: response };
}

export async function googleCalendarUpdateEvent(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { connection, token, grant } = await grantedConnection(payload, "gmail", "calendar.update", options);
  if (!grant.scopes.includes(GOOGLE_CALENDAR_WRITE_SCOPE)) return { ok: false, message: "This grant does not include Google Calendar write scope." };
  const calendarId = String(payload.calendar_id || payload.calendarId || "primary").trim();
  const eventId = requiredString(payload.event_id || payload.eventId, "event_id");
  const response = await fetchJson(googleApiUrl(`/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`).toString(), {
    method: "PATCH",
    headers: { ...bearerHeaders(token), "content-type": "application/json" },
    body: JSON.stringify(recordValue(payload.event) || { summary: String(payload.summary || "").trim() })
  });
  return { ok: true, connection: sanitizeConnection(connection, [grant]), event: response };
}

export async function notionSearch(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { connection, token, grant } = await grantedConnection(payload, "notion", "notion.search", options);
  const query = String(payload.query || "").trim();
  const response = await fetchJson(notionApiUrl("/v1/search").toString(), {
    method: "POST",
    headers: notionHeaders(token),
    body: JSON.stringify(query ? { query, page_size: 10 } : { page_size: 10 })
  });
  return { ok: true, connection: sanitizeConnection(connection, [grant]), result: response };
}

export async function notionReadPage(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { connection, token, grant } = await grantedConnection(payload, "notion", "notion.read", options);
  const pageId = String(payload.page_id || payload.pageId || "").trim();
  if (!pageId) return { ok: false, message: "page_id is required." };
  const response = await fetchJson(notionApiUrl(`/v1/pages/${encodeURIComponent(pageId)}`).toString(), { headers: notionHeaders(token) });
  return { ok: true, connection: sanitizeConnection(connection, [grant]), page: response };
}

export async function notionUpdatePage(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { connection, token, grant } = await grantedConnection(payload, "notion", "notion.update", options);
  if (!grant.capabilities?.includes("notion.update") && !connection.capabilities.includes("notion.update")) {
    return { ok: false, message: "This connection does not advertise Notion update capability." };
  }
  const pageId = String(payload.page_id || payload.pageId || "").trim();
  const properties = recordValue(payload.properties) || {};
  if (!pageId || !Object.keys(properties).length) return { ok: false, message: "page_id and properties are required." };
  const response = await fetchJson(notionApiUrl(`/v1/pages/${encodeURIComponent(pageId)}`).toString(), {
    method: "PATCH",
    headers: notionHeaders(token),
    body: JSON.stringify({ properties })
  });
  return { ok: true, connection: sanitizeConnection(connection, [grant]), page: response };
}

async function grantedConnection(payload: JsonRecord, provider: string, tool: string, options: ArmorerConfigStoreOptions): Promise<{ connection: VaultConnectionAccount; token: string; grant: VaultConnectionGrant & { capabilities?: string[] } }> {
  const store = new ArmorerVaultStore({ configDir: options.configDir });
  const vault = await store.load();
  const requestedConnectionId = String(payload.connection_id || payload.connectionId || "").trim();
  const grants = Object.values(vault.connection_grants).filter((grant) => grant.grantee_type === "armorer_agent" && grant.grantee_id === "armorer" && grant.tools.includes(tool));
  const candidates = grants.filter((grant) => {
    const connection = vault.connections[grant.connection_id];
    return Boolean(connection && connection.provider === provider && (!requestedConnectionId || connection.id === requestedConnectionId));
  });
  if (requestedConnectionId && !candidates.length) {
    throw new Error(`Armorer agent does not have a ${tool} grant for ${requestedConnectionId}. Choose another account or grant this connection.`);
  }
  if (!candidates.length) {
    throw new Error(`Armorer agent does not have an explicit ${tool} grant for ${provider}.`);
  }
  if (candidates.length === 1) {
    const grant = candidates[0];
    const connection = vault.connections[grant.connection_id];
    return { connection, token: await connectionAccessToken(store, connection), grant: { ...grant, capabilities: connection.capabilities } };
  }
  const defaultCandidates = candidates.filter((grant) => grant.default_for_provider);
  if (defaultCandidates.length === 1) {
    const grant = defaultCandidates[0];
    const connection = vault.connections[grant.connection_id];
    return { connection, token: await connectionAccessToken(store, connection), grant: { ...grant, capabilities: connection.capabilities } };
  }
  const choices = candidates
    .map((grant) => vault.connections[grant.connection_id])
    .filter(Boolean)
    .map((connection) => `${connection.account_label} (${connection.id})`)
    .join(", ");
  throw new Error(`Multiple ${provider} accounts can use ${tool}. Ask the user to choose a connection_id or mark one grant as the default for Armorer. Available accounts: ${choices}.`);
}

async function connectionAccessToken(store: ArmorerVaultStore, connection: VaultConnectionAccount): Promise<string> {
  const expires = connection.expires_at ? new Date(connection.expires_at).getTime() : 0;
  if (connection.provider === "gmail" && expires && expires < Date.now() + 60_000 && connection.refresh_token_key) {
    const refreshed = await refreshGoogleToken(store, connection);
    if (refreshed) return refreshed;
  }
  return store.getSecret(connection.access_token_key);
}

async function refreshGoogleToken(store: ArmorerVaultStore, connection: VaultConnectionAccount): Promise<string> {
  const payload = await store.load();
  const client = connection.oauth_client_id ? payload.connection_oauth_clients[connection.oauth_client_id] : defaultOAuthClientForProvider(payload.connection_oauth_clients, "gmail");
  if (!client) return "";
  const refreshToken = await store.getSecret(connection.refresh_token_key);
  const clientSecret = await store.getSecret(client.client_secret_key);
  if (!refreshToken || !clientSecret) return "";
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: client.client_id,
    client_secret: clientSecret
  });
  const token = await fetchJson(googleTokenUrl().toString(), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString()
  });
  const accessToken = String(token.access_token || "");
  if (!accessToken) return "";
  await store.setSecret({ key: connection.access_token_key, value: accessToken, type: "connection_credential", label: "Gmail access token" });
  const next = await store.load();
  if (next.connections[connection.id]) {
    next.connections[connection.id].expires_at = token.expires_in ? new Date(Date.now() + Number(token.expires_in) * 1000).toISOString() : connection.expires_at;
    next.connections[connection.id].updated_at = new Date().toISOString();
    await store.save(next);
  }
  return accessToken;
}

async function exchangeOAuthCode(manifest: ConnectionManifest, client: VaultConnectionOAuthClient, clientSecret: string, code: string, redirectUri: string): Promise<{ access_token: string; refresh_token: string; expires_at: string; scopes: string[] }> {
  if (!manifest.token_url) throw new Error("Token endpoint is missing.");
  const body = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (manifest.key === "notion") {
    headers.authorization = `Basic ${Buffer.from(`${client.client_id}:${clientSecret}`).toString("base64")}`;
  } else {
    body.set("client_id", client.client_id);
    body.set("client_secret", clientSecret);
  }
  const response = await fetchJson(tokenUrlForManifest(manifest), { method: "POST", headers, body: body.toString() });
  const accessToken = String(response.access_token || "");
  if (!accessToken) throw new Error(`${manifest.name} did not return an access token.`);
  const refreshToken = String(response.refresh_token || "");
  const expiresIn = Number(response.expires_in || 0);
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_at: expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : "",
    scopes: String(response.scope || "").split(/\s+/).filter(Boolean)
  };
}

async function accountMetadata(manifest: ConnectionManifest, token: string): Promise<{ account_id: string; account_label: string; capabilities: string[]; metadata: JsonRecord }> {
  if (manifest.key === "gmail") {
    const profile = await fetchJson(googleApiUrl("/gmail/v1/users/me/profile").toString(), { headers: bearerHeaders(token) });
    const email = String(profile.emailAddress || "Gmail account");
    return { account_id: email, account_label: email, capabilities: manifest.capabilities, metadata: { email, messages_total: profile.messagesTotal || null } };
  }
  if (manifest.key === "notion") {
    const bot = recordValue(await fetchJson(notionApiUrl("/v1/users/me").toString(), { headers: notionHeaders(token) }).catch(() => ({}))) || {};
    const botDetails = recordValue(bot.bot) || {};
    const owner = recordValue(botDetails.owner) || {};
    const workspace = String(bot.workspace_name || bot.name || "Notion workspace");
    const accountId = String(owner.workspace || bot.id || workspace);
    return { account_id: accountId, account_label: workspace, capabilities: manifest.capabilities, metadata: { workspace, bot_id: bot.id || "" } };
  }
  return { account_id: manifest.key, account_label: manifest.name, capabilities: manifest.capabilities, metadata: {} };
}

async function providerHealth(manifest: ConnectionManifest, token: string, connection?: VaultConnectionAccount): Promise<JsonRecord> {
  try {
    if (manifest.key === "gmail") {
      const profile = await fetchJson(googleApiUrl("/gmail/v1/users/me/profile").toString(), { headers: bearerHeaders(token) });
      const scopes = connection?.scopes || [];
      return {
        ok: true,
        checked_at: new Date().toISOString(),
        account: String(profile.emailAddress || ""),
        permissions: {
          read: scopes.includes(GOOGLE_GMAIL_READ_SCOPE),
          send: scopes.includes(GOOGLE_GMAIL_SEND_SCOPE),
          drive_read: hasAnyScope(scopes, [GOOGLE_DRIVE_READ_SCOPE, GOOGLE_DRIVE_WRITE_SCOPE]),
          drive_write: scopes.includes(GOOGLE_DRIVE_WRITE_SCOPE),
          sheets_read: hasAnyScope(scopes, [GOOGLE_SHEETS_READ_SCOPE, GOOGLE_SHEETS_WRITE_SCOPE]),
          sheets_write: scopes.includes(GOOGLE_SHEETS_WRITE_SCOPE),
          calendar_read: hasAnyScope(scopes, [GOOGLE_CALENDAR_READ_SCOPE, GOOGLE_CALENDAR_WRITE_SCOPE]),
          calendar_write: scopes.includes(GOOGLE_CALENDAR_WRITE_SCOPE)
        },
        message: scopes.includes(GOOGLE_GMAIL_SEND_SCOPE)
          ? "Gmail read and send permissions are available."
          : "Gmail is healthy but connected read-only. Reconnect with send permission to allow sending."
      };
    }
    if (manifest.key === "notion") {
      const user = await fetchJson(notionApiUrl("/v1/users/me").toString(), { headers: notionHeaders(token) });
      return { ok: true, checked_at: new Date().toISOString(), account: String(user.name || user.id || "") };
    }
    return { ok: false, checked_at: new Date().toISOString(), message: "No health check implemented." };
  } catch (error) {
    return { ok: false, checked_at: new Date().toISOString(), message: error instanceof Error ? error.message : "Connection health check failed." };
  }
}

async function fetchJson(url: string, init: RequestInit): Promise<JsonRecord> {
  const response = await fetch(url, init);
  const text = await response.text();
  const payload = text ? JSON.parse(text) : {};
  if (!response.ok) {
    const message = String(payload.error_description || payload.error?.message || payload.message || response.statusText || "Request failed");
    throw new Error(message);
  }
  return recordValue(payload) || {};
}

function bearerHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function notionHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json", "notion-version": "2022-06-28" };
}

function sanitizeOAuthClient(record: VaultConnectionOAuthClient): JsonRecord {
  return {
    id: record.id,
    provider: record.provider,
    label: record.label,
    client_id: record.client_id,
    redirect_uri: record.redirect_uri,
    default_for_provider: record.default_for_provider,
    configured: Boolean(record.client_id && record.client_secret_key),
    client_secret_masked: "••••••••",
    created_at: record.created_at,
    updated_at: record.updated_at
  };
}

function sanitizeConnection(record: VaultConnectionAccount, grants: VaultConnectionGrant[]): JsonRecord {
  const manifest = implementedManifest(record.provider);
  return {
    id: record.id,
    provider: record.provider,
    oauth_client_id: record.oauth_client_id,
    oauth_client_label: record.oauth_client_label,
    account_id: record.account_id,
    account_label: record.account_label,
    scopes: record.scopes,
    capabilities: manifest ? connectionCapabilities(manifest, record.scopes, record.capabilities) : record.capabilities,
    metadata: record.metadata,
    health: record.health,
    grants: grants.filter((grant) => grant.connection_id === record.id),
    token_masked: "••••••••",
    expires_at: record.expires_at,
    created_at: record.created_at,
    updated_at: record.updated_at
  };
}

function requestedScopes(manifest: ConnectionManifest, value: unknown): string[] {
  const requested = stringArray(value);
  const allowed = new Set([...manifest.default_scopes, ...manifest.optional_scopes]);
  const scoped = requested.length ? requested.filter((scope) => allowed.has(scope)) : manifest.default_scopes;
  return [...new Set(scoped.length ? scoped : manifest.default_scopes)];
}

function defaultToolsForAccess(manifest: ConnectionManifest, access: string): string[] {
  if (access === "write" || access === "admin" || access === "send") return manifest.tools;
  return manifest.tools.filter((tool) => !tool.includes("send") && !tool.includes("update"));
}

function connectionSupportsTool(connection: VaultConnectionAccount, tool: string): boolean {
  if (connection.provider === "gmail") {
    if (tool === "gmail.send") return connection.scopes.includes(GOOGLE_GMAIL_SEND_SCOPE);
    if (tool === "gmail.search" || tool === "gmail.read") return connection.scopes.includes(GOOGLE_GMAIL_READ_SCOPE);
    if (tool === "drive.create") return connection.scopes.includes(GOOGLE_DRIVE_WRITE_SCOPE);
    if (tool === "drive.search" || tool === "drive.metadata" || tool === "drive.export") return hasAnyScope(connection.scopes, [GOOGLE_DRIVE_READ_SCOPE, GOOGLE_DRIVE_WRITE_SCOPE]);
    if (tool === "sheets.append" || tool === "sheets.update") return connection.scopes.includes(GOOGLE_SHEETS_WRITE_SCOPE);
    if (tool === "sheets.read") return hasAnyScope(connection.scopes, [GOOGLE_SHEETS_READ_SCOPE, GOOGLE_SHEETS_WRITE_SCOPE]);
    if (tool === "calendar.create" || tool === "calendar.update") return connection.scopes.includes(GOOGLE_CALENDAR_WRITE_SCOPE);
    if (tool === "calendar.list" || tool === "calendar.freebusy") return hasAnyScope(connection.scopes, [GOOGLE_CALENDAR_READ_SCOPE, GOOGLE_CALENDAR_WRITE_SCOPE]);
  }
  return true;
}

function unavailableConnectionToolMessage(connection: VaultConnectionAccount, tool: string): string {
  if (connection.provider === "gmail" && tool === "gmail.send") {
    return "Reconnect Gmail with the send permission enabled before granting gmail.send.";
  }
  return `${connection.account_label} is not authorized for ${tool}.`;
}

function connectionCapabilities(manifest: ConnectionManifest, scopes: string[], fallback: string[] = []): string[] {
  if (manifest.key === "gmail") {
    const capabilities = [];
    if (scopes.includes(GOOGLE_GMAIL_READ_SCOPE)) capabilities.push("gmail.read");
    if (scopes.includes(GOOGLE_GMAIL_SEND_SCOPE)) capabilities.push("gmail.send");
    if (hasAnyScope(scopes, [GOOGLE_DRIVE_READ_SCOPE, GOOGLE_DRIVE_WRITE_SCOPE])) capabilities.push("drive.read");
    if (scopes.includes(GOOGLE_DRIVE_WRITE_SCOPE)) capabilities.push("drive.write");
    if (hasAnyScope(scopes, [GOOGLE_SHEETS_READ_SCOPE, GOOGLE_SHEETS_WRITE_SCOPE])) capabilities.push("sheets.read");
    if (scopes.includes(GOOGLE_SHEETS_WRITE_SCOPE)) capabilities.push("sheets.write");
    if (hasAnyScope(scopes, [GOOGLE_CALENDAR_READ_SCOPE, GOOGLE_CALENDAR_WRITE_SCOPE])) capabilities.push("calendar.read");
    if (scopes.includes(GOOGLE_CALENDAR_WRITE_SCOPE)) capabilities.push("calendar.write");
    return capabilities;
  }
  return fallback.length ? fallback : manifest.capabilities;
}

function hasAnyScope(scopes: string[], expected: string[]): boolean {
  return expected.some((scope) => scopes.includes(scope));
}

function implementedManifest(provider: string): ConnectionManifest | null {
  return CONNECTION_MANIFESTS.find((manifest) => manifest.key === provider && manifest.implemented) || null;
}

function defaultOAuthClientForProvider(clients: Record<string, VaultConnectionOAuthClient>, provider: string): VaultConnectionOAuthClient | null {
  const providerClients = Object.values(clients).filter((client) => client.provider === provider);
  if (providerClients.length === 1) return providerClients[0];
  return providerClients.find((client) => client.default_for_provider) || null;
}

function authorizationUrlForManifest(manifest: ConnectionManifest): string {
  if (manifest.key === "gmail") return googleAuthorizationUrl().toString();
  return String(manifest.authorization_url || "");
}

function tokenUrlForManifest(manifest: ConnectionManifest): string {
  if (manifest.key === "gmail") return googleTokenUrl().toString();
  return String(manifest.token_url || "");
}

function googleAuthorizationUrl(): URL {
  const base = String(process.env.ARMORER_GOOGLE_OAUTH_BASE_URL || "").trim();
  return base ? providerUrl(base, "/o/oauth2/v2/auth") : new URL("https://accounts.google.com/o/oauth2/v2/auth");
}

function googleTokenUrl(): URL {
  const base = String(process.env.ARMORER_GOOGLE_OAUTH_BASE_URL || "").trim();
  return base ? providerUrl(base, "/token") : new URL("https://oauth2.googleapis.com/token");
}

function googleApiUrl(path: string): URL {
  const base = String(process.env.ARMORER_GOOGLE_API_BASE_URL || "").trim() || (String(path || "").startsWith("/gmail/") ? "https://gmail.googleapis.com" : "https://www.googleapis.com");
  return providerUrl(base, path);
}

function notionApiUrl(path: string): URL {
  const base = String(process.env.ARMORER_NOTION_API_BASE_URL || "").trim() || "https://api.notion.com";
  return providerUrl(base, path);
}

function providerUrl(base: string, path: string): URL {
  const normalizedBase = String(base || "").replace(/\/+$/g, "");
  const normalizedPath = `/${String(path || "").replace(/^\/+/g, "")}`;
  return new URL(`${normalizedBase}${normalizedPath}`);
}

function normalizeProvider(value: unknown): string {
  return String(value || "").trim().toLowerCase();
}

function connectionSecretKey(provider: string, name: string): string {
  return `ARMORER_CONNECTION_${provider}_${name}`.toUpperCase().replace(/[^A-Z0-9_]+/g, "_");
}

function stableConnectionId(provider: string, seed: string): string {
  return `${provider}_${String(seed || randomUUID()).trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80) || randomUUID()}`;
}

function envSafeId(value: string): string {
  return String(value || "").toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "CONNECTION";
}

function titleCase(value: string): string {
  return String(value || "")
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => String(entry || "").trim()).filter(Boolean);
}

function requiredString(value: unknown, name: string): string {
  const normalized = String(value || "").trim();
  if (!normalized) throw new Error(`${name} is required.`);
  return normalized;
}

function recordValue(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}
