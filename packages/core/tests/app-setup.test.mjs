import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ArmorerCoreStorage, applyNanoclawSetup, applyOpenclawSetup, nanoclawSetupSummary, readRegistry, startLifecycleJob } from "../dist/index.js";

test("NanoClaw setup provisions OneCLI metadata without writing provider or runtime token env", async () => {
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
else if (args[0] === "secrets" && args[1] === "list") emit({ secrets: [] });
else if (args[0] === "secrets" && args[1] === "create") emit({ id: "secret-1", name: "nanoclaw-nanoclaw/ANTHROPIC_API_KEY" });
else if (args[0] === "agents" && args[1] === "set-secrets") emit({ ok: true });
else if (args[0] === "agents" && args[1] === "set-secret-mode") emit({ ok: true });
else if (args[0] === "config" && args[1] === "set") emit({ ok: true });
else if (args[0] === "config" && args[1] === "get") emit({ value: "https://proxy.onecli.test" });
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
        anthropicApiKey: "sk-ant-test",
        credentialGateway: "local"
      },
      { configDir, storage, oneCli: { command: fakeOneCli } }
    );
    assert.equal(applied.ok, true);

    const env = await readFile(join(installDir, ".env"), "utf8");
    assert.match(env, /ONECLI_DISABLED=0/);
    assert.match(env, /NANOCLAW_ONECLI_DISABLED=0/);
    assert.doesNotMatch(env, /ANTHROPIC_API_KEY=/);
    assert.doesNotMatch(env, /NANOCLAW_ONECLI_API_TOKEN=/);
    assert.doesNotMatch(env, /ONECLI_API_KEY=/);
    assert.equal(applied.onecli.metadata.agent_id, "agent-1");
    assert.equal(applied.onecli.metadata.secret_ids.ANTHROPIC_API_KEY, "secret-1");
    const registry = await readRegistry(configDir);
    assert.equal(registry.nanoclaw.onecli.secret_ids.ANTHROPIC_API_KEY, "secret-1");
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw run injects a freshly minted OneCLI token without changing .env", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-run-onecli-"));
  const previousOneCliBin = process.env.ONECLI_BIN;
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    await mkdir(configDir, { recursive: true });
    await mkdir(installDir, { recursive: true });
    await writeFile(join(installDir, ".env"), "NANOCLAW_DISPLAY_NAME=Operator\n");
    const runCommand = `node -e "require('fs').writeFileSync('runtime-env.json', JSON.stringify({ token: process.env.NANOCLAW_ONECLI_API_TOKEN, proxy: process.env.HTTPS_PROXY }))"`;
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        nanoclaw: {
          name: "nanoclaw",
          install_path: installDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          run_commands: [{ category: "run", service: "host", command: runCommand }],
          app_config_state: {},
          onecli: {
            agent_id: "agent-1",
            agent_identifier: "nanoclaw-nanoclaw",
            selective: true,
            secret_ids: { ANTHROPIC_API_KEY: "secret-1" },
            api_host: "https://proxy.onecli.test",
            last_provisioned_at: "2026-05-13T00:00:00.000Z"
          }
        }
      })
    );
    const fakeOneCli = join(root, "onecli");
    await writeFile(
      fakeOneCli,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "status") process.stdout.write(JSON.stringify({ authenticated: true }));
else if (args[0] === "agents" && args[1] === "regenerate-token") process.stdout.write(JSON.stringify({ token: "aoc-runtime-token" }));
else { console.error("unexpected command", args.join(" ")); process.exit(2); }
`,
      { mode: 0o755 }
    );
    process.env.ONECLI_BIN = fakeOneCli;

    const storage = new ArmorerCoreStorage({ configDir });
    const run = await startLifecycleJob({ action: "run", agent: "nanoclaw", storage, mode: "foreground", waitForCompletion: true });
    assert.equal(run.ok, true);
    const runtime = JSON.parse(await readFile(join(installDir, "runtime-env.json"), "utf8"));
    assert.equal(runtime.token, "aoc-runtime-token");
    assert.equal(runtime.proxy, "https://proxy.onecli.test");
    const env = await readFile(join(installDir, ".env"), "utf8");
    assert.doesNotMatch(env, /aoc-runtime-token/);
  } finally {
    if (previousOneCliBin === undefined) delete process.env.ONECLI_BIN;
    else process.env.ONECLI_BIN = previousOneCliBin;
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw setup can provision generic provider-routed secrets", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-generic-onecli-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    const callsPath = join(root, "onecli-calls.jsonl");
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
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + "\\n");
const emit = (value) => process.stdout.write(JSON.stringify(value));
if (args[0] === "auth" && args[1] === "status") emit({ authenticated: true });
else if (args[0] === "agents" && args[1] === "list") emit({ agents: [] });
else if (args[0] === "agents" && args[1] === "create") emit({ id: "agent-1", identifier: "nanoclaw-nanoclaw" });
else if (args[0] === "secrets" && args[1] === "list") emit({ secrets: [] });
else if (args[0] === "secrets" && args[1] === "create") emit({ id: args.some((arg) => arg.includes("OPENAI_API_KEY")) ? "secret-openai" : "secret-custom" });
else if (args[0] === "agents" && args[1] === "set-secrets") emit({ ok: true });
else if (args[0] === "agents" && args[1] === "set-secret-mode") emit({ ok: true });
else if (args[0] === "config" && args[1] === "get") emit({ value: "https://proxy.onecli.test" });
else { console.error("unexpected command", args.join(" ")); process.exit(2); }
`,
      { mode: 0o755 }
    );

    const storage = new ArmorerCoreStorage({ configDir });
    const applied = await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "codex",
        model: "gpt-5.4",
        providerApiKey: "sk-openai-test"
      },
      { configDir, storage, oneCli: { command: fakeOneCli } }
    );
    assert.equal(applied.ok, true);
    assert.equal(applied.onecli.metadata.secret_ids.OPENAI_API_KEY, "secret-openai");

    const env = await readFile(join(installDir, ".env"), "utf8");
    assert.doesNotMatch(env, /OPENAI_API_KEY=/);
    assert.doesNotMatch(env, /ONECLI_API_KEY=/);

    const calls = (await readFile(callsPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(
      calls.find((args) => args[0] === "secrets" && args[1] === "create"),
      [
        "secrets",
        "create",
        "--name",
        "nanoclaw-nanoclaw/OPENAI_API_KEY",
        "--value",
        "sk-openai-test",
        "--type",
        "generic",
        "--host-pattern",
        "api.openai.com",
        "--header-name",
        "Authorization",
        "--value-format",
        "Bearer {value}"
      ]
    );
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("OpenClaw and NanoClaw setup support Minimax provider secrets", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-minimax-setup-"));
  try {
    const configDir = join(root, "config");
    const openclawDir = join(root, "openclaw");
    const nanoclawDir = join(root, "nanoclaw");
    const callsPath = join(root, "onecli-calls.jsonl");
    await mkdir(configDir, { recursive: true });
    await mkdir(openclawDir, { recursive: true });
    await mkdir(nanoclawDir, { recursive: true });
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        openclaw: {
          name: "openclaw",
          install_path: openclawDir,
          agent_id: "openclaw",
          install_type: "docker-compose",
          app_config_state: {}
        },
        nanoclaw: {
          name: "nanoclaw",
          install_path: nanoclawDir,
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
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + "\\n");
const emit = (value) => process.stdout.write(JSON.stringify(value));
if (args[0] === "auth" && args[1] === "status") emit({ authenticated: true });
else if (args[0] === "agents" && args[1] === "list") emit({ agents: [] });
else if (args[0] === "agents" && args[1] === "create") emit({ id: "agent-minimax", identifier: "nanoclaw-nanoclaw" });
else if (args[0] === "secrets" && args[1] === "list") emit({ secrets: [] });
else if (args[0] === "secrets" && args[1] === "create") emit({ id: "secret-minimax" });
else if (args[0] === "agents" && args[1] === "set-secrets") emit({ ok: true });
else if (args[0] === "agents" && args[1] === "set-secret-mode") emit({ ok: true });
else if (args[0] === "config" && args[1] === "get") emit({ value: "https://proxy.onecli.test" });
else { console.error("unexpected command", args.join(" ")); process.exit(2); }
`,
      { mode: 0o755 }
    );

    const storage = new ArmorerCoreStorage({ configDir });
    const openclaw = await applyOpenclawSetup(
      "openclaw",
      {
        provider: "minimax",
        model: "MiniMax-M2.7",
        providerApiKey: "sk-minimax-test",
        telegramEnabled: false
      },
      { configDir, storage, secretBackend: "local" }
    );
    assert.equal(openclaw.ok, true);
    assert.match(await readFile(join(openclawDir, ".env"), "utf8"), /MINIMAX_API_KEY=sk-minimax-test/);

    const nanoclaw = await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "minimax",
        model: "MiniMax-M2.7",
        providerApiKey: "sk-minimax-test"
      },
      { configDir, storage, oneCli: { command: fakeOneCli } }
    );
    assert.equal(nanoclaw.ok, true);
    assert.equal(nanoclaw.onecli.metadata.secret_ids.MINIMAX_API_KEY, "secret-minimax");
    const nanoclawEnv = await readFile(join(nanoclawDir, ".env"), "utf8");
    assert.doesNotMatch(nanoclawEnv, /MINIMAX_API_KEY=/);

    const calls = (await readFile(callsPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(
      calls.find((args) => args[0] === "secrets" && args[1] === "create"),
      [
        "secrets",
        "create",
        "--name",
        "nanoclaw-nanoclaw/MINIMAX_API_KEY",
        "--value",
        "sk-minimax-test",
        "--type",
        "generic",
        "--host-pattern",
        "api.minimax.io",
        "--header-name",
        "Authorization",
        "--value-format",
        "Bearer {value}"
      ]
    );
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw setup accepts explicit routed providerSecrets", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-explicit-onecli-"));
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
else if (args[0] === "secrets" && args[1] === "list") emit({ secrets: [] });
else if (args[0] === "secrets" && args[1] === "create") emit({ id: "secret-custom" });
else if (args[0] === "agents" && args[1] === "set-secrets") emit({ ok: true });
else if (args[0] === "agents" && args[1] === "set-secret-mode") emit({ ok: true });
else if (args[0] === "config" && args[1] === "get") emit({ value: "https://proxy.onecli.test" });
else { console.error("unexpected command", args.join(" ")); process.exit(2); }
`,
      { mode: 0o755 }
    );

    const storage = new ArmorerCoreStorage({ configDir });
    const applied = await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "ollama",
        model: "llama3.1",
        providerSecrets: [
          {
            key: "CUSTOM_PROVIDER_KEY",
            value: "custom-secret",
            type: "generic",
            hostPattern: "api.example.test",
            headerName: "X-API-Key",
            valueFormat: "{value}"
          }
        ]
      },
      { configDir, storage, oneCli: { command: fakeOneCli } }
    );
    assert.equal(applied.ok, true);
    assert.equal(applied.onecli.metadata.secret_ids.CUSTOM_PROVIDER_KEY, "secret-custom");
    const env = await readFile(join(installDir, ".env"), "utf8");
    assert.doesNotMatch(env, /CUSTOM_PROVIDER_KEY=/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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
        model: "claude-sonnet-4-6",
        anthropicApiKey: "sk-ant-test"
      },
      { configDir, storage, oneCli: { command: fakeOneCli } }
    );
    assert.equal(applied.ok, false);
    assert.match(applied.message, /onecli auth login/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
