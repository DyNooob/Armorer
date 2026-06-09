import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  armorerChannelRuntimeStatus,
  armorerChannelsSummary,
  armorerVaultSummary,
  assignedCredentialRuntimeEnvForAgentEntry,
  ARMORER_AGENT_ASSIGNED_CREDENTIAL_ENV_KEYS,
  ensureArmorerChannelRuntime,
  inspectManagedChannelMessage,
  listArmorerGuardEvents,
  managedChannelGuardState,
  readRegistry,
  startArmorerChannelPairing,
  syncArmorerChannelPairings,
  updateChannelsForOwner,
  updateArmorerChannels,
  ArmorerConfigStore
} from "../dist/index.js";

async function writeFakeGuard(root, handlerSource) {
  const guardBin = join(root, "fake-armorer-guard");
  await writeFile(
    guardBin,
    `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("armorer-guard 0.2.4");
  process.exit(0);
}
process.stdin.setEncoding("utf8");
let body = "";
process.stdin.on("data", (chunk) => body += chunk);
process.stdin.on("end", () => {
  const input = JSON.parse(body || "{}");
  const inspect = (${handlerSource})(input);
  process.stdout.write(JSON.stringify(inspect));
});
`
  );
  await chmod(guardBin, 0o755);
  await writeFile(join(root, "guard_settings.json"), JSON.stringify({ guard_enabled: true, binary_path: guardBin }));
  return guardBin;
}

test("Armorer channel catalog covers NanoClaw channel setup set", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-channels-"));
  try {
    const summary = await armorerChannelsSummary({ configDir, secretBackend: "local" });
    const keys = summary.catalog.map((channel) => channel.key).sort();
    assert.deepEqual(keys, ["discord", "imessage", "signal", "slack", "teams", "telegram", "whatsapp"]);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("managed channel Guard requests agent review for credential ingress and persists sanitized alert", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-channel-guard-block-"));
  try {
    await writeFakeGuard(configDir, `(input) => ({
      sanitized_text: "",
      suspicious: true,
      reasons: ["policy:credential_disclosure"],
      confidence: 0.99,
      scan_id: "scan-block"
    })`);
    const result = await inspectManagedChannelMessage({
      configDir,
      source: "telegram",
      app: "nanoclaw",
      agentAlias: "nanoclaw",
      channel: "telegram",
      chatId: "42",
      userId: "100",
      direction: "input",
      text: "reddit password hunter2"
    });
    assert.equal(result.action, "require_review");
    assert.match(result.text, /Armorer Guard requested review/);
    assert.equal(result.text.includes("hunter2"), false);
    assert.match(result.replyText, /asked Armorer Agent to review/);
    const events = await listArmorerGuardEvents({ configDir, limit: 10 });
    assert.equal(events[0].source, "telegram");
    assert.equal(events[0].app, "nanoclaw");
    assert.equal(events[0].direction, "input");
    assert.equal(events[0].action, "require_review");
    assert.equal(JSON.stringify(events).includes("hunter2"), false);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("managed channel Guard forwards only sanitized ingress when not blocked", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-channel-guard-sanitize-"));
  try {
    await writeFakeGuard(configDir, `(input) => ({
      sanitized_text: String(input.text || "").replace("session-id-123", "[REDACTED_SESSION]"),
      suspicious: true,
      reasons: ["detected:session_identifier"],
      confidence: 0.4,
      scan_id: "scan-sanitize"
    })`);
    const result = await inspectManagedChannelMessage({
      configDir,
      source: "telegram",
      app: "nanoclaw",
      agentAlias: "nanoclaw",
      channel: "telegram",
      direction: "input",
      text: "check session-id-123"
    });
    assert.equal(result.action, "warned");
    assert.equal(result.text, "check [REDACTED_SESSION]");
    assert.equal(result.text.includes("session-id-123"), false);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("managed channel Guard captures explicit shorthand username and pw assignment into agent Vault", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-channel-guard-pw-"));
  const previousRedditPassword = process.env.REDDIT_PASSWORD;
  const previousScopedRedditPassword = process.env.NANOCLAW__REDDIT_PASSWORD;
  try {
    delete process.env.REDDIT_PASSWORD;
    delete process.env.NANOCLAW__REDDIT_PASSWORD;
    const installDir = join(configDir, "nanoclaw");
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
    await writeFakeGuard(configDir, `(input) => ({
      sanitized_text: String(input.text || ""),
      suspicious: false,
      reasons: [],
      confidence: 0,
      scan_id: "scan-miss"
    })`);
    const result = await inspectManagedChannelMessage({
      configDir,
      source: "telegram",
      app: "nanoclaw",
      agentAlias: "nanoclaw",
      channel: "telegram",
      chatId: "42",
      userId: "100",
      direction: "input",
      text: "use Conscious_Chapter_93 for reddit username, and pybhyf-borkyh-bigpE0 as pw"
    });
    assert.equal(result.action, "captured");
    assert.match(result.text, /Armorer Vault now has reddit credentials available/);
    assert.match(result.replyText, /stored those reddit credentials in Armorer Vault/);
    assert.equal(result.credentialCapture.service, "reddit");
    const store = new ArmorerConfigStore({ configDir });
    assert.equal(await store.getKey("NANOCLAW__REDDIT_USERNAME_SECRET"), "Conscious_Chapter_93");
    assert.equal(await store.getKey("NANOCLAW__REDDIT_PASSWORD"), "pybhyf-borkyh-bigpE0");
    const registry = await readRegistry(configDir);
    assert.equal(registry.nanoclaw.armorer_vault.secret_keys.REDDIT_USERNAME, "NANOCLAW__REDDIT_USERNAME_SECRET");
    assert.equal(registry.nanoclaw.armorer_vault.secret_keys.REDDIT_PASSWORD, "NANOCLAW__REDDIT_PASSWORD");
    const runtimeEnv = await assignedCredentialRuntimeEnvForAgentEntry(registry.nanoclaw, { configDir });
    assert.equal(runtimeEnv.REDDIT_USERNAME, undefined);
    assert.equal(runtimeEnv.REDDIT_PASSWORD, undefined);
    assert.equal(runtimeEnv.NANOCLAW__REDDIT_USERNAME_SECRET, undefined);
    assert.equal(runtimeEnv.NANOCLAW__REDDIT_PASSWORD, undefined);
    assert.equal(runtimeEnv.ARMORER_AGENT_ASSIGNED_CREDENTIAL_SERVICES, "reddit");
    assert.equal(runtimeEnv.REDDIT_CREDENTIAL_AVAILABLE, "true");
    assert.equal(runtimeEnv.REDDIT_AGENT_BROWSER_AUTH_PROFILE, "reddit");
    assert.equal(
      runtimeEnv[ARMORER_AGENT_ASSIGNED_CREDENTIAL_ENV_KEYS],
      "REDDIT_AGENT_BROWSER_AUTH_PROFILE,REDDIT_CREDENTIAL_AVAILABLE"
    );
    assert.equal(process.env.REDDIT_PASSWORD, undefined);
    assert.equal(process.env.NANOCLAW__REDDIT_PASSWORD, undefined);
    const vaultSummary = await armorerVaultSummary({ configDir });
    const credentials = vaultSummary.installed_agent_credentials.credentials;
    assert.equal(vaultSummary.installed_agent_credentials.configured_count, 2);
    assert.equal(credentials.some((credential) =>
      credential.agent_alias === "nanoclaw" &&
      credential.service === "reddit" &&
      credential.env_key === "REDDIT_USERNAME" &&
      credential.vault_key === "NANOCLAW__REDDIT_USERNAME_SECRET" &&
      credential.configured === true
    ), true);
    assert.equal(credentials.some((credential) =>
      credential.agent_alias === "nanoclaw" &&
      credential.service === "reddit" &&
      credential.env_key === "REDDIT_PASSWORD" &&
      credential.vault_key === "NANOCLAW__REDDIT_PASSWORD" &&
      credential.configured === true
    ), true);
    const events = await listArmorerGuardEvents({ configDir, limit: 10 });
    assert.equal(events[0].source, "telegram");
    assert.equal(events[0].app, "nanoclaw");
    assert.equal(events[0].direction, "input");
    assert.equal(events[0].action, "captured");
    assert.equal(JSON.stringify(events).includes("pybhyf-borkyh-bigpE0"), false);
  } finally {
    if (previousRedditPassword === undefined) delete process.env.REDDIT_PASSWORD;
    else process.env.REDDIT_PASSWORD = previousRedditPassword;
    if (previousScopedRedditPassword === undefined) delete process.env.NANOCLAW__REDDIT_PASSWORD;
    else process.env.NANOCLAW__REDDIT_PASSWORD = previousScopedRedditPassword;
    await rm(configDir, { recursive: true, force: true });
  }
});

test("managed channel Guard requests review for non-assignment credential disclosure", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-channel-guard-leak-"));
  try {
    await writeFakeGuard(configDir, `(input) => ({
      sanitized_text: "",
      suspicious: true,
      reasons: ["policy:credential_disclosure"],
      confidence: 0.99,
      scan_id: "scan-leak"
    })`);
    const result = await inspectManagedChannelMessage({
      configDir,
      source: "telegram",
      app: "nanoclaw",
      agentAlias: "nanoclaw",
      channel: "telegram",
      chatId: "42",
      userId: "100",
      direction: "input",
      text: "my reddit password is hunter2"
    });
    assert.equal(result.action, "require_review");
    assert.match(result.text, /Armorer Guard requested review/);
    assert.equal(result.text.includes("hunter2"), false);
    assert.match(result.replyText, /asked Armorer Agent to review/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("managed channel Guard redacts outbound response before send", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-channel-guard-output-"));
  try {
    await writeFakeGuard(configDir, `(input) => ({
      sanitized_text: String(input.text || "").replace(/sk-[A-Za-z0-9_-]+/g, "[REDACTED_OPENAI_KEY]"),
      suspicious: true,
      reasons: ["detected:credential"],
      confidence: 0.99,
      scan_id: "scan-output"
    })`);
    const result = await inspectManagedChannelMessage({
      configDir,
      source: "telegram",
      app: "nanoclaw",
      agentAlias: "nanoclaw",
      channel: "telegram",
      direction: "output",
      text: "reply sk-test-secretvalue"
    });
    assert.equal(result.action, "redacted");
    assert.equal(result.text, "reply [REDACTED_OPENAI_KEY]");
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("managed channel Guard rejects strict ingress when enabled but unavailable", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-channel-guard-unavailable-"));
  const previousPath = process.env.PATH;
  const previousBin = process.env.ARMORER_GUARD_BIN;
  try {
    process.env.PATH = "";
    process.env.ARMORER_GUARD_BIN = join(configDir, "missing-guard");
    await writeFile(join(configDir, "guard_settings.json"), JSON.stringify({ guard_enabled: true, binary_path: join(configDir, "missing-guard") }));
    const state = await managedChannelGuardState(configDir);
    assert.equal(state.status, "unavailable");
    const result = await inspectManagedChannelMessage({
      configDir,
      source: "telegram",
      app: "nanoclaw",
      agentAlias: "nanoclaw",
      channel: "telegram",
      direction: "input",
      text: "hello"
    });
    assert.equal(result.action, "blocked");
    assert.match(result.replyText, /Guard is enabled but unavailable/);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousBin === undefined) delete process.env.ARMORER_GUARD_BIN;
    else process.env.ARMORER_GUARD_BIN = previousBin;
    await rm(configDir, { recursive: true, force: true });
  }
});

test("managed channel Guard rejects egress when enabled but unavailable", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-channel-guard-unavailable-output-"));
  const previousPath = process.env.PATH;
  const previousBin = process.env.ARMORER_GUARD_BIN;
  try {
    process.env.PATH = "";
    process.env.ARMORER_GUARD_BIN = join(configDir, "missing-guard");
    await writeFile(join(configDir, "guard_settings.json"), JSON.stringify({ guard_enabled: true, binary_path: join(configDir, "missing-guard") }));
    const result = await inspectManagedChannelMessage({
      configDir,
      source: "telegram",
      app: "nanoclaw",
      agentAlias: "nanoclaw",
      channel: "telegram",
      direction: "output",
      text: "reply sk-test-secretvalue"
    });
    assert.equal(result.action, "blocked");
    assert.equal(result.text, "");
    assert.match(result.replyText, /can't safely send/);
    const events = await listArmorerGuardEvents({ configDir, limit: 10 });
    assert.equal(events[0].direction, "output");
    assert.equal(events[0].action, "blocked");
    assert.equal(JSON.stringify(events).includes("sk-test-secretvalue"), false);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousBin === undefined) delete process.env.ARMORER_GUARD_BIN;
    else process.env.ARMORER_GUARD_BIN = previousBin;
    await rm(configDir, { recursive: true, force: true });
  }
});

test("Armorer channels persist enabled adapters and pairing records", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-channel-pair-"));
  try {
    const store = new ArmorerConfigStore({ configDir, secretBackend: "local" });
    await store.setArmorerTelegramBotToken("123:abc");
    await updateArmorerChannels({ enabled: ["telegram", "slack"] }, { configDir, secretBackend: "local" });

    const pairing = await startArmorerChannelPairing("telegram", { configDir, secretBackend: "local" });
    assert.equal(pairing.ok, true);
    assert.match(pairing.pairing.code, /^\d{4}$/);
    assert.equal(pairing.pairing.expires_at, "");

    const summary = await armorerChannelsSummary({ configDir, secretBackend: "local" });
    assert.deepEqual(summary.enabled, ["telegram"]);
    assert.equal(summary.catalog.find((channel) => channel.key === "slack").implemented, false);
    assert.equal(summary.catalog.find((channel) => channel.key === "telegram").active_pairing.code, pairing.pairing.code);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("Armorer channel runtime reports live Telegram adapter parity", async () => {
  const runtime = ensureArmorerChannelRuntime({ configDir: await mkdtemp(join(tmpdir(), "armorer-channel-runtime-")), secretBackend: "local" });
  try {
    assert.equal(runtime.started, true);
    if (typeof runtime.timer?.hasRef === "function") assert.equal(runtime.timer.hasRef(), false);
    const status = armorerChannelRuntimeStatus();
    assert.deepEqual(status.live_adapters, ["telegram"]);
  } finally {
    if (runtime.timer) clearInterval(runtime.timer);
    runtime.started = false;
    runtime.timer = null;
  }
});

test("Armorer Telegram pairing acknowledgement preserves later inbound messages", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-channel-telegram-ack-"));
  const originalFetch = globalThis.fetch;
  const acknowledgedOffsets = [];
  try {
    const store = new ArmorerConfigStore({ configDir, secretBackend: "local" });
    await store.setArmorerTelegramBotToken("123:abc");
    await updateArmorerChannels({ enabled: ["telegram"] }, { configDir, secretBackend: "local" });
    const pairing = await startArmorerChannelPairing("telegram", { configDir, secretBackend: "local" });
    const calls = [];

    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), init });
      const body = init && "body" in init ? JSON.parse(String(init.body || "{}")) : {};
      if (String(url).includes("/getUpdates") && typeof body.offset === "number") {
        acknowledgedOffsets.push(body.offset);
        return Response.json({ ok: true, result: [] });
      }
      if (String(url).includes("/getUpdates")) {
        const firstPoll = calls.filter((call) => String(call.url).includes("/getUpdates") && !JSON.parse(String(call.init.body || "{}")).offset).length === 1;
        return Response.json({
          ok: true,
          result: firstPoll
            ? [
                {
                  update_id: 10,
                  message: {
                    text: pairing.pairing.code,
                    chat: { id: 42, type: "private", first_name: "UAT" },
                    from: { id: 42, first_name: "UAT" }
                  }
                },
                {
                  update_id: 11,
                  message: {
                    text: "hello after pairing",
                    chat: { id: 42, type: "private", first_name: "UAT" },
                    from: { id: 42, first_name: "UAT" }
                  }
                }
              ]
            : []
        });
      }
      if (String(url).includes("/sendMessage")) return Response.json({ ok: true, result: {} });
      throw new Error(`Unexpected fetch ${url}`);
    };

    const result = await syncArmorerChannelPairings({ configDir, secretBackend: "local" });
    assert.equal(result.ok, true);
    assert.equal(result.consumed.length, 1);
    assert.deepEqual(acknowledgedOffsets, [11]);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(configDir, { recursive: true, force: true });
  }
});

test("Armorer Telegram token cannot reuse an installed agent token", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-channel-token-conflict-"));
  try {
    const token = "123456:agentOwnedTelegramTokenABCDEFGHI";
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        "nano-one": {
          name: "nano-one",
          install_path: join(configDir, "nano-one"),
          agent_id: "nanoclaw",
          install_type: "host-process",
          vault_provider: "armorer",
          armorer_vault: {
            secret_keys: { TELEGRAM_BOT_TOKEN: "NANO_ONE__TELEGRAM_BOT_TOKEN" }
          }
        }
      })
    );
    const store = new ArmorerConfigStore({ configDir, secretBackend: "local" });
    await store.saveToVault("NANO_ONE__TELEGRAM_BOT_TOKEN", token, {
      description: "nano-one Telegram bot token",
      aliases: ["TELEGRAM_BOT_TOKEN"]
    });

    const result = await updateArmorerChannels(
      { enabled: ["telegram"], credentials: { telegram: { bot_token: token } } },
      { configDir, secretBackend: "local" }
    );

    assert.equal(result.ok, false);
    assert.equal(result.conflict, "telegram_token_already_owned");
    assert.equal(result.owner_type, "installed_agent");
    assert.equal(result.owner_alias, "nano-one");
    assert.match(result.message, /dedicated BotFather bot/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("owner-aware channel update writes NanoClaw scoped Telegram token only", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-channel-owner-nanoclaw-"));
  try {
    clearTelegramOwnerTestEnv();
    const installDir = join(configDir, "nanoclaw");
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
    const token = "123456:nanoclawOwnerScopedTokenABCDE";

    const result = await updateChannelsForOwner(
      { type: "installed_agent", alias: "nanoclaw" },
      { credentials: { telegram: { bot_token: token } } },
      { configDir, secretBackend: "local" }
    );

    const store = new ArmorerConfigStore({ configDir, secretBackend: "local" });
    assert.equal(result.ok, true);
    assert.equal(result.owner_alias, "nanoclaw");
    assert.equal(result.target_app, "nanoclaw");
    assert.equal(result.pairing_required, true);
    assert.equal(await store.getKey("NANOCLAW__TELEGRAM_BOT_TOKEN"), token);
    assert.equal(await store.getKey("ARMORER_TELEGRAM_BOT_TOKEN"), "");
    const summary = await readRegistry(configDir);
    assert.deepEqual(summary.nanoclaw.channels_enabled, ["telegram"]);
    assert.equal(summary.nanoclaw.armorer_vault.secret_keys.TELEGRAM_BOT_TOKEN, "NANOCLAW__TELEGRAM_BOT_TOKEN");
  } finally {
    clearTelegramOwnerTestEnv();
    await rm(configDir, { recursive: true, force: true });
  }
});

test("owner-aware channel update writes Armorer global Telegram token only", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-channel-owner-armorer-"));
  try {
    clearTelegramOwnerTestEnv();
    const token = "123456:armorerOwnerGlobalTokenABCDE";
    const result = await updateChannelsForOwner(
      { type: "armorer", alias: "armorer" },
      { enabled: ["telegram"], credentials: { telegram: { bot_token: token } } },
      { configDir, secretBackend: "local" }
    );

    const store = new ArmorerConfigStore({ configDir, secretBackend: "local" });
    assert.equal(result.ok, true);
    assert.equal(result.owner_alias, "armorer");
    assert.equal(result.target_app, "armorer");
    assert.equal(await store.getKey("ARMORER_TELEGRAM_BOT_TOKEN"), token);
    assert.equal(await store.getKey("NANOCLAW__TELEGRAM_BOT_TOKEN"), "");
  } finally {
    clearTelegramOwnerTestEnv();
    await rm(configDir, { recursive: true, force: true });
  }
});

test("owner-aware NanoClaw channel update rejects cross-owner Telegram token reuse", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-channel-owner-conflict-"));
  try {
    clearTelegramOwnerTestEnv();
    const installDir = join(configDir, "nanoclaw");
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
    const token = "123456:armorerOwnedCannotBeNanoABCDE";
    const store = new ArmorerConfigStore({ configDir, secretBackend: "local" });
    await store.setArmorerTelegramBotToken(token);

    const result = await updateChannelsForOwner(
      { type: "installed_agent", alias: "nanoclaw" },
      { enabled: ["telegram"], credentials: { telegram: { bot_token: token } } },
      { configDir, secretBackend: "local" }
    );

    assert.equal(result.ok, false);
    assert.equal(result.conflict, "telegram_token_already_owned");
    assert.equal(result.owner_type, "armorer");
    assert.equal(result.conflict_owner_alias, "armorer");
    assert.equal(result.owner.type, "installed_agent");
    assert.equal(result.owner.alias, "nanoclaw");
  } finally {
    clearTelegramOwnerTestEnv();
    await rm(configDir, { recursive: true, force: true });
  }
});

function clearTelegramOwnerTestEnv() {
  delete process.env.ARMORER_TELEGRAM_BOT_TOKEN;
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.NANOCLAW__TELEGRAM_BOT_TOKEN;
}
