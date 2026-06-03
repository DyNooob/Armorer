const http = require("http");
const next = require("next");
const httpProxy = require("http-proxy");
const fs = require("fs");

const dev = process.env.ARMORER_UI_DEV === "1" || process.env.NODE_ENV === "development";
const runningInContainer = fs.existsSync("/.dockerenv");
const hostname = process.env.ARMORER_UI_HOST || process.env.HOST || (runningInContainer ? "0.0.0.0" : "127.0.0.1");
const port = Number(process.env.PORT || 3000);
const apiBase = String(process.env.ARMORER_API_BASE || "http://host.docker.internal:8788").replace(/\/+$/, "");
const apiWsBase = apiBase.replace(/^http/i, "ws");
const uiApiToken = String(process.env.ARMORER_UI_API_TOKEN || process.env.ARMORER_UI_DEFAULT_TOKEN || "").trim();
const uiTokenHeader = "x-armorer-ui-token";
const nativeRoutes = [
  { prefix: "/native/openclaw/", upstreamPrefix: "/api/openclaw/native-ui/" },
  { prefix: "/native/influencerpy/", upstreamPrefix: "/api/influencerpy/dashboard/" },
];

function logFatal(label, error) {
  const message = error && error.stack ? error.stack : String(error || "unknown error");
  console.error(`[armorer-ui] ${label}: ${message}`);
}

process.on("uncaughtException", (error) => {
  logFatal("uncaught exception", error);
  process.exit(1);
});

process.on("unhandledRejection", (error) => {
  logFatal("unhandled rejection", error);
  process.exit(1);
});

const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();
const proxy = httpProxy.createProxyServer({
  changeOrigin: true,
  ws: true,
  xfwd: true,
});

proxy.on("error", (error, req, res) => {
  const body = JSON.stringify({
    ok: false,
    message: error instanceof Error ? error.message : "Native UI proxy failed.",
  });
  if (res && !res.headersSent) {
    res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
  }
  if (res && !res.writableEnded) {
    res.end(body);
  }
});

function splitNativePath(url) {
  const raw = String(url || "");
  const queryIndex = raw.indexOf("?");
  const pathname = queryIndex === -1 ? raw : raw.slice(0, queryIndex);
  const search = queryIndex === -1 ? "" : raw.slice(queryIndex);
  for (const route of nativeRoutes) {
    if (!pathname.startsWith(route.prefix)) continue;
    const rest = pathname.slice(route.prefix.length);
    const slashIndex = rest.indexOf("/");
    const alias = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
    const suffix = slashIndex === -1 ? "/" : `/${rest.slice(slashIndex + 1)}`;
    return {
      alias: decodeURIComponent(alias),
      suffix: suffix === "//" ? "/" : suffix,
      search,
      upstreamPrefix: route.upstreamPrefix,
    };
  }
  return null;
}

async function proxyHttp(req, res) {
  const parts = splitNativePath(req.url || "");
  if (!parts) {
    return handle(req, res);
  }
  try {
    const normalizedSuffix = parts.suffix === "/" ? "" : (parts.suffix || "");
    req.url = `${parts.upstreamPrefix}${encodeURIComponent(parts.alias)}${normalizedSuffix}${parts.search || ""}`;
    if (uiApiToken) {
      req.headers[uiTokenHeader] = uiApiToken;
    }
    proxy.web(req, res, { target: apiBase });
  } catch (error) {
    const body = JSON.stringify({
      ok: false,
      message: error instanceof Error ? error.message : "Could not reach OpenClaw native UI.",
    });
    res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
    res.end(body);
  }
}

async function proxyWs(req, socket, head) {
  const parts = splitNativePath(req.url || "");
  if (!parts) {
    socket.destroy();
    return;
  }
  try {
    const normalizedSuffix = parts.suffix === "/" ? "" : (parts.suffix || "");
    req.url = `${parts.upstreamPrefix}${encodeURIComponent(parts.alias)}${normalizedSuffix}${parts.search || ""}`;
    if (uiApiToken) {
      req.headers[uiTokenHeader] = uiApiToken;
    }
    proxy.ws(req, socket, head, { target: apiWsBase });
  } catch {
    socket.destroy();
  }
}

app
  .prepare()
  .then(() => {
    const server = http.createServer((req, res) => {
      void proxyHttp(req, res);
    });
    server.on("upgrade", (req, socket, head) => {
      void proxyWs(req, socket, head);
    });
    server.on("error", (error) => {
      logFatal("server error", error);
    });
    server.on("close", () => {
      console.error("[armorer-ui] server closed");
    });
    server.listen(port, hostname, () => {
      console.log(`> Ready on http://${hostname}:${port}`);
    });
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
