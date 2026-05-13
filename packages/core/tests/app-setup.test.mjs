import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ArmorerCoreStorage, applyNanoclawSetup, nanoclawSetupSummary } from "../dist/index.js";

test("NanoClaw setup is OneCLI-only and writes gateway env", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-onecli-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    await mkdir(configDir, { recursive: true });
    await mkdir(installDir, { recursive: true });
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        nanoclaw: {
          name: "nanoclaw",
          install_path: installDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          app_config_state: {}
        }
      })
    );
    const fakeOneCli = join(root, "onecli");
    await writeFile(
      fakeOneCli,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const emit = (value) => process.stdout.write(JSON.stringify(value));
if (args[0] === "auth" && args[1] === "status") emit({ authenticated: true });
else if (args[0] === "agents" && args[1] === "list") emit({ agents: [] });
else if (args[0] === "agents" && args[1] === "create") emit({ id: "agent-1", identifier: "nanoclaw-nanoclaw" });
else if (args[0] === "agents" && args[1] === "regenerate-token") emit({ token: "onecli-token" });
else { console.error("unexpected command", args.join(" ")); process.exit(2); }
`,
      { mode: 0o755 }
    );

    const storage = new ArmorerCoreStorage({ configDir });
    const before = await nanoclawSetupSummary("nanoclaw", { configDir, storage });
    assert.equal(before.environment.credential_gateway, "onecli");
    assert.equal(before.setup.requires_setup, true);
    assert.equal(before.defaults.credential_gateway, "onecli");

    const applied = await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "claude",
        model: "claude-sonnet-4-6",
        onecliApiHost: "https://app.onecli.sh",
        credentialGateway: "local"
      },
      { configDir, storage, oneCli: { command: fakeOneCli } }
    );
    assert.equal(applied.ok, true);

    const env = await readFile(join(installDir, ".env"), "utf8");
    assert.match(env, /ONECLI_DISABLED=0/);
    assert.match(env, /NANOCLAW_ONECLI_DISABLED=0/);
    assert.match(env, /NANOCLAW_ONECLI_API_TOKEN=onecli-token/);
    assert.match(env, /ONECLI_API_KEY=onecli-token/);
    assert.match(env, /NANOCLAW_ONECLI_AGENT_ID=agent-1/);
    assert.match(env, /NANOCLAW_ONECLI_AGENT_IDENTIFIER=nanoclaw-nanoclaw/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw setup reports OneCLI auth recovery without saving partial env", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-onecli-auth-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    await mkdir(configDir, { recursive: true });
    await mkdir(installDir, { recursive: true });
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        nanoclaw: {
          name: "nanoclaw",
          install_path: installDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          app_config_state: {}
        }
      })
    );
    const fakeOneCli = join(root, "onecli");
    await writeFile(
      fakeOneCli,
      `#!/usr/bin/env node
console.error(JSON.stringify({ error: "Unauthorized", code: "AUTH_REQUIRED", action: "onecli auth login" }));
process.exit(1);
`,
      { mode: 0o755 }
    );

    const storage = new ArmorerCoreStorage({ configDir });
    const applied = await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "claude",
        model: "claude-sonnet-4-6"
      },
      { configDir, storage, oneCli: { command: fakeOneCli } }
    );
    assert.equal(applied.ok, false);
    assert.match(applied.message, /onecli auth login/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
