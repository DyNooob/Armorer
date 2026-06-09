import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ArmorerVaultStore,
  armorerVaultSummary,
  deleteArmorerVaultCustomSecret,
  deleteArmorerVaultModelCredential,
  revealSecretValue,
  startArmorerVaultTelegramPairing,
  unpairArmorerVaultTelegram,
  updateArmorerVaultModelCredential,
  upsertArmorerVaultCustomSecret,
  writeArmorerVaultSecret
} from "../dist/index.js";

test("Armorer Vault stores model credentials encrypted by default", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-vault-model-"));
  try {
    const payload = await updateArmorerVaultModelCredential(
      { provider: "openai", model: "gpt-5.4-mini", api_key: "sk-armorer-vault" },
      { configDir }
    );
    assert.equal(payload.ok, true);
    assert.equal(payload.vault.storage.encrypted, true);
    assert.equal(payload.llm.credential_present, true);

    const vaultFile = await readFile(join(configDir, "armorer-vault.json"), "utf8");
    assert.doesNotMatch(vaultFile, /sk-armorer-vault/);
    assert.match(vaultFile, /OPENAI_API_KEY/);

    const secret = await revealSecretValue("OPENAI_API_KEY", { configDir });
    assert.equal(secret.value, "sk-armorer-vault");

    const deleted = await deleteArmorerVaultModelCredential("openai", { configDir });
    assert.equal(deleted.vault.model_credentials.length, 0);
    assert.equal(deleted.vault.secrets.length, 0);
    assert.equal(deleted.runtime.model.ready, false);
  } finally {
    delete process.env.OPENAI_API_KEY;
    await rm(configDir, { recursive: true, force: true });
  }
});

test("Armorer Vault supports custom secret CRUD with masked summaries", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-vault-custom-"));
  try {
    const saved = await upsertArmorerVaultCustomSecret(
      { name: "Linear token", value: "lin_secret", description: "Linear API token" },
      { configDir }
    );
    assert.equal(saved.ok, true);
    assert.equal(saved.vault.custom_secrets.length, 1);
    assert.equal(saved.vault.custom_secrets[0].key, "ARMORER_CUSTOM_LINEAR_TOKEN_SECRET");
    assert.equal(saved.vault.custom_secrets[0].masked, "••••••••");

    const updated = await upsertArmorerVaultCustomSecret(
      { key: "ARMORER_CUSTOM_LINEAR_TOKEN_SECRET", name: "Linear token", value: "lin_secret_2" },
      { configDir }
    );
    assert.equal(updated.vault.custom_secrets.length, 1);
    const revealed = await new ArmorerVaultStore({ configDir }).getSecret("ARMORER_CUSTOM_LINEAR_TOKEN_SECRET");
    assert.equal(revealed, "lin_secret_2");

    const deleted = await deleteArmorerVaultCustomSecret("ARMORER_CUSTOM_LINEAR_TOKEN_SECRET", { configDir });
    assert.equal(deleted.vault.custom_secrets.length, 0);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("Armorer Vault writes installed-agent scoped secrets and updates registry metadata", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-vault-agent-scoped-"));
  try {
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        nanoclaw: {
          name: "nanoclaw",
          install_path: join(configDir, "nanoclaw"),
          agent_id: "nanoclaw",
          install_type: "host-process",
          app_config_state: {}
        }
      })
    );

    const result = await writeArmorerVaultSecret(
      {
        target_type: "installed_agent",
        agent_alias: "nanoclaw",
        env_key: "MINIMAX_API_KEY",
        service: "minimax",
        value: "mm-scoped-secret",
        aliases: ["provider"]
      },
      { configDir }
    );
    assert.equal(result.ok, true);
    assert.equal(result.target_type, "installed_agent");
    assert.equal(result.agent_alias, "nanoclaw");
    assert.equal(result.env_key, "MINIMAX_API_KEY");
    assert.equal(result.vault_key, "NANOCLAW__MINIMAX_API_KEY");
    assert.equal(result.secrets_exposed, false);

    const registry = JSON.parse(await readFile(join(configDir, "registry.json"), "utf8"));
    assert.equal(registry.nanoclaw.vault_provider, "armorer");
    assert.equal(registry.nanoclaw.armorer_vault.secret_keys.MINIMAX_API_KEY, "NANOCLAW__MINIMAX_API_KEY");
    assert.deepEqual(registry.nanoclaw.app_config_state.credentials_available, ["minimax"]);

    const summary = await armorerVaultSummary({ configDir });
    const credential = summary.installed_agent_credentials.credentials.find((entry) => entry.env_key === "MINIMAX_API_KEY");
    assert.equal(credential.agent_alias, "nanoclaw");
    assert.equal(credential.vault_key, "NANOCLAW__MINIMAX_API_KEY");
    assert.equal(credential.configured, true);
    const vaultFile = await readFile(join(configDir, "armorer-vault.json"), "utf8");
    assert.doesNotMatch(vaultFile, /mm-scoped-secret/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("Armorer Vault reports bad-key decryption failures", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-vault-bad-key-"));
  try {
    const store = new ArmorerVaultStore({ configDir });
    await store.setSecret({ key: "ARMORER_TEST_SECRET", value: "secret" });
    await writeFile(join(configDir, "armorer-vault.key"), Buffer.alloc(32, 7).toString("base64"), "utf8");
    await assert.rejects(() => store.getSecret("ARMORER_TEST_SECRET"));
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("Armorer Vault Telegram pairing requires token, then creates and clears pairing state", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-vault-telegram-"));
  try {
    const missing = await startArmorerVaultTelegramPairing({ configDir });
    assert.equal(missing.ok, false);
    assert.match(missing.message, /Bot token is required/);

    const store = new ArmorerVaultStore({ configDir });
    await store.setSecret({
      key: "ARMORER_TELEGRAM_BOT_TOKEN",
      value: "123:abc",
      type: "channel_credential"
    });
    const pairing = await startArmorerVaultTelegramPairing({ configDir });
    assert.equal(pairing.ok, true);
    assert.match(pairing.pairing.code, /^\d{4}$/);

    const unpaired = await unpairArmorerVaultTelegram({ configDir });
    assert.equal(unpaired.ok, true);
    const summary = await armorerVaultSummary({ configDir });
    const telegram = summary.channels.catalog.find((channel) => channel.key === "telegram");
    assert.equal(telegram.active_pairing, null);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});
