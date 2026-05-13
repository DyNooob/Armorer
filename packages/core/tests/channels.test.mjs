import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  armorerChannelRuntimeStatus,
  armorerChannelsSummary,
  ensureArmorerChannelRuntime,
  startArmorerChannelPairing,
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
    const status = armorerChannelRuntimeStatus();
    assert.deepEqual(status.live_adapters, ["telegram"]);
  } finally {
    if (runtime.timer) clearInterval(runtime.timer);
    runtime.started = false;
    runtime.timer = null;
  }
});
