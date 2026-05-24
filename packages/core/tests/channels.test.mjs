import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  armorerChannelRuntimeStatus,
  armorerChannelsSummary,
  ensureArmorerChannelRuntime,
  readRegistry,
  startArmorerChannelPairing,
  syncArmorerChannelPairings,
  updateChannelsForOwner,
  updateArmorerChannels,
  ArmorerConfigStore
} from "../dist/index.js";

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
