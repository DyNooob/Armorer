import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  agentBrowserStatus,
  runAgentBrowserCommand,
  syncAgentBrowserAuthProfile,
  ArmorerConfigStore
} from "../dist/index.js";

test("agent-browser status reports version and doctor readiness", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-agent-browser-status-"));
  try {
    const calls = [];
    const status = await agentBrowserStatus({
      configDir,
      execFile: async (file, args, options) => {
        calls.push({ file, args, env: options.env });
        if (args.join(" ") === "--version") return { stdout: "agent-browser 0.27.1\n", stderr: "" };
        if (args.join(" ") === "doctor --offline --quick --json") return { stdout: "{\"ok\":true}\n", stderr: "" };
        throw new Error(`unexpected ${file} ${args.join(" ")}`);
      }
    });
    assert.equal(status.available, true);
    assert.equal(status.doctor_ok, true);
    assert.match(status.version, /0\.27\.1/);
    assert.equal(calls[0].env.AGENT_BROWSER_CONTENT_BOUNDARIES, "1");
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("agent-browser wrapper allows browser interaction but denies destructive state commands", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-agent-browser-deny-"));
  try {
    const click = await runAgentBrowserCommand({
      configDir,
      ownerAlias: "nanoclaw",
      args: ["click", ".primary"],
      execFile: async (_file, args) => {
        assert.equal(args.join(" "), "click .primary");
        return { stdout: "clicked\n", stderr: "" };
      }
    });
    assert.equal(click.ok, true);

    const denied = await runAgentBrowserCommand({
      configDir,
      ownerAlias: "nanoclaw",
      args: ["state", "clear", "--all"],
      execFile: async () => {
        throw new Error("should not execute destructive command");
      }
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.status, "policy_denied");

    const allowed = await runAgentBrowserCommand({
      configDir,
      ownerAlias: "nanoclaw",
      args: ["snapshot", "--json"],
      execFile: async (_file, args, options) => {
        assert.equal(options.env.AGENT_BROWSER_SESSION_NAME, "nanoclaw");
        assert.equal(args.join(" "), "snapshot --json");
        return { stdout: "{\"text\":\"ok\"}\n", stderr: "" };
      }
    });
    assert.equal(allowed.ok, true);
    assert.deepEqual(allowed.json, { text: "ok" });
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("agent-browser auth sync uses Armorer Vault and redacts secrets", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-agent-browser-auth-"));
  try {
    await mkdir(configDir, { recursive: true });
    const store = new ArmorerConfigStore({ configDir, secretBackend: "local" });
    await store.saveToVault("NANOCLAW__REDDIT_USERNAME_SECRET", "reddit-user", { aliases: ["REDDIT_USERNAME"] });
    await store.saveToVault("NANOCLAW__REDDIT_PASSWORD", "reddit-password", { aliases: ["REDDIT_PASSWORD"] });
    const binDir = join(configDir, "bin");
    await mkdir(binDir, { recursive: true });
    await writeFile(
      join(binDir, "agent-browser"),
      "#!/usr/bin/env node\nlet input=''; process.stdin.on('data', c => input += c); process.stdin.on('end', () => { if (!input.includes('reddit-password')) process.exit(2); console.log('saved auth profile'); });\n",
      "utf8"
    );
    await chmod(join(binDir, "agent-browser"), 0o755);
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        nanoclaw: {
          name: "nanoclaw",
          install_path: "/tmp/nanoclaw",
          agent_id: "nanoclaw",
          install_type: "host-process",
          armorer_vault: {
            secret_keys: {
              REDDIT_USERNAME: "NANOCLAW__REDDIT_USERNAME_SECRET",
              REDDIT_PASSWORD: "NANOCLAW__REDDIT_PASSWORD"
            }
          }
        }
      })
    );

    const result = await syncAgentBrowserAuthProfile({
      configDir,
      agentAlias: "nanoclaw",
      service: "reddit",
      loginUrl: "https://www.reddit.com/login",
      env: {
        PATH: `${binDir}:${process.env.PATH || ""}`
      },
      timeoutMs: 5000
    });

    assert.equal(result.ok, true);
    assert.equal(result.secrets_exposed, false);
    assert.doesNotMatch(JSON.stringify(result), /reddit-password/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});
