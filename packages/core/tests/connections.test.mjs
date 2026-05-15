import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  armorerConnectionRuntimeEnvForAgent,
  armorerVaultConnectionsSummary,
  ArmorerVaultStore,
  completeArmorerConnectionOAuth,
  deleteArmorerConnectionOAuthClient,
  gmailSearchMessages,
  grantArmorerVaultConnection,
  startArmorerConnectionOAuth,
  testArmorerVaultConnection,
  upsertArmorerConnectionOAuthClient
} from "../dist/index.js";

test("old provider-keyed OAuth clients migrate to default OAuth apps", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-connections-migrate-client-"));
  try {
    const store = new ArmorerVaultStore({ configDir });
    await store.ensureFiles();
    await writeFile(
      join(configDir, "armorer-vault.json"),
      JSON.stringify({
        version: 1,
        secrets: {},
        model_credentials: {},
        custom_secret_keys: [],
        connection_oauth_clients: {
          gmail: {
            provider: "gmail",
            client_id: "old-client",
            client_secret_key: "ARMORER_CONNECTION_GMAIL_OAUTH_CLIENT_SECRET",
            redirect_uri: "http://127.0.0.1:3099/api/vault/connections/oauth/callback",
            updated_at: "2026-01-01T00:00:00.000Z"
          }
        },
        connections: {},
        connection_grants: {},
        oauth_states: {}
      }),
      "utf8"
    );
    const summary = await armorerVaultConnectionsSummary({ configDir });
    const gmail = summary.catalog.find((provider) => provider.key === "gmail");
    assert.equal(gmail.oauth_clients.length, 1);
    assert.equal(gmail.oauth_clients[0].id, "gmail_default");
    assert.equal(gmail.oauth_clients[0].default_for_provider, true);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("Armorer Vault connections store OAuth clients, tokens, and grants without exposing secrets", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-connections-"));
  const originalFetch = globalThis.fetch;
  try {
    await upsertArmorerConnectionOAuthClient(
      {
        provider: "gmail",
        client_id: "gmail-client",
        client_secret: "gmail-secret",
        redirect_uri: "http://127.0.0.1:3099/api/vault/connections/oauth/callback"
      },
      { configDir }
    );
    const started = await startArmorerConnectionOAuth({ provider: "gmail" }, { configDir });
    assert.equal(started.ok, true);
    assert.match(started.auth_url, /accounts\.google\.com/);
    assert.match(started.auth_url, /gmail\.readonly/);

    globalThis.fetch = async (url) => {
      const href = String(url);
      if (href.includes("oauth2.googleapis.com/token")) {
        return jsonResponse({ access_token: "gmail-access", refresh_token: "gmail-refresh", expires_in: 3600, scope: started.scopes.join(" ") });
      }
      if (href.includes("gmail.googleapis.com/gmail/v1/users/me/profile")) {
        return jsonResponse({ emailAddress: "operator@example.com", messagesTotal: 12 });
      }
      throw new Error(`Unexpected URL ${href}`);
    };

    const completed = await completeArmorerConnectionOAuth({ code: "code", state: started.state }, { configDir });
    assert.equal(completed.ok, true);
    assert.equal(completed.connection.account_label, "operator@example.com");

    const vaultFile = await readFile(join(configDir, "armorer-vault.json"), "utf8");
    assert.doesNotMatch(vaultFile, /gmail-secret|gmail-access|gmail-refresh/);

    const summary = await armorerVaultConnectionsSummary({ configDir });
    assert.equal(summary.counts.connections, 1);
    assert.equal(summary.connections[0].token_masked, "••••••••");

    const connectionId = summary.connections[0].id;
    await assert.rejects(
      () => gmailSearchMessages({ connection_id: connectionId, query: "from:test" }, { configDir }),
      /does not have a gmail.search grant for/
    );

    const armorerGrant = await grantArmorerVaultConnection(
      { connection_id: connectionId, grantee_type: "armorer_agent", grantee_id: "armorer", access: "read", tools: ["gmail.search"] },
      { configDir }
    );
    assert.equal(armorerGrant.ok, true);

    const sendGrant = await grantArmorerVaultConnection(
      { connection_id: connectionId, grantee_type: "armorer_agent", grantee_id: "armorer", access: "send", tools: ["gmail.send"] },
      { configDir }
    );
    assert.equal(sendGrant.ok, false);
    assert.match(sendGrant.message, /Reconnect Gmail with the send permission/);

    const permissions = await testArmorerVaultConnection(connectionId, { configDir });
    assert.equal(permissions.ok, true);
    assert.equal(permissions.health.permissions.read, true);
    assert.equal(permissions.health.permissions.send, false);
    assert.match(permissions.health.message, /read-only/);

    globalThis.fetch = async (url) => {
      const href = String(url);
      if (href.includes("gmail.googleapis.com/gmail/v1/users/me/messages")) {
        return jsonResponse({ messages: [{ id: "m1" }], resultSizeEstimate: 1 });
      }
      throw new Error(`Unexpected URL ${href}`);
    };
    const searched = await gmailSearchMessages({ connection_id: connectionId, query: "from:test" }, { configDir });
    assert.equal(searched.ok, true);
    assert.equal(searched.result.messages[0].id, "m1");

    await grantArmorerVaultConnection(
      { connection_id: connectionId, grantee_type: "installed_agent", grantee_id: "NanoClaw3", access: "read", tools: ["gmail.search"] },
      { configDir }
    );
    const env = await armorerConnectionRuntimeEnvForAgent("NanoClaw3", { configDir });
    assert.equal(env.GMAIL_ACCESS_TOKEN, "gmail-access");
    assert.match(env.ARMORER_CONNECTION_GRANTS, /operator@example.com/);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(configDir, { recursive: true, force: true });
  }
});

test("Notion OAuth connection records workspace metadata and capabilities", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-connections-notion-"));
  const originalFetch = globalThis.fetch;
  try {
    await upsertArmorerConnectionOAuthClient(
      {
        provider: "notion",
        client_id: "notion-client",
        client_secret: "notion-secret",
        redirect_uri: "http://127.0.0.1:3099/api/vault/connections/oauth/callback"
      },
      { configDir }
    );
    const started = await startArmorerConnectionOAuth({ provider: "notion" }, { configDir });
    assert.equal(started.ok, true);
    assert.match(started.auth_url, /api\.notion\.com\/v1\/oauth\/authorize/);

    globalThis.fetch = async (url) => {
      const href = String(url);
      if (href.includes("api.notion.com/v1/oauth/token")) {
        return jsonResponse({ access_token: "notion-access", workspace_name: "Armorer Lab" });
      }
      if (href.includes("api.notion.com/v1/users/me")) {
        return jsonResponse({ id: "bot-id", name: "Armorer Lab" });
      }
      throw new Error(`Unexpected URL ${href}`);
    };

    const completed = await completeArmorerConnectionOAuth({ code: "code", state: started.state }, { configDir });
    assert.equal(completed.ok, true);
    assert.equal(completed.connection.provider, "notion");
    assert.equal(completed.connection.account_label, "Armorer Lab");
    assert.equal(completed.connection.capabilities.includes("notion.update"), true);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(configDir, { recursive: true, force: true });
  }
});

test("multiple Gmail accounts resolve by explicit connection id and per-agent default", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-connections-multi-gmail-"));
  const originalFetch = globalThis.fetch;
  try {
    await upsertArmorerConnectionOAuthClient(
      {
        provider: "gmail",
        client_id: "gmail-client",
        client_secret: "gmail-secret",
        redirect_uri: "http://127.0.0.1:3099/api/vault/connections/oauth/callback"
      },
      { configDir }
    );

    const first = await startArmorerConnectionOAuth({ provider: "gmail" }, { configDir });
    const second = await startArmorerConnectionOAuth(
      { provider: "gmail", scopes: ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.send"] },
      { configDir }
    );

    globalThis.fetch = async (url, init = {}) => {
      const href = String(url);
      const body = String(init.body || "");
      const auth = String(init.headers?.authorization || "");
      if (href.includes("oauth2.googleapis.com/token")) {
        if (body.includes("code=account-a")) {
          return jsonResponse({
            access_token: "gmail-access-a",
            refresh_token: "gmail-refresh-a",
            expires_in: 3600,
            scope: "https://www.googleapis.com/auth/gmail.readonly"
          });
        }
        if (body.includes("code=account-b")) {
          return jsonResponse({
            access_token: "gmail-access-b",
            refresh_token: "gmail-refresh-b",
            expires_in: 3600,
            scope: "https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send"
          });
        }
      }
      if (href.includes("gmail.googleapis.com/gmail/v1/users/me/profile")) {
        if (auth.includes("gmail-access-a")) return jsonResponse({ emailAddress: "cristian@armorerlabs.com", messagesTotal: 1 });
        if (auth.includes("gmail-access-b")) return jsonResponse({ emailAddress: "ops@armorerlabs.com", messagesTotal: 2 });
      }
      if (href.includes("gmail.googleapis.com/gmail/v1/users/me/messages")) {
        if (auth.includes("gmail-access-a")) return jsonResponse({ messages: [{ id: "from-a" }], resultSizeEstimate: 1 });
        if (auth.includes("gmail-access-b")) return jsonResponse({ messages: [{ id: "from-b" }], resultSizeEstimate: 1 });
      }
      throw new Error(`Unexpected URL ${href}`);
    };

    await completeArmorerConnectionOAuth({ code: "account-a", state: first.state }, { configDir });
    await completeArmorerConnectionOAuth({ code: "account-b", state: second.state }, { configDir });
    const summary = await armorerVaultConnectionsSummary({ configDir });
    const gmailProvider = summary.catalog.find((provider) => provider.key === "gmail");
    assert.equal(gmailProvider.connected_accounts.length, 2);
    const accountA = summary.connections.find((connection) => connection.account_label === "cristian@armorerlabs.com");
    const accountB = summary.connections.find((connection) => connection.account_label === "ops@armorerlabs.com");
    assert.ok(accountA);
    assert.ok(accountB);

    await grantArmorerVaultConnection(
      {
        connection_id: accountA.id,
        grantee_type: "armorer_agent",
        grantee_id: "armorer",
        access: "read",
        tools: ["gmail.search"],
        default_for_provider: false
      },
      { configDir }
    );
    await grantArmorerVaultConnection(
      {
        connection_id: accountB.id,
        grantee_type: "armorer_agent",
        grantee_id: "armorer",
        access: "send",
        tools: ["gmail.search", "gmail.send"],
        default_for_provider: true
      },
      { configDir }
    );

    const defaultSearch = await gmailSearchMessages({ query: "newer:1d" }, { configDir });
    assert.equal(defaultSearch.connection.account_label, "ops@armorerlabs.com");
    assert.equal(defaultSearch.result.messages[0].id, "from-b");

    const explicitSearch = await gmailSearchMessages({ connection_id: accountA.id, query: "newer:1d" }, { configDir });
    assert.equal(explicitSearch.connection.account_label, "cristian@armorerlabs.com");
    assert.equal(explicitSearch.result.messages[0].id, "from-a");

    await grantArmorerVaultConnection(
      {
        connection_id: accountB.id,
        grantee_type: "armorer_agent",
        grantee_id: "armorer",
        access: "send",
        tools: ["gmail.search", "gmail.send"],
        default_for_provider: false
      },
      { configDir }
    );
    await assert.rejects(
      () => gmailSearchMessages({ query: "newer:1d" }, { configDir }),
      /Multiple gmail accounts can use gmail.search/
    );

    await grantArmorerVaultConnection(
      {
        connection_id: accountA.id,
        grantee_type: "installed_agent",
        grantee_id: "NanoClaw3",
        access: "read",
        tools: ["gmail.search"],
        default_for_provider: false
      },
      { configDir }
    );
    await grantArmorerVaultConnection(
      {
        connection_id: accountB.id,
        grantee_type: "installed_agent",
        grantee_id: "NanoClaw3",
        access: "send",
        tools: ["gmail.search", "gmail.send"],
        default_for_provider: true
      },
      { configDir }
    );
    const env = await armorerConnectionRuntimeEnvForAgent("NanoClaw3", { configDir });
    assert.equal(env.GMAIL_CONNECTION_ID, accountB.id);
    assert.equal(env.GMAIL_ACCESS_TOKEN, "gmail-access-b");
    assert.ok(Object.values(env).includes("gmail-access-a"));
    assert.ok(Object.values(env).includes("gmail-access-b"));
    const grants = JSON.parse(env.ARMORER_CONNECTION_GRANTS);
    assert.equal(grants.length, 2);
    assert.equal(grants.find((grant) => grant.connection_id === accountB.id).default_for_provider, true);
    assert.equal(grants.some((grant) => grant.token_env && !String(grant.token_env).includes("gmail-access")), true);
    assert.doesNotMatch(env.ARMORER_CONNECTION_GRANTS, /gmail-access|gmail-refresh/);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(configDir, { recursive: true, force: true });
  }
});

test("multiple Gmail OAuth apps can connect distinct accounts and block app deletion while in use", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-connections-multi-app-"));
  const originalFetch = globalThis.fetch;
  try {
    await upsertArmorerConnectionOAuthClient(
      {
        oauth_client_id: "gmail_personal_app",
        provider: "gmail",
        label: "Personal Gmail App",
        client_id: "personal-client",
        client_secret: "personal-secret",
        redirect_uri: "http://127.0.0.1:3099/api/vault/connections/oauth/callback",
        default_for_provider: true
      },
      { configDir }
    );
    await upsertArmorerConnectionOAuthClient(
      {
        oauth_client_id: "gmail_ops_app",
        provider: "gmail",
        label: "Ops Gmail App",
        client_id: "ops-client",
        client_secret: "ops-secret",
        redirect_uri: "http://127.0.0.1:3099/api/vault/connections/oauth/callback"
      },
      { configDir }
    );

    const missingChoice = await startArmorerConnectionOAuth({ provider: "gmail", oauth_client_id: "missing" }, { configDir });
    assert.equal(missingChoice.ok, false);
    assert.match(missingChoice.message, /OAuth app was not found/);

    const personalStart = await startArmorerConnectionOAuth({ provider: "gmail", oauth_client_id: "gmail_personal_app" }, { configDir });
    const opsStart = await startArmorerConnectionOAuth({ provider: "gmail", oauth_client_id: "gmail_ops_app" }, { configDir });
    assert.equal(personalStart.oauth_client_label, "Personal Gmail App");
    assert.equal(opsStart.oauth_client_label, "Ops Gmail App");

    globalThis.fetch = async (url, init = {}) => {
      const href = String(url);
      const body = String(init.body || "");
      const auth = String(init.headers?.authorization || "");
      if (href.includes("oauth2.googleapis.com/token")) {
        if (body.includes("client_id=personal-client")) {
          return jsonResponse({ access_token: "personal-access", refresh_token: "personal-refresh", expires_in: 3600, scope: "https://www.googleapis.com/auth/gmail.readonly" });
        }
        if (body.includes("client_id=ops-client")) {
          return jsonResponse({ access_token: "ops-access", refresh_token: "ops-refresh", expires_in: 3600, scope: "https://www.googleapis.com/auth/gmail.readonly" });
        }
      }
      if (href.includes("gmail.googleapis.com/gmail/v1/users/me/profile")) {
        if (auth.includes("personal-access")) return jsonResponse({ emailAddress: "shared@armorerlabs.com", messagesTotal: 10 });
        if (auth.includes("ops-access")) return jsonResponse({ emailAddress: "shared@armorerlabs.com", messagesTotal: 20 });
      }
      throw new Error(`Unexpected URL ${href}`);
    };

    const personal = await completeArmorerConnectionOAuth({ code: "personal-code", state: personalStart.state }, { configDir });
    const ops = await completeArmorerConnectionOAuth({ code: "ops-code", state: opsStart.state }, { configDir });
    assert.notEqual(personal.connection.id, ops.connection.id);
    assert.equal(personal.connection.oauth_client_label, "Personal Gmail App");
    assert.equal(ops.connection.oauth_client_label, "Ops Gmail App");

    const summary = await armorerVaultConnectionsSummary({ configDir });
    const gmail = summary.catalog.find((provider) => provider.key === "gmail");
    assert.equal(gmail.oauth_clients.length, 2);
    assert.equal(gmail.connected_accounts.length, 2);
    assert.equal(gmail.connected_accounts.filter((connection) => connection.account_label === "shared@armorerlabs.com").length, 2);

    const deleteBlocked = await deleteArmorerConnectionOAuthClient("gmail_ops_app", { configDir });
    assert.equal(deleteBlocked.ok, false);
    assert.match(deleteBlocked.message, /connected accounts/);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(configDir, { recursive: true, force: true });
  }
});

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" }
  });
}
