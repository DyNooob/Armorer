import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  ArmorerConfigStore,
  loginOneCliForArmorer,
  oneCliSettingsStatus,
  revealSecretValue,
  settingsSummary,
  updateSettings,
  verifyLlmConnection
} from "../dist/index.js";

test("Armorer can authenticate OneCLI for the whole control plane", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-config-onecli-login-"));
  const oneCliBin = join(configDir, "onecli-fake.mjs");
  try {
    await writeFile(
      oneCliBin,
      `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const authPath = join(${JSON.stringify(configDir)}, "onecli-auth.json");
const args = process.argv.slice(2);
const authed = existsSync(authPath);
if (args[0] === "version" || args[0] === "--help") {
  process.stdout.write(JSON.stringify({ version: "fake-onecli" }));
} else if (args[0] === "auth" && args[1] === "status") {
  if (!authed) {
    console.error(JSON.stringify({ error: "Unauthorized", code: "AUTH_REQUIRED", action: "onecli auth login" }));
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ authenticated: true }));
} else if (args[0] === "auth" && args[1] === "login") {
  const apiKey = args[args.indexOf("--api-key") + 1] || "";
  if (!apiKey) process.exit(2);
  writeFileSync(authPath, JSON.stringify({ apiKey }));
  process.stdout.write(JSON.stringify({ ok: true }));
} else if (args[0] === "auth" && args[1] === "api-key") {
  if (!authed) process.exit(1);
  process.stdout.write(readFileSync(authPath, "utf8"));
} else {
  process.exit(2);
}
`
    );
    await chmod(oneCliBin, 0o755);

    const before = await oneCliSettingsStatus({ configDir, oneCli: { command: oneCliBin } });
    assert.equal(before.onecli.available, true);
    assert.equal(before.onecli.authenticated, false);

    const login = await loginOneCliForArmorer("oc_test", { configDir, oneCli: { command: oneCliBin } });
    assert.equal(login.ok, true);
    assert.equal(login.onecli.authenticated, true);

    const after = await settingsSummary({ configDir, oneCli: { command: oneCliBin } });
    assert.equal(after.onecli.authenticated, true);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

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

test("settings stores secret values in OneCLI and records only vault refs locally", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-config-onecli-"));
  const oneCliBin = join(configDir, "onecli-fake.mjs");
  try {
    await writeFile(
      oneCliBin,
      `#!/usr/bin/env node
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const storePath = join(${JSON.stringify(configDir)}, "onecli-store.json");
const args = process.argv.slice(2);
const store = existsSync(storePath) ? JSON.parse(readFileSync(storePath, "utf8")) : {};
if (args[0] !== "vault") process.exit(2);
if (args[1] === "set") {
  const name = args[2];
  let body = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => body += chunk);
  process.stdin.on("end", () => {
    store[name] = body || args[3] || "";
    writeFileSync(storePath, JSON.stringify(store));
  });
} else if (args[1] === "get") {
  const name = args[2];
  if (!(name in store)) process.exit(1);
  process.stdout.write(store[name]);
} else if (args[1] === "delete" || args[1] === "rm") {
  delete store[args[2]];
  writeFileSync(storePath, JSON.stringify(store));
} else {
  process.exit(2);
}
`
    );
    await chmod(oneCliBin, 0o755);

    await updateSettings(
      {
        llm: {
          provider: "openai",
          model: "gpt-5.4-mini",
          OPENAI_API_KEY: "sk-onecli"
        }
      },
      { configDir, secretBackend: "onecli", oneCli: { command: oneCliBin } }
    );

    const env = await readFile(join(configDir, ".env"), "utf8");
    const vault = JSON.parse(await readFile(join(configDir, "vault.json"), "utf8"));
    const oneCliStore = JSON.parse(await readFile(join(configDir, "onecli-store.json"), "utf8"));
    assert.doesNotMatch(env, /OPENAI_API_KEY/);
    assert.equal(vault.secrets.OPENAI_API_KEY, undefined);
    assert.equal(vault.secret_refs.OPENAI_API_KEY, "onecli://vault/armorer/OPENAI_API_KEY");
    assert.equal(vault.secret_sources.OPENAI_API_KEY, "onecli");
    assert.equal(oneCliStore["armorer/OPENAI_API_KEY"], "sk-onecli");

    delete process.env.OPENAI_API_KEY;
    const summary = await settingsSummary({ configDir, secretBackend: "onecli", oneCli: { command: oneCliBin } });
    const openAiSecret = summary.secret_settings.find((secret) => secret.key === "OPENAI_API_KEY");
    assert.equal(summary.vault_provider, "onecli");
    assert.equal(openAiSecret.source, "onecli");
    assert.equal(summary.sections.llm.credential_present, true);
    const secret = await revealSecretValue("OPENAI_API_KEY", { configDir, secretBackend: "onecli", oneCli: { command: oneCliBin } });
    assert.equal(secret.value, "sk-onecli");
  } finally {
    delete process.env.OPENAI_API_KEY;
    await rm(configDir, { recursive: true, force: true });
  }
});

test("settings falls back to local vault when OneCLI is unavailable", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-config-onecli-missing-"));
  try {
    await updateSettings(
      {
        channels: {
          enabled: ["telegram"],
          credentials: {
            telegram: { bot_token: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi" }
          }
        }
      },
      { configDir, secretBackend: "onecli", oneCli: { command: join(configDir, "missing-onecli") } }
    );

    const vault = JSON.parse(await readFile(join(configDir, "vault.json"), "utf8"));
    assert.equal(vault.secrets.ARMORER_TELEGRAM_BOT_TOKEN, "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi");
    assert.equal(vault.secret_refs.ARMORER_TELEGRAM_BOT_TOKEN, undefined);
    assert.equal(vault.secret_sources.ARMORER_TELEGRAM_BOT_TOKEN, "local_fallback_onecli_unavailable");

    const store = new ArmorerConfigStore({ configDir, secretBackend: "onecli", oneCli: { command: join(configDir, "missing-onecli") } });
    assert.equal(await store.getArmorerTelegramBotToken(), "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi");
  } finally {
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
