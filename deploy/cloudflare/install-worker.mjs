const INSTALL_SCRIPT_URL =
  "https://raw.githubusercontent.com/ArmorerLabs/Armorer/main/scripts/install.sh";

const FAVICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Cpath d='M32 6 51 13v16c0 14-8 24-19 29C21 53 13 43 13 29V13L32 6Z' fill='none' stroke='%2362d69a' stroke-width='6' stroke-linejoin='round'/%3E%3C/svg%3E";

function wantsShellScript(request) {
  const url = new URL(request.url);
  if (url.searchParams.get("script") === "1") {
    return true;
  }
  const ua = request.headers.get("user-agent") || "";
  if (/\b(curl|wget|httpie|powershell|python-requests)\b/i.test(ua)) {
    return true;
  }
  const accept = request.headers.get("accept") || "";
  return accept && !accept.includes("text/html");
}

function installPage() {
  const command = "curl -fsSL https://armorerlabs.com/install | sh";
  const automated = "curl -fsSL https://armorerlabs.com/install | sh -s -- --yes";
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Install Armorer</title>
    <link rel="icon" href="${FAVICON}" />
    <style>
      :root {
        color-scheme: dark;
        --bg: #060807;
        --panel: #101412;
        --line: #20372e;
        --text: #f4f7f4;
        --muted: #9ca7a0;
        --accent: #62d69a;
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        background:
          radial-gradient(circle at 20% 20%, rgba(98, 214, 154, 0.18), transparent 32rem),
          linear-gradient(135deg, #050706, #0b0f0d 55%, #020302);
        color: var(--text);
        font: 16px/1.55 ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      main {
        width: min(860px, calc(100vw - 32px));
        padding: 40px;
        border: 1px solid var(--line);
        border-radius: 28px;
        background: color-mix(in srgb, var(--panel) 90%, transparent);
        box-shadow: 0 30px 100px rgba(0, 0, 0, 0.45);
      }
      .badge {
        display: inline-flex;
        align-items: center;
        gap: 10px;
        color: var(--accent);
        border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
        border-radius: 999px;
        padding: 8px 14px;
        background: rgba(98, 214, 154, 0.08);
      }
      h1 {
        margin: 24px 0 12px;
        font-size: clamp(48px, 9vw, 92px);
        line-height: 0.94;
        letter-spacing: -0.07em;
      }
      p {
        max-width: 680px;
        margin: 0 0 28px;
        color: var(--muted);
        font-size: 18px;
      }
      pre {
        overflow-x: auto;
        padding: 20px;
        border: 1px solid #2a302d;
        border-radius: 18px;
        background: #151817;
        color: var(--text);
        font-size: clamp(14px, 2vw, 18px);
      }
      a { color: var(--accent); }
      .secondary { margin-top: 14px; color: var(--muted); font-size: 14px; }
    </style>
  </head>
  <body>
    <main>
      <div class="badge">Armorer installer</div>
      <h1>Install Armorer.</h1>
      <p>
        This installs Armorer locally, starts the control-plane UI, and uses Colima
        as the macOS container runtime.
      </p>
      <pre><code>${command}</code></pre>
      <p class="secondary">Automated mode: <code>${automated}</code></p>
      <p class="secondary">
        Source: <a href="https://github.com/ArmorerLabs/Armorer">github.com/ArmorerLabs/Armorer</a>
      </p>
    </main>
  </body>
</html>`;
}

export default {
  async fetch(request) {
    if (wantsShellScript(request)) {
      const upstream = await fetch(INSTALL_SCRIPT_URL, {
        headers: { "user-agent": "armorer-install-worker" },
      });
      if (!upstream.ok) {
        return new Response("Armorer install script is temporarily unavailable.\n", {
          status: 502,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      return new Response(await upstream.text(), {
        headers: {
          "content-type": "text/x-shellscript; charset=utf-8",
          "cache-control": "public, max-age=300",
        },
      });
    }

    return new Response(installPage(), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=300",
      },
    });
  },
};
