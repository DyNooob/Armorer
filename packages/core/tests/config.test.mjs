import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  ArmorerConfigStore,
  codexHostAuthEnv,
  codexAuthStatus,
  revealSecretValue,
  settingsSummary,
  updateArmorerVaultModelCredential,
  updateSettings,
  verifyLlmConnection
} from "../dist/index.js";

function jwtWithExp(exp) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none", typ: "JWT" })}.${encode({ exp })}.sig`;
}

async function withCodexHome(auth, fn) {
  const root = await mkdtemp(join(tmpdir(), "armorer-codex-auth-"));
  const previous = {
    HOME: process.env.HOME,
    CODEX_HOME: process.env.CODEX_HOME,
    ARMORER_CODEX_DIR: process.env.ARMORER_CODEX_DIR,
    ARMORER_CODEX_LOGIN_HOME: process.env.ARMORER_CODEX_LOGIN_HOME,
    ARMORER_HOST_CODEX_DIR: process.env.ARMORER_HOST_CODEX_DIR,
    ARMORER_HOST_CODEX_LOGIN_HOME: process.env.ARMORER_HOST_CODEX_LOGIN_HOME,
    CODEX_ACCESS_TOKEN: process.env.CODEX_ACCESS_TOKEN,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY
  };
  try {
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "auth.json"), JSON.stringify(auth), "utf8");
    process.env.HOME = join(root, "home");
    process.env.CODEX_HOME = root;
    delete process.env.ARMORER_CODEX_DIR;
    delete process.env.ARMORER_CODEX_LOGIN_HOME;
    delete process.env.ARMORER_HOST_CODEX_DIR;
    delete process.env.ARMORER_HOST_CODEX_LOGIN_HOME;
    delete process.env.CODEX_ACCESS_TOKEN;
    delete process.env.OPENAI_API_KEY;
    return await fn(root);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

async function withCodexEnv(env, fn) {
  const previous = {
    CODEX_HOME: process.env.CODEX_HOME,
    ARMORER_CODEX_DIR: process.env.ARMORER_CODEX_DIR,
    ARMORER_CODEX_LOGIN_HOME: process.env.ARMORER_CODEX_LOGIN_HOME,
    ARMORER_HOST_CODEX_DIR: process.env.ARMORER_HOST_CODEX_DIR,
    ARMORER_HOST_CODEX_LOGIN_HOME: process.env.ARMORER_HOST_CODEX_LOGIN_HOME,
    CODEX_ACCESS_TOKEN: process.env.CODEX_ACCESS_TOKEN,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY
  };
  try {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete process.env.CODEX_ACCESS_TOKEN;
    delete process.env.OPENAI_API_KEY;
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("settings defaults to Codex as the first Armorer provider option", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-config-codex-default-"));
  try {
    const summary = await settingsSummary({ configDir, secretBackend: "local" });
    const providerChoices = Object.keys(summary.sections.llm.provider_model_choices);
    const env = await readFile(join(configDir, ".env"), "utf8");
    assert.equal(summary.sections.llm.provider, "openai-codex");
    assert.equal(summary.sections.llm.provider_persisted, true);
    assert.equal(summary.sections.llm.model, "gpt-5.5");
    assert.equal(summary.sections.llm.model_persisted, true);
    assert.equal(providerChoices[0], "openai-codex");
    assert.equal(summary.sections.llm.provider_default_models["openai-codex"], "gpt-5.5");
    assert.equal(summary.sections.llm.provider_default_models.minimax, "MiniMax-M3");
    assert.deepEqual(summary.sections.llm.provider_model_choices.minimax, ["MiniMax-M3", "MiniMax-M2.7"]);
    assert.match(env, /MODEL_PROVIDER=openai-codex/);
    assert.match(env, /Armorer_MODEL=gpt-5\.5/);
    assert.match(env, /ARMORER_MODEL=gpt-5\.5/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("Codex auth status treats expired local auth as present but unusable", async () => {
  await withCodexHome({ tokens: { access_token: jwtWithExp(1) } }, async (codexHome) => {
    const status = codexAuthStatus();
    assert.equal(status.present, true);
    assert.equal(status.usable, false);
    assert.equal(status.source, "CODEX_HOME");
    assert.equal(status.source_path, join(codexHome, "auth.json"));
    assert.match(status.reason, /expired/i);
  });
});

test("Codex auth status lets an explicit API key override stale local auth", async () => {
  await withCodexHome({ tokens: { access_token: jwtWithExp(1) } }, async () => {
    process.env.OPENAI_API_KEY = "sk-test-codex-fallback";
    const status = codexAuthStatus();
    assert.equal(status.present, true);
    assert.equal(status.usable, true);
    assert.equal(status.source, "OPENAI_API_KEY");
    assert.equal(status.token_kind, "api_key");
  });
});

test("Codex auth status falls back when host-path env points outside the container", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-codex-container-"));
  try {
    const codexDir = join(root, ".codex");
    await mkdir(codexDir, { recursive: true });
    await writeFile(join(codexDir, "auth.json"), JSON.stringify({ tokens: { access_token: jwtWithExp(4102444800) } }), "utf8");
    await withCodexEnv({
      HOME: root,
      ARMORER_HOST_CODEX_DIR: join(root, "missing-host-addons", "codex", ".codex"),
      ARMORER_HOST_CODEX_LOGIN_HOME: join(root, "missing-host-addons", "codex"),
      CODEX_HOME: undefined,
      ARMORER_CODEX_DIR: undefined,
      ARMORER_CODEX_LOGIN_HOME: undefined
    }, async () => {
      const status = codexAuthStatus();
      assert.equal(status.present, true);
      assert.equal(status.usable, true);
      assert.equal(status.source, "auth_file");
      assert.equal(status.source_path, join(codexDir, "auth.json"));
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex auth status prefers container Codex dir over stale host add-on auth", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-codex-prefer-container-"));
  try {
    const containerDir = join(root, "container-codex");
    const staleHostDir = join(root, "host-codex");
    await mkdir(containerDir, { recursive: true });
    await mkdir(staleHostDir, { recursive: true });
    await writeFile(join(containerDir, "auth.json"), JSON.stringify({ tokens: { access_token: jwtWithExp(4102444800) } }), "utf8");
    await writeFile(join(staleHostDir, "auth.json"), JSON.stringify({ tokens: { access_token: jwtWithExp(1) } }), "utf8");
    await withCodexEnv({
      HOME: join(root, "home"),
      ARMORER_CODEX_DIR: containerDir,
      ARMORER_HOST_CODEX_DIR: staleHostDir,
      CODEX_HOME: staleHostDir
    }, async () => {
      const status = codexAuthStatus();
      assert.equal(status.present, true);
      assert.equal(status.usable, true);
      assert.equal(status.source, "ARMORER_CODEX_DIR");
      assert.equal(status.source_path, join(containerDir, "auth.json"));
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex host auth env preserves host add-on paths when container auth is selected", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-codex-host-env-"));
  try {
    const containerDir = join(root, "container-codex");
    await mkdir(containerDir, { recursive: true });
    await writeFile(join(containerDir, "auth.json"), JSON.stringify({ tokens: { access_token: jwtWithExp(4102444800) } }), "utf8");
    await withCodexEnv({
      ARMORER_CODEX_DIR: containerDir,
      ARMORER_HOST_CODEX_DIR: "/host/addons/codex/.codex",
      ARMORER_HOST_CODEX_LOGIN_HOME: "/host/addons/codex",
      CODEX_HOME: undefined
    }, async () => {
      const env = codexHostAuthEnv();
      assert.equal(env.ARMORER_HOST_CODEX_DIR, "/host/addons/codex/.codex");
      assert.equal(env.ARMORER_HOST_CODEX_LOGIN_HOME, "/host/addons/codex");
      assert.equal(env.CODEX_HOME, containerDir);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("settings does not mark expired Codex auth as a usable model credential", async () => {
  await withCodexHome({ tokens: { access_token: jwtWithExp(1) } }, async () => {
    const configDir = await mkdtemp(join(tmpdir(), "armorer-config-expired-codex-"));
    try {
      const summary = await settingsSummary({ configDir, secretBackend: "local" });
      assert.equal(summary.sections.llm.provider, "openai-codex");
      assert.equal(summary.sections.llm.codex_auth_present, true);
      assert.equal(summary.sections.llm.codex_auth_usable, false);
      assert.equal(summary.sections.llm.credential_present, false);
      const validation = await verifyLlmConnection({ provider: "openai-codex", model: "gpt-5.5" }, { configDir, secretBackend: "local" });
      assert.equal(validation.ok, false);
      assert.match(validation.message, /expired/i);
    } finally {
      await rm(configDir, { recursive: true, force: true });
    }
  });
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

test("Gemini validation performs a live redacted provider probe", async () => {
  const calls = [];
  const result = await verifyLlmConnection(
    { provider: "google", model: "gemini-2.5-flash", api_key: "AIza-test-secret" },
    {
      live: true,
      fetch: async (url, init) => {
        calls.push({ url, init });
        return { ok: true, status: 200, statusText: "OK", text: async () => "{}" };
      }
    }
  );
  assert.equal(result.ok, true);
  assert.equal(result.provider, "gemini");
  assert.equal(result.validated, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-2\.5-flash:generateContent/);
});

test("Minimax validation uses the Anthropic-compatible endpoint", async () => {
  const calls = [];
  const result = await verifyLlmConnection(
    { provider: "minimax", model: "MiniMax-M2.7", api_key: "sk-test-secret" },
    {
      fetch: async (url, init) => {
        calls.push({ url, init });
        return { ok: true, status: 200, statusText: "OK", text: async () => "{}" };
      }
    }
  );
  assert.equal(result.ok, true);
  assert.equal(result.validated, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.minimax.io/anthropic/v1/messages");
  assert.equal(calls[0].init.headers["X-Api-Key"], "sk-test-secret");
  assert.equal(calls[0].init.headers.Authorization, undefined);
});

test("invalid live validation does not overwrite the saved provider", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-config-invalid-save-"));
  try {
    const saved = await updateArmorerVaultModelCredential(
      { provider: "openai", model: "gpt-5.4-mini", api_key: "sk-openai-good" },
      { configDir, secretBackend: "local" }
    );
    assert.equal(saved.ok, true);

    const failed = await updateArmorerVaultModelCredential(
      { provider: "minimax", model: "MiniMax-M2.7", api_key: "sk-minimax-bad" },
      {
        configDir,
        secretBackend: "local",
        fetch: async () => ({ ok: false, status: 401, statusText: "Unauthorized sk-minimax-bad", text: async () => "" })
      }
    );
    assert.equal(failed.ok, false);
    assert.doesNotMatch(failed.message, /sk-minimax-bad/);

    const summary = await settingsSummary({ configDir, secretBackend: "local" });
    assert.equal(summary.sections.llm.provider, "openai");
    assert.equal(summary.sections.llm.model, "gpt-5.4-mini");
  } finally {
    delete process.env.OPENAI_API_KEY;
    delete process.env.MINIMAX_API_KEY;
    await rm(configDir, { recursive: true, force: true });
  }
});

test("generic settings LLM updates validate before mutating provider state", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-config-settings-preflight-"));
  try {
    const saved = await updateSettings(
      { llm: { provider: "openai", model: "gpt-5.4-mini", OPENAI_API_KEY: "sk-openai-good" } },
      { configDir, secretBackend: "local" }
    );
    assert.equal(saved.ok, true);

    const failed = await updateSettings(
      { llm: { provider: "minimax", model: "MiniMax-M2.7", MINIMAX_API_KEY: "sk-minimax-bad" } },
      {
        configDir,
        secretBackend: "local",
        fetch: async () => ({ ok: false, status: 401, statusText: "Unauthorized sk-minimax-bad", text: async () => "" })
      }
    );
    assert.equal(failed.ok, false);
    assert.doesNotMatch(failed.message, /sk-minimax-bad/);

    const summary = await settingsSummary({ configDir, secretBackend: "local" });
    assert.equal(summary.sections.llm.provider, "openai");
    assert.equal(summary.sections.llm.model, "gpt-5.4-mini");
  } finally {
    delete process.env.OPENAI_API_KEY;
    delete process.env.MINIMAX_API_KEY;
    await rm(configDir, { recursive: true, force: true });
  }
});
