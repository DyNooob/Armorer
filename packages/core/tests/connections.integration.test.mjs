import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createConnectionsProviderMockServer } from "../../../scripts/testing/connections-provider-mock.mjs";
import {
  armorerConnectionRuntimeEnvForAgent,
  armorerVaultConnectionsSummary,
  completeArmorerConnectionOAuth,
  deleteArmorerConnectionOAuthClient,
  gmailReadMessage,
  gmailSearchMessages,
  gmailSendMessage,
  googleCalendarCreateEvent,
  googleCalendarFreebusy,
  googleCalendarListEvents,
  googleCalendarUpdateEvent,
  googleDriveCreateFile,
  googleDriveExportFile,
  googleDriveGetMetadata,
  googleDriveSearchFiles,
  googleSheetsAppendValues,
  googleSheetsReadValues,
  googleSheetsUpdateValues,
  grantArmorerVaultConnection,
  revokeArmorerVaultConnectionGrant,
  startArmorerConnectionOAuth,
  testArmorerVaultConnection,
  upsertArmorerConnectionOAuthClient,
  upsertArmorerConnectionToken,
} from "../dist/index.js";

test("connections integration: mocked providers exercise OAuth, grants, tools, and redaction", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-connections-integration-"));
  const mock = await createConnectionsProviderMockServer();
  const previousEnv = snapshotEnv();
  try {
    process.env.ARMORER_GOOGLE_OAUTH_BASE_URL = mock.googleOAuthBaseUrl;
    process.env.ARMORER_GOOGLE_API_BASE_URL = mock.googleApiBaseUrl;
    process.env.ARMORER_NOTION_API_BASE_URL = mock.notionApiBaseUrl;

    await upsertArmorerConnectionOAuthClient(
      {
        provider: "gmail",
        oauth_client_id: "gmail_primary",
        label: "Primary Google Workspace",
        client_id: "google-client-id",
        client_secret: "google-client-secret",
        redirect_uri: "http://127.0.0.1:3099/api/vault/connections/oauth/callback",
      },
      { configDir },
    );
    await upsertArmorerConnectionOAuthClient(
      {
        provider: "gmail",
        oauth_client_id: "gmail_temp",
        label: "Temporary Google Workspace",
        client_id: "temp-google-client-id",
        client_secret: "temp-google-client-secret",
        redirect_uri: "http://127.0.0.1:3099/api/vault/connections/oauth/callback",
      },
      { configDir },
    );
    const renamed = await upsertArmorerConnectionOAuthClient(
      {
        provider: "gmail",
        oauth_client_id: "gmail_temp",
        label: "Renamed Temporary Google Workspace",
        client_id: "temp-google-client-id",
        redirect_uri: "http://127.0.0.1:3099/api/vault/connections/oauth/callback",
      },
      { configDir },
    );
    assert.equal(renamed.ok, true);
    assert.equal((await deleteArmorerConnectionOAuthClient("gmail_temp", { configDir })).ok, true);

    const started = await startArmorerConnectionOAuth(
      {
        provider: "gmail",
        oauth_client_id: "gmail_primary",
        scopes: [
          "https://www.googleapis.com/auth/gmail.readonly",
          "https://www.googleapis.com/auth/gmail.send",
          "https://www.googleapis.com/auth/drive.metadata.readonly",
          "https://www.googleapis.com/auth/drive.file",
          "https://www.googleapis.com/auth/spreadsheets.readonly",
          "https://www.googleapis.com/auth/spreadsheets",
          "https://www.googleapis.com/auth/calendar.events.readonly",
          "https://www.googleapis.com/auth/calendar.events",
        ],
      },
      { configDir },
    );
    assert.equal(started.ok, true);
    assert.match(started.auth_url, /\/google\/oauth\/o\/oauth2\/v2\/auth/);
    assert.match(started.auth_url, /include_granted_scopes=true/);

    assert.equal((await completeArmorerConnectionOAuth({ code: "gmail-send", state: "wrong-state" }, { configDir })).ok, false);
    const completed = await completeArmorerConnectionOAuth({ code: "google-workspace", state: started.state }, { configDir });
    assert.equal(completed.ok, true);
    assert.equal(completed.connection.account_label, "workspace@example.test");
    const connectionId = completed.connection.id;

    const deleteInUse = await deleteArmorerConnectionOAuthClient("gmail_primary", { configDir });
    assert.equal(deleteInUse.ok, false);
    assert.match(deleteInUse.message, /connected accounts/i);

    const health = await testArmorerVaultConnection(connectionId, { configDir });
    assert.equal(health.ok, true);
    assert.equal(health.health.permissions.read, true);
    assert.equal(health.health.permissions.send, true);

    await grantArmorerVaultConnection(
      {
        connection_id: connectionId,
        grantee_type: "armorer_agent",
        grantee_id: "armorer",
        access: "send",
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
          "calendar.update",
        ],
        default_for_provider: true,
      },
      { configDir },
    );
    await grantArmorerVaultConnection(
      {
        connection_id: connectionId,
        grantee_type: "installed_agent",
        grantee_id: "NanoClaw3",
        access: "read",
        tools: ["gmail.search", "gmail.read"],
        default_for_provider: true,
      },
      { configDir },
    );

    assert.equal((await gmailSearchMessages({ query: "from:workspace@example.test" }, { configDir })).ok, true);
    assert.equal((await gmailReadMessage({ message_id: "msg-1" }, { configDir })).ok, true);
    assert.equal((await gmailSendMessage({ to: "ops@example.test", subject: "Hello", body: "Integration" }, { configDir })).ok, true);
    assert.equal((await googleDriveSearchFiles({ query: "name contains 'Mock'" }, { configDir })).ok, true);
    assert.equal((await googleDriveGetMetadata({ file_id: "drive-file-1" }, { configDir })).ok, true);
    assert.equal((await googleDriveExportFile({ file_id: "drive-file-1", mime_type: "text/plain" }, { configDir })).ok, true);
    assert.equal((await googleDriveCreateFile({ name: "New file", mime_type: "text/plain" }, { configDir })).ok, true);
    assert.equal((await googleSheetsReadValues({ spreadsheet_id: "sheet-1", range: "Sheet1!A1:B2" }, { configDir })).ok, true);
    assert.equal((await googleSheetsAppendValues({ spreadsheet_id: "sheet-1", range: "Sheet1!A1:B2", values: [["ok"]] }, { configDir })).ok, true);
    assert.equal((await googleSheetsUpdateValues({ spreadsheet_id: "sheet-1", range: "Sheet1!A1:B2", values: [["updated"]] }, { configDir })).ok, true);
    assert.equal((await googleCalendarListEvents({ calendar_id: "primary" }, { configDir })).ok, true);
    assert.equal((await googleCalendarFreebusy({ calendar_id: "primary" }, { configDir })).ok, true);
    assert.equal((await googleCalendarCreateEvent({ calendar_id: "primary", summary: "Mock event" }, { configDir })).ok, true);
    assert.equal((await googleCalendarUpdateEvent({ calendar_id: "primary", event_id: "event-1", event: { summary: "Updated event" } }, { configDir })).ok, true);

    const env = await armorerConnectionRuntimeEnvForAgent("NanoClaw3", { configDir });
    assert.equal(env.GMAIL_CONNECTION_ID, connectionId);
    assert.equal(env.GMAIL_ACCESS_TOKEN, "mock-google-workspace-access");
    assert.match(env.ARMORER_CONNECTION_GRANTS, /workspace@example\.test/);

    const grantId = JSON.parse(env.ARMORER_CONNECTION_GRANTS)[0].id;
    assert.equal((await revokeArmorerVaultConnectionGrant(grantId, { configDir })).ok, true);
    const revokedEnv = await armorerConnectionRuntimeEnvForAgent("NanoClaw3", { configDir });
    assert.equal(revokedEnv.GMAIL_ACCESS_TOKEN, undefined);

    const notion = await upsertArmorerConnectionToken(
      { provider: "notion", token: "secret_mock_notion", label: "Mock Notion" },
      { configDir },
    );
    assert.equal(notion.ok, true);
    assert.equal(notion.connection.provider, "notion");

    const summary = await armorerVaultConnectionsSummary({ configDir });
    assert.equal(summary.counts.connections, 2);
    assert.equal(summary.connections.every((connection) => connection.token_masked === "••••••••"), true);

    const vaultFile = await readFile(join(configDir, "armorer-vault.json"), "utf8");
    assert.doesNotMatch(vaultFile, /google-client-secret|temp-google-client-secret|mock-google-workspace-access|mock-google-workspace-refresh|secret_mock_notion|google-workspace/);
  } finally {
    restoreEnv(previousEnv);
    await mock.close();
    await rm(configDir, { recursive: true, force: true });
  }
});

function snapshotEnv() {
  return {
    ARMORER_GOOGLE_OAUTH_BASE_URL: process.env.ARMORER_GOOGLE_OAUTH_BASE_URL,
    ARMORER_GOOGLE_API_BASE_URL: process.env.ARMORER_GOOGLE_API_BASE_URL,
    ARMORER_NOTION_API_BASE_URL: process.env.ARMORER_NOTION_API_BASE_URL,
  };
}

function restoreEnv(snapshot) {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
