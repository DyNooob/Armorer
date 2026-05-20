import { createServer } from "node:http";

const READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
const DRIVE_READ_SCOPE = "https://www.googleapis.com/auth/drive.metadata.readonly";
const DRIVE_WRITE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const SHEETS_READ_SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";
const SHEETS_WRITE_SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const CALENDAR_READ_SCOPE = "https://www.googleapis.com/auth/calendar.events.readonly";
const CALENDAR_WRITE_SCOPE = "https://www.googleapis.com/auth/calendar.events";

export async function createConnectionsProviderMockServer(options = {}) {
  const host = options.host || "127.0.0.1";
  const state = {
    tokenRequests: [],
    requests: [],
    codes: {
      "gmail-readonly": {
        access_token: "mock-gmail-readonly-access",
        refresh_token: "mock-gmail-readonly-refresh",
        expires_in: 3600,
        scope: READONLY_SCOPE,
        email: "reader@example.test",
      },
      "gmail-send": {
        access_token: "mock-gmail-send-access",
        refresh_token: "mock-gmail-send-refresh",
        expires_in: 3600,
        scope: `${READONLY_SCOPE} ${SEND_SCOPE}`,
        email: "sender@example.test",
      },
      "google-workspace": {
        access_token: "mock-google-workspace-access",
        refresh_token: "mock-google-workspace-refresh",
        expires_in: 3600,
        scope: `${READONLY_SCOPE} ${SEND_SCOPE} ${DRIVE_READ_SCOPE} ${DRIVE_WRITE_SCOPE} ${SHEETS_READ_SCOPE} ${SHEETS_WRITE_SCOPE} ${CALENDAR_READ_SCOPE} ${CALENDAR_WRITE_SCOPE}`,
        email: "workspace@example.test",
      },
    },
    notionToken: options.notionToken || "secret_mock_notion",
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || `${host}:0`}`);
    state.requests.push({ method: req.method, pathname: url.pathname });

    try {
      if (url.pathname === "/google/oauth/o/oauth2/v2/auth") {
        return json(res, 200, {
          ok: true,
          state: url.searchParams.get("state"),
          scope: url.searchParams.get("scope"),
          redirect_uri: url.searchParams.get("redirect_uri"),
        });
      }

      if (url.pathname === "/google/oauth/token") {
        const body = new URLSearchParams(await readBody(req));
        state.tokenRequests.push(Object.fromEntries(body.entries()));
        if (body.get("grant_type") === "refresh_token") {
          const refreshToken = body.get("refresh_token") || "";
          const refreshed = refreshToken.includes("send") ? state.codes["gmail-send"] : state.codes["gmail-readonly"];
          return json(res, 200, {
            access_token: refreshed.access_token.replace("access", "refreshed-access"),
            expires_in: 3600,
            scope: refreshed.scope,
          });
        }
        const code = body.get("code") || "";
        const token = state.codes[code];
        if (!token) return json(res, 400, { error: "invalid_grant", error_description: `Unknown code ${code}` });
        return json(res, 200, {
          access_token: token.access_token,
          refresh_token: token.refresh_token,
          expires_in: token.expires_in,
          scope: token.scope,
        });
      }

      if (url.pathname === "/google/api/gmail/v1/users/me/profile") {
        const account = gmailAccountFromRequest(req, state);
        return json(res, 200, { emailAddress: account.email, messagesTotal: account.email.startsWith("sender") ? 12 : 3 });
      }

      if (url.pathname === "/google/api/gmail/v1/users/me/messages") {
        return json(res, 200, { messages: [{ id: "msg-1", threadId: "thread-1" }], resultSizeEstimate: 1 });
      }

      if (url.pathname.startsWith("/google/api/gmail/v1/users/me/messages/") && url.pathname.endsWith("/send")) {
        const account = gmailAccountFromRequest(req, state);
        if (!account.scopes.includes(SEND_SCOPE)) return json(res, 403, { error: { message: "Missing gmail.send scope" } });
        return json(res, 200, { id: "sent-msg-1", labelIds: ["SENT"] });
      }

      if (url.pathname.startsWith("/google/api/gmail/v1/users/me/messages/")) {
        return json(res, 200, { id: url.pathname.split("/").pop(), payload: { headers: [{ name: "Subject", value: "Mock message" }] } });
      }

      if (url.pathname === "/google/api/drive/v3/files") {
        const account = gmailAccountFromRequest(req, state);
        if (req.method === "POST") {
          if (!account.scopes.includes(DRIVE_WRITE_SCOPE)) return json(res, 403, { error: { message: "Missing drive.file scope" } });
          return json(res, 200, { id: "drive-file-created", name: "Created file", mimeType: "text/plain" });
        }
        if (!hasAnyScope(account, [DRIVE_READ_SCOPE, DRIVE_WRITE_SCOPE])) return json(res, 403, { error: { message: "Missing Drive read scope" } });
        return json(res, 200, { files: [{ id: "drive-file-1", name: "Mock file", mimeType: "text/plain" }] });
      }

      if (url.pathname.startsWith("/google/api/drive/v3/files/") && url.pathname.endsWith("/export")) {
        const account = gmailAccountFromRequest(req, state);
        if (!hasAnyScope(account, [DRIVE_READ_SCOPE, DRIVE_WRITE_SCOPE])) return json(res, 403, { error: { message: "Missing Drive read scope" } });
        return json(res, 200, { fileId: url.pathname.split("/").slice(-2)[0], mimeType: url.searchParams.get("mimeType") || "text/plain", content: "mock export" });
      }

      if (url.pathname.startsWith("/google/api/drive/v3/files/")) {
        const account = gmailAccountFromRequest(req, state);
        if (!hasAnyScope(account, [DRIVE_READ_SCOPE, DRIVE_WRITE_SCOPE])) return json(res, 403, { error: { message: "Missing Drive read scope" } });
        return json(res, 200, { id: url.pathname.split("/").pop(), name: "Mock file", mimeType: "text/plain" });
      }

      if (url.pathname.includes("/google/api/v4/spreadsheets/")) {
        const account = gmailAccountFromRequest(req, state);
        if (req.method === "POST" || req.method === "PUT") {
          if (!account.scopes.includes(SHEETS_WRITE_SCOPE)) return json(res, 403, { error: { message: "Missing Sheets write scope" } });
          return json(res, 200, { spreadsheetId: "sheet-1", updatedRows: 1 });
        }
        if (!hasAnyScope(account, [SHEETS_READ_SCOPE, SHEETS_WRITE_SCOPE])) return json(res, 403, { error: { message: "Missing Sheets read scope" } });
        return json(res, 200, { spreadsheetId: "sheet-1", values: [["ok"]] });
      }

      if (url.pathname.includes("/google/api/calendar/v3/")) {
        const account = gmailAccountFromRequest(req, state);
        if (req.method === "POST" || req.method === "PATCH") {
          if (!account.scopes.includes(CALENDAR_WRITE_SCOPE)) return json(res, 403, { error: { message: "Missing Calendar write scope" } });
          return json(res, 200, { id: "event-written", summary: "Mock event" });
        }
        if (!hasAnyScope(account, [CALENDAR_READ_SCOPE, CALENDAR_WRITE_SCOPE])) return json(res, 403, { error: { message: "Missing Calendar read scope" } });
        return json(res, 200, { items: [{ id: "event-1", summary: "Mock event" }], calendars: {} });
      }

      if (url.pathname === "/notion/v1/users/me") {
        if (!isNotionAuthorized(req, state)) return json(res, 401, { message: "Invalid Notion token" });
        return json(res, 200, { id: "bot-id", name: "Mock Notion", bot: { owner: { workspace: "workspace-id" } } });
      }

      if (url.pathname === "/notion/v1/search") {
        if (!isNotionAuthorized(req, state)) return json(res, 401, { message: "Invalid Notion token" });
        return json(res, 200, { results: [{ id: "page-1", object: "page" }] });
      }

      if (url.pathname.startsWith("/notion/v1/pages/")) {
        if (!isNotionAuthorized(req, state)) return json(res, 401, { message: "Invalid Notion token" });
        return json(res, 200, { id: url.pathname.split("/").pop(), object: "page" });
      }

      return json(res, 404, { message: `No mock route for ${url.pathname}` });
    } catch (error) {
      return json(res, 500, { message: error instanceof Error ? error.message : "Mock provider failed" });
    }
  });

  await new Promise((resolve) => server.listen(0, host, resolve));
  const address = server.address();
  const baseUrl = `http://${host}:${address.port}`;
  return {
    baseUrl,
    googleOAuthBaseUrl: `${baseUrl}/google/oauth`,
    googleApiBaseUrl: `${baseUrl}/google/api`,
    notionApiBaseUrl: `${baseUrl}/notion`,
    state,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

function gmailAccountFromRequest(req, state) {
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const account = Object.values(state.codes).find((item) => item.access_token === token || item.access_token.replace("access", "refreshed-access") === token);
  const selected = account || state.codes["gmail-readonly"];
  return {
    ...selected,
    scopes: String(selected.scope || "").split(/\s+/).filter(Boolean),
  };
}

function isNotionAuthorized(req, state) {
  return String(req.headers.authorization || "") === `Bearer ${state.notionToken}`;
}

function hasAnyScope(account, scopes) {
  return scopes.some((scope) => account.scopes.includes(scope));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function json(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}
