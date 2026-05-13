import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ensureOneCliManagedAgent, normalizeOneCliAgentIdentifier } from "../dist/index.js";

test("OneCLI managed agent provisioning uses CLI JSON defaults and selective secret routing", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-onecli-helper-"));
  try {
    const callsPath = join(root, "calls.jsonl");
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
else if (args[0] === "agents" && args[1] === "create") emit({ id: "agent-1", identifier: args[args.indexOf("--identifier") + 1] });
else if (args[0] === "secrets" && args[1] === "list") emit({ secrets: [] });
else if (args[0] === "secrets" && args[1] === "create") emit({ id: "secret-1" });
else if (args[0] === "agents" && args[1] === "set-secrets") emit({ ok: true });
else if (args[0] === "agents" && args[1] === "set-secret-mode") emit({ ok: true });
else if (args[0] === "config" && args[1] === "get") emit({ value: "https://api.onecli.test" });
else { console.error("unexpected", args.join(" ")); process.exit(2); }
`,
      { mode: 0o755 }
    );

    const metadata = await ensureOneCliManagedAgent({
      command: fakeOneCli,
      identifier: "NanoClaw Alias With A Very Long Identifier That Needs A Stable Hash",
      name: "NanoClaw Test",
      providerSecrets: [
        {
          key: "ANTHROPIC_API_KEY",
          value: "sk-ant-test",
          type: "anthropic",
          hostPattern: "api.anthropic.com"
        }
      ]
    });

    assert.equal(metadata.agent_id, "agent-1");
    assert.equal(metadata.secret_ids.ANTHROPIC_API_KEY, "secret-1");
    assert.equal(metadata.selective, true);
    assert.equal("token" in metadata, false);

    const calls = (await readFile(callsPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(calls[1], ["agents", "list", "--fields", "id,identifier,name", "--max", "100"]);
    assert.equal(calls.some((args) => args.includes("--json")), false);
    assert.deepEqual(
      calls.find((args) => args[0] === "secrets" && args[1] === "create"),
      [
        "secrets",
        "create",
        "--name",
        `${metadata.agent_identifier}/ANTHROPIC_API_KEY`,
        "--value",
        "sk-ant-test",
        "--type",
        "anthropic",
        "--host-pattern",
        "api.anthropic.com"
      ]
    );
    assert.deepEqual(calls.find((args) => args[0] === "agents" && args[1] === "set-secrets"), ["agents", "set-secrets", "--id", "agent-1", "--secret-ids", "secret-1"]);
    assert.deepEqual(calls.find((args) => args[0] === "agents" && args[1] === "set-secret-mode"), ["agents", "set-secret-mode", "--id", "agent-1", "selective"]);
    assert.deepEqual(calls.find((args) => args[0] === "config" && args[1] === "get"), ["config", "get", "api-host"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OneCLI identifiers are capped at 50 characters with a stable hash", () => {
  const identifier = normalizeOneCliAgentIdentifier("NanoClaw Alias With A Very Long Identifier That Needs A Stable Hash");
  assert.equal(identifier.length <= 50, true);
  assert.match(identifier, /^[a-z0-9-]+-[a-f0-9]{8}$/);
  assert.equal(identifier, normalizeOneCliAgentIdentifier("NanoClaw Alias With A Very Long Identifier That Needs A Stable Hash"));
});

test("OneCLI managed agent provisioning surfaces auth-required and missing-binary errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-onecli-errors-"));
  try {
    const unauthOneCli = join(root, "onecli-unauth");
    await writeFile(
      unauthOneCli,
      `#!/usr/bin/env node
console.error(JSON.stringify({ code: "AUTH_REQUIRED", error: "Unauthorized" }));
process.exit(1);
`,
      { mode: 0o755 }
    );
    await assert.rejects(
      () => ensureOneCliManagedAgent({ command: unauthOneCli, identifier: "nanoclaw-test", name: "NanoClaw Test", providerSecrets: [] }),
      /onecli auth login/
    );
    await assert.rejects(
      () => ensureOneCliManagedAgent({ command: join(root, "missing-onecli"), identifier: "nanoclaw-test", name: "NanoClaw Test", providerSecrets: [] }),
      /OneCLI is not installed/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
