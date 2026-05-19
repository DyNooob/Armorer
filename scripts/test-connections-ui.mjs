#!/usr/bin/env node
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { createConnectionsProviderMockServer } from "./testing/connections-provider-mock.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const configDir = await mkdtemp(join(tmpdir(), "armorer-connections-ui-"));
const mock = await createConnectionsProviderMockServer();
const port = await freePort();
const output = [];
let child;

try {
  child = spawn("pnpm", ["--filter", "armorer-ui-selfhost", "exec", "next", "dev", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: root,
    env: {
      ...process.env,
      ARMORER_CONFIG_DIR: configDir,
      ARMORER_GOOGLE_OAUTH_BASE_URL: mock.googleOAuthBaseUrl,
      ARMORER_GOOGLE_API_BASE_URL: mock.googleApiBaseUrl,
      ARMORER_NOTION_API_BASE_URL: mock.notionApiBaseUrl,
      NEXT_TELEMETRY_DISABLED: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => output.push(String(chunk)));
  child.stderr.on("data", (chunk) => output.push(String(chunk)));

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitForServer(`${baseUrl}/api/vault`);

  const page = await fetchText(`${baseUrl}/connections?tab=connected`);
  if (page.length < 1000 || page.includes("Internal Server Error")) {
    throw new Error("Connections page should render a usable application shell.");
  }
  const initialVault = await getJson(`${baseUrl}/api/vault`);
  const initialProviders = initialVault.connections?.catalog?.map((provider) => provider.key) || [];
  for (const expected of ["gmail", "notion"]) {
    if (!initialProviders.includes(expected)) throw new Error(`Expected ${expected} in the Connections provider catalog.`);
  }

  const saved = await postJson(`${baseUrl}/api/vault/connections/oauth-client`, {
    provider: "gmail",
    oauth_client_id: "gmail_ui",
    label: "UI Google Workspace",
    client_id: "ui-google-client",
    client_secret: "ui-google-secret",
    redirect_uri: `${baseUrl}/api/vault/connections/oauth/callback`,
  });
  assertOk(saved, "OAuth app creation should succeed through the UI API route.");

  const started = await postJson(`${baseUrl}/api/vault/connections/oauth/start`, {
    provider: "gmail",
    oauth_client_id: "gmail_ui",
    scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
  });
  assertOk(started, "OAuth start should succeed through the UI API route.");
  assertIncludes(started.auth_url, mock.googleOAuthBaseUrl, "OAuth URL should point at the mocked provider in test mode.");

  const callback = await fetch(`${baseUrl}/api/vault/connections/oauth/callback?code=gmail-readonly&state=${encodeURIComponent(started.state)}`, { redirect: "manual" });
  if (![302, 303, 307, 308].includes(callback.status)) {
    throw new Error(`Expected OAuth callback redirect, got ${callback.status}`);
  }

  const vault = await getJson(`${baseUrl}/api/vault`);
  const gmail = vault.connections?.catalog?.find((provider) => provider.key === "gmail");
  if (!gmail) throw new Error("Gmail provider missing from Vault summary.");
  if (gmail.connected_accounts?.length !== 1) throw new Error(`Expected one Gmail account, got ${gmail.connected_accounts?.length || 0}.`);
  const connection = gmail.connected_accounts[0];
  if (!connection.token_masked) throw new Error("Connected account summary must mask token values.");
  if (JSON.stringify(vault).includes("mock-gmail-readonly-access") || JSON.stringify(vault).includes("ui-google-secret")) {
    throw new Error("Vault UI/API summary exposed a raw token or client secret.");
  }

  const grant = await postJson(`${baseUrl}/api/vault/connections/${encodeURIComponent(connection.id)}/grants`, {
    grantee_type: "armorer_agent",
    grantee_id: "armorer",
    access: "read",
    tools: ["gmail.search", "gmail.read"],
    default_for_provider: true,
  });
  assertOk(grant, "Grant creation should succeed through the UI API route.");

  const sendGrant = await postJson(`${baseUrl}/api/vault/connections/${encodeURIComponent(connection.id)}/grants`, {
    grantee_type: "armorer_agent",
    grantee_id: "armorer",
    access: "send",
    tools: ["gmail.send"],
  }, { expectOk: false });
  if (sendGrant.ok !== false || !String(sendGrant.message || "").includes("Reconnect Gmail")) {
    throw new Error(`Read-only Gmail send grant should fail clearly, got ${JSON.stringify(sendGrant)}`);
  }

  const tested = await postJson(`${baseUrl}/api/vault/connections/${encodeURIComponent(connection.id)}/test`, {});
  assertOk(tested, "Connection health test should succeed through the UI API route.");
  if (tested.health?.permissions?.send !== false) throw new Error("Read-only OAuth account should not report send permission.");

  console.log(`Connections UI/API smoke passed at ${baseUrl}`);
} catch (error) {
  console.error(output.join("").slice(-8000));
  console.error(error instanceof Error ? error.stack || error.message : error);
  process.exitCode = 1;
} finally {
  if (child && !child.killed) child.kill("SIGTERM");
  await mock.close().catch(() => undefined);
  await rm(configDir, { recursive: true, force: true }).catch(() => undefined);
}

async function waitForServer(url) {
  const deadline = Date.now() + 60_000;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastError = new Error(`HTTP ${res.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(500);
  }
  throw lastError || new Error("Timed out waiting for Armorer UI.");
}

async function freePort() {
  const { createServer } = await import("node:net");
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function postJson(url, body, options = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (options.expectOk !== false && (!res.ok || json.ok === false)) {
    throw new Error(`POST ${url} failed: ${res.status} ${JSON.stringify(json)}`);
  }
  return json;
}

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} failed: ${res.status}`);
  return res.json();
}

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} failed: ${res.status}`);
  return res.text();
}

function assertOk(payload, message) {
  if (!payload || payload.ok === false) throw new Error(`${message} Payload: ${JSON.stringify(payload)}`);
}

function assertIncludes(value, expected, message) {
  if (!String(value || "").includes(expected)) throw new Error(`${message} Expected to find ${expected}.`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
