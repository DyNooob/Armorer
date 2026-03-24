const http = require("http");
const next = require("next");
const httpProxy = require("http-proxy");

const dev = process.env.NODE_ENV !== "production";
const hostname = process.env.HOSTNAME || "0.0.0.0";
const port = Number(process.env.PORT || 3000);
const apiBase = String(process.env.ARMORER_API_BASE || "http://host.docker.internal:8788").replace(/\/+$/, "");
const apiWsBase = apiBase.replace(/^http/i, "ws");
const nativePrefix = "/native/openclaw/";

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
  if (!raw.startsWith(nativePrefix)) return null;
  const rest = raw.slice(nativePrefix.length);
  const slashIndex = rest.indexOf("/");
  const alias = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
  const suffix = slashIndex === -1 ? "/" : `/${rest.slice(slashIndex + 1)}`;
  return {
    alias: decodeURIComponent(alias),
    suffix: suffix === "//" ? "/" : suffix,
  };
}

async function proxyHttp(req, res) {
  const parts = splitNativePath(req.url || "");
  if (!parts) {
    return handle(req, res);
  }
  try {
    req.url = `/api/openclaw/native-ui/${encodeURIComponent(parts.alias)}${parts.suffix || "/"}`;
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
    req.url = `/api/openclaw/native-ui/${encodeURIComponent(parts.alias)}${parts.suffix || "/"}`;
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
    server.listen(port, hostname, () => {
      console.log(`> Ready on http://${hostname}:${port}`);
    });
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
