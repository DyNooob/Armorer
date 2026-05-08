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
  const source = "https://github.com/ArmorerLabs/Armorer";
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
        --bg: #040605;
        --panel: rgba(14, 19, 17, 0.82);
        --panel-strong: rgba(21, 27, 24, 0.94);
        --line: rgba(98, 214, 154, 0.22);
        --text: #f4f7f4;
        --muted: #a4aea8;
        --dim: #69746d;
        --accent: #62d69a;
        --accent-2: #24c08a;
        --warn: #f0c86a;
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        padding: 28px;
        background:
          radial-gradient(circle at 15% 15%, rgba(98, 214, 154, 0.23), transparent 30rem),
          radial-gradient(circle at 84% 8%, rgba(36, 192, 138, 0.16), transparent 28rem),
          radial-gradient(circle at 50% 100%, rgba(98, 214, 154, 0.1), transparent 34rem),
          linear-gradient(135deg, #030403, #0a0f0c 58%, #020302);
        color: var(--text);
        font: 16px/1.55 "Avenir Next", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      body::before {
        content: "";
        position: fixed;
        inset: 0;
        pointer-events: none;
        background-image:
          linear-gradient(rgba(255,255,255,0.025) 1px, transparent 1px),
          linear-gradient(90deg, rgba(255,255,255,0.025) 1px, transparent 1px);
        background-size: 54px 54px;
        mask-image: linear-gradient(to bottom, black, transparent 78%);
      }
      main { width: min(1120px, 100%); margin: 0 auto; }
      nav {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 18px;
        margin-bottom: 54px;
      }
      .brand, .badge, .pill {
        display: inline-flex;
        align-items: center;
        gap: 10px;
      }
      .brand {
        color: var(--text);
        font-weight: 700;
        letter-spacing: -0.02em;
        text-decoration: none;
      }
      .mark {
        width: 34px;
        height: 34px;
        display: grid;
        place-items: center;
        border: 1px solid var(--line);
        border-radius: 12px;
        background: rgba(98, 214, 154, 0.08);
        box-shadow: inset 0 0 18px rgba(98, 214, 154, 0.08);
      }
      .mark svg { width: 20px; height: 20px; }
      .toplink {
        color: var(--muted);
        text-decoration: none;
        font-size: 14px;
      }
      .toplink:hover { color: var(--accent); }
      .hero {
        display: grid;
        grid-template-columns: minmax(0, 1.05fr) minmax(340px, 0.75fr);
        gap: 28px;
        align-items: stretch;
      }
      .panel {
        position: relative;
        overflow: hidden;
        border: 1px solid var(--line);
        border-radius: 34px;
        background: var(--panel);
        box-shadow: 0 34px 120px rgba(0, 0, 0, 0.48);
        backdrop-filter: blur(18px);
      }
      .copy {
        padding: clamp(28px, 6vw, 58px);
      }
      .copy::after {
        content: "";
        position: absolute;
        width: 330px;
        height: 330px;
        right: -90px;
        top: -120px;
        border-radius: 999px;
        background: radial-gradient(circle, rgba(98, 214, 154, 0.24), transparent 68%);
      }
      .badge {
        width: fit-content;
        color: var(--accent);
        border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
        border-radius: 999px;
        padding: 9px 14px;
        background: rgba(98, 214, 154, 0.08);
        font-size: 14px;
      }
      h1 {
        max-width: 760px;
        margin: 28px 0 18px;
        font-size: clamp(52px, 9vw, 118px);
        line-height: 0.88;
        letter-spacing: -0.085em;
      }
      p {
        max-width: 690px;
        margin: 0 0 28px;
        color: var(--muted);
        font-size: clamp(17px, 2vw, 21px);
      }
      .command {
        margin-top: 34px;
        border: 1px solid rgba(255,255,255,0.1);
        border-radius: 22px;
        background: #151817;
        overflow: hidden;
      }
      .command-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 13px 16px;
        color: var(--dim);
        font-size: 13px;
        border-bottom: 1px solid rgba(255,255,255,0.08);
        background: rgba(255,255,255,0.025);
      }
      .dots { display: inline-flex; gap: 6px; }
      .dots span {
        width: 8px;
        height: 8px;
        border-radius: 999px;
        background: #34413a;
      }
      pre {
        margin: 0;
        overflow-x: auto;
        padding: 22px 20px;
        color: var(--text);
        font-size: clamp(15px, 2vw, 19px);
      }
      code {
        font-family: "SFMono-Regular", ui-monospace, Menlo, Consolas, monospace;
      }
      .meta {
        display: flex;
        flex-wrap: wrap;
        gap: 10px;
        margin-top: 18px;
      }
      .pill {
        border: 1px solid rgba(255,255,255,0.1);
        border-radius: 999px;
        padding: 8px 12px;
        color: var(--muted);
        background: rgba(255,255,255,0.035);
        font-size: 13px;
      }
      .side {
        padding: 24px;
        display: flex;
        flex-direction: column;
        justify-content: space-between;
        gap: 22px;
      }
      .terminal {
        border-radius: 24px;
        background:
          linear-gradient(180deg, rgba(255,255,255,0.055), transparent),
          var(--panel-strong);
        border: 1px solid rgba(255,255,255,0.09);
        padding: 18px;
      }
      .terminal-title {
        display: flex;
        justify-content: space-between;
        color: var(--dim);
        font-size: 12px;
        text-transform: uppercase;
        letter-spacing: 0.18em;
        margin-bottom: 18px;
      }
      .line {
        display: grid;
        grid-template-columns: 24px 1fr;
        gap: 10px;
        padding: 12px 0;
        border-top: 1px solid rgba(255,255,255,0.07);
        color: var(--muted);
      }
      .line:first-of-type { border-top: 0; }
      .num { color: var(--accent); }
      .line strong { color: var(--text); font-weight: 650; }
      .note {
        border: 1px solid rgba(240, 200, 106, 0.2);
        border-radius: 22px;
        padding: 18px;
        background: rgba(240, 200, 106, 0.07);
        color: color-mix(in srgb, var(--warn) 88%, white);
        font-size: 14px;
      }
      a { color: var(--accent); }
      .secondary {
        margin: 16px 0 0;
        color: var(--muted);
        font-size: 14px;
      }
      .footer {
        margin-top: 20px;
        color: var(--dim);
        font-size: 13px;
      }
      @media (max-width: 860px) {
        body { padding: 18px; }
        nav { margin-bottom: 28px; }
        .hero { grid-template-columns: 1fr; }
        .copy { padding: 28px; }
        h1 { letter-spacing: -0.065em; }
      }
    </style>
  </head>
  <body>
    <main>
      <nav>
        <a class="brand" href="https://armorerlabs.com/">
          <span class="mark">
            <svg viewBox="0 0 64 64" aria-hidden="true">
              <path d="M32 6 51 13v16c0 14-8 24-19 29C21 53 13 43 13 29V13L32 6Z" fill="none" stroke="currentColor" stroke-width="6" stroke-linejoin="round" />
            </svg>
          </span>
          Armorer
        </a>
        <a class="toplink" href="${source}">ArmorerLabs/Armorer</a>
      </nav>

      <section class="hero">
        <div class="panel copy">
          <div class="badge">Local-first agent security</div>
          <h1>Install Armorer.</h1>
          <p>
            One command starts the local Armorer control plane, prepares the UI,
            and uses Colima as the macOS container runtime.
          </p>
          <div class="command">
            <div class="command-head">
              <span class="dots"><span></span><span></span><span></span></span>
              <span>terminal</span>
            </div>
            <pre><code>${command}</code></pre>
          </div>
          <p class="secondary">Automated mode: <code>${automated}</code></p>
          <div class="meta">
            <span class="pill">macOS + Linux</span>
            <span class="pill">Colima on macOS</span>
            <span class="pill">Local UI</span>
            <span class="pill">Source: <a href="${source}">ArmorerLabs/Armorer</a></span>
          </div>
        </div>

        <aside class="panel side">
          <div class="terminal">
            <div class="terminal-title">
              <span>What happens</span>
              <span>safe defaults</span>
            </div>
            <div class="line"><span class="num">01</span><span><strong>Install runtime</strong><br />Finds or installs uv, git, Node, Docker CLI, and Colima on macOS.</span></div>
            <div class="line"><span class="num">02</span><span><strong>Start Armorer</strong><br />Clones Armorer into <code>~/.armorer/source</code> and boots the local control plane.</span></div>
            <div class="line"><span class="num">03</span><span><strong>Open the UI</strong><br />Launches the local dashboard so you can install and configure agents.</span></div>
          </div>
          <div class="note">
            Review shell installers before running them in sensitive environments.
            This endpoint serves the public installer from <strong>ArmorerLabs/Armorer</strong>.
          </div>
        </aside>
      </section>

      <div class="footer">
        Browser visitors see this page. Curl receives the shell installer directly.
      </div>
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
