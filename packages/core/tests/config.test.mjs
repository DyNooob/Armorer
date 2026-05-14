import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  ArmorerConfigStore,
  revealSecretValue,
  settingsSummary,
  updateSettings,
  verifyLlmConnection
} from "../dist/index.js";

test("settings writes non-secrets to env and secrets to vault", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-config-"));
  try {
    await updateSettings(
      {
        llm: {
          provider: "openai",
          model: "gpt-5.4-mini",
          OPENAI_API_KEY: "sk-test"
        },
        telegram: {
          alert_chat_id: "123",
          admin_user_ids: ["456"]
        },
        security: {
          proactive_security_enabled: true
        }
      },
      { configDir, secretBackend: "local" }
    );

    const env = await readFile(join(configDir, ".env"), "utf8");
    const vault = JSON.parse(await readFile(join(configDir, "vault.json"), "utf8"));
    const guard = JSON.parse(await readFile(join(configDir, "guard_settings.json"), "utf8"));
    assert.match(env, /MODEL_PROVIDER=openai/);
    assert.match(env, /Armorer_MODEL=gpt-5\.4-mini/);
    assert.doesNotMatch(env, /OPENAI_API_KEY/);
    assert.equal(vault.secrets.OPENAI_API_KEY, "sk-test");
    assert.equal(vault.secret_sources.OPENAI_API_KEY, "local");
    assert.equal(guard.telegram_alert_chat_id, "123");
    assert.deepEqual(guard.telegram_admin_user_ids, ["456"]);
    assert.equal(guard.proactive_security_enabled, true);

    const summary = await settingsSummary({ configDir, secretBackend: "local" });
    assert.equal(summary.ok, true);
    assert.equal(summary.sections.llm.provider, "openai");
    assert.equal(summary.sections.llm.credential_present, true);

    const secret = await revealSecretValue("OPENAI_API_KEY", { configDir, secretBackend: "local" });
    assert.equal(secret.value, "sk-test");
  } finally {
    delete process.env.OPENAI_API_KEY;
    await rm(configDir, { recursive: true, force: true });
  }
});

test("settings stores secret values in Armorer Vault by default", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-config-vault-"));
  try {
    await updateSettings(
      {
        llm: {
          provider: "openai",
          model: "gpt-5.4-mini",
          OPENAI_API_KEY: "sk-armorer"
        }
      },
      { configDir }
    );

    const env = await readFile(join(configDir, ".env"), "utf8");
    const vault = JSON.parse(await readFile(join(configDir, "vault.json"), "utf8"));
    const encrypted = await readFile(join(configDir, "armorer-vault.json"), "utf8");
    assert.doesNotMatch(env, /OPENAI_API_KEY/);
    assert.equal(vault.secrets.OPENAI_API_KEY, undefined);
    assert.equal(vault.secret_sources.OPENAI_API_KEY, "armorer_vault");
    assert.doesNotMatch(encrypted, /sk-armorer/);
    assert.equal((await revealSecretValue("OPENAI_API_KEY", { configDir })).value, "sk-armorer");
  } finally {
    delete process.env.OPENAI_API_KEY;
    await rm(configDir, { recursive: true, force: true });
  }
});

test("verification rejects hosted providers without configured credential", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-config-"));
  try {
    const store = new ArmorerConfigStore({ configDir });
    await store.ensureFiles();
    const result = await verifyLlmConnection({ provider: "anthropic", model: "claude-sonnet-4-6" }, { configDir });
    assert.equal(result.ok, false);
    assert.match(result.message, /ANTHROPIC_API_KEY/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});
