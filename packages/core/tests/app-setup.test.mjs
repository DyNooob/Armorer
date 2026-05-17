import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ArmorerConfigStore,
  ArmorerCoreStorage,
  applyNanoclawSetup,
  applyOpenclawSetup,
  nanoclawSetupSummary,
  readRegistry,
  startLifecycleJob
} from "../dist/index.js";

process.env.ARMORER_OBSERVABILITY_AUTOSTART = "0";

test("NanoClaw setup stores provider credentials in Armorer Vault", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-vault-"));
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

    const storage = new ArmorerCoreStorage({ configDir });
    const before = await nanoclawSetupSummary("nanoclaw", { configDir, storage });
    assert.equal(before.environment.credential_gateway, "armorer_vault");
    assert.equal(before.setup.requires_setup, true);
    assert.equal(before.defaults.credential_gateway, "armorer_vault");

    const applied = await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "claude",
        model: "claude-sonnet-4-6",
        anthropicApiKey: "sk-ant-test"
      },
      { configDir, storage }
    );
    assert.equal(applied.ok, true);
    assert.equal(applied.armorer_vault.secret_keys.ANTHROPIC_API_KEY, "NANOCLAW__ANTHROPIC_API_KEY");

    const env = await readFile(join(installDir, ".env"), "utf8");
    assert.doesNotMatch(env, /ANTHROPIC_API_KEY=/);
    assert.doesNotMatch(env, /sk-ant-test/);

    const registry = await readRegistry(configDir);
    assert.equal(registry.nanoclaw.vault_provider, "armorer");
    assert.equal(registry.nanoclaw.armorer_vault.secret_keys.ANTHROPIC_API_KEY, "NANOCLAW__ANTHROPIC_API_KEY");
    const vaultFile = await readFile(join(configDir, "armorer-vault.json"), "utf8");
    assert.doesNotMatch(vaultFile, /sk-ant-test/);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw run injects Armorer Vault secrets without changing .env", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-run-vault-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    await mkdir(configDir, { recursive: true });
    await mkdir(installDir, { recursive: true });
    await writeFile(join(installDir, ".env"), "NANOCLAW_DISPLAY_NAME=Operator\n");
    const runCommand = `node -e "require('fs').writeFileSync('runtime-env.json', JSON.stringify({ key: process.env.ANTHROPIC_API_KEY || '' }))"`;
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
          vault_provider: "armorer",
          armorer_vault: {
            secret_keys: { ANTHROPIC_API_KEY: "NANOCLAW__ANTHROPIC_API_KEY" }
          }
        }
      })
    );
    await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "claude",
        model: "claude-sonnet-4-6",
        anthropicApiKey: "sk-ant-runtime"
      },
      { configDir, storage: new ArmorerCoreStorage({ configDir }) }
    );

    const storage = new ArmorerCoreStorage({ configDir });
    const run = await startLifecycleJob({ action: "run", agent: "nanoclaw", storage, mode: "foreground", waitForCompletion: true });
    assert.equal(run.ok, true);
    const runtime = JSON.parse(await readFile(join(installDir, "runtime-env.json"), "utf8"));
    assert.equal(runtime.key, "sk-ant-runtime");
    const env = await readFile(join(installDir, ".env"), "utf8");
    assert.doesNotMatch(env, /sk-ant-runtime/);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw MiniMax run injects MINIMAX_API_KEY without OPENAI_API_KEY fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-run-minimax-vault-"));
  const previousOpenAiKey = process.env.OPENAI_API_KEY;
  try {
    delete process.env.OPENAI_API_KEY;
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    await mkdir(configDir, { recursive: true });
    await mkdir(installDir, { recursive: true });
    await writeFile(join(installDir, ".env"), "NANOCLAW_DISPLAY_NAME=Operator\n");
    const runCommand = [
      "node -e",
      JSON.stringify(
        "require('fs').writeFileSync('runtime-env.json', JSON.stringify({ minimax: process.env.MINIMAX_API_KEY || '', openai: process.env.OPENAI_API_KEY || '' }))"
      )
    ].join(" ");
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
          vault_provider: "armorer",
          armorer_vault: {
            secret_keys: { MINIMAX_API_KEY: "NANOCLAW__MINIMAX_API_KEY" }
          }
        }
      })
    );

    const storage = new ArmorerCoreStorage({ configDir });
    await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "minimax",
        model: "MiniMax-M2.7",
        providerApiKey: "sk-minimax-runtime"
      },
      { configDir, storage }
    );

    const run = await startLifecycleJob({ action: "run", agent: "nanoclaw", storage, mode: "foreground", waitForCompletion: true });
    assert.equal(run.ok, true);
    const runtime = JSON.parse(await readFile(join(installDir, "runtime-env.json"), "utf8"));
    assert.equal(runtime.minimax, "sk-minimax-runtime");
    assert.equal(runtime.openai, "");
    const env = await readFile(join(installDir, ".env"), "utf8");
    assert.doesNotMatch(env, /MINIMAX_API_KEY=/);
    assert.doesNotMatch(env, /sk-minimax-runtime/);
  } finally {
    if (previousOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousOpenAiKey;
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw setup automatically reuses compatible Armorer Vault credentials", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-reuse-vault-"));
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

    const storage = new ArmorerCoreStorage({ configDir });
    const store = new ArmorerConfigStore({ configDir });
    await store.saveToVault("OTHER_AGENT__ANTHROPIC_API_KEY", "sk-ant-reuse", {
      description: "Previous NanoClaw Anthropic key",
      aliases: ["ANTHROPIC_API_KEY"]
    });
    await store.saveToVault("OTHER_AGENT__TELEGRAM_BOT_TOKEN", "123456:abcdefghijklmnopqrstuvwxyzABCDEFGHI", {
      description: "Previous NanoClaw Telegram token",
      aliases: ["TELEGRAM_BOT_TOKEN"]
    });

    const before = await nanoclawSetupSummary("nanoclaw", { configDir, storage });
    assert.equal(before.model_config.provider_credential_present, true);
    assert.equal(before.channels.options.find((channel) => channel.key === "telegram").configured, true);
    assert.equal(before.environment.credential_reuse.mode, "automatic");

    const applied = await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "claude",
        model: "claude-sonnet-4-6",
        enabledChannels: ["telegram"]
      },
      { configDir, storage }
    );

    assert.equal(applied.ok, true);
    assert.equal(applied.armorer_vault.secret_keys.ANTHROPIC_API_KEY, "OTHER_AGENT__ANTHROPIC_API_KEY");
    assert.equal(applied.armorer_vault.secret_keys.TELEGRAM_BOT_TOKEN, "OTHER_AGENT__TELEGRAM_BOT_TOKEN");
    const env = await readFile(join(installDir, ".env"), "utf8");
    assert.doesNotMatch(env, /ANTHROPIC_API_KEY=/);
    assert.doesNotMatch(env, /TELEGRAM_BOT_TOKEN=/);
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
    const storage = new ArmorerCoreStorage({ configDir });
    const beforeNanoClaw = await nanoclawSetupSummary("nanoclaw", { configDir, storage });
    assert.equal(beforeNanoClaw.options.providers.includes("minimax"), true);
    assert.equal(beforeNanoClaw.options.installed_providers.includes("minimax"), true);
    assert.deepEqual(beforeNanoClaw.options.provider_models.minimax, ["MiniMax-M2.7"]);
    assert.equal(beforeNanoClaw.options.provider_default_models.minimax, "MiniMax-M2.7");
    assert.equal(beforeNanoClaw.options.provider_secret_routes.minimax.key, "MINIMAX_API_KEY");
    assert.deepEqual(beforeNanoClaw.defaults.enabled_channels, []);

    const openclaw = await applyOpenclawSetup(
      "openclaw",
      { provider: "minimax", model: "MiniMax-M2.7", providerApiKey: "mm-openclaw", telegramEnabled: false },
      { configDir, storage }
    );
    assert.equal(openclaw.ok, true);

    const nanoclaw = await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "minimax",
        model: "MiniMax-M2.7",
        providerApiKey: "mm-nanoclaw"
      },
      { configDir, storage }
    );
    assert.equal(nanoclaw.ok, true);
    assert.equal(nanoclaw.armorer_vault.secret_keys.MINIMAX_API_KEY, "NANOCLAW__MINIMAX_API_KEY");
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw setup persists explicit no-channel intent", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-no-channels-"));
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

    const storage = new ArmorerCoreStorage({ configDir });
    const before = await nanoclawSetupSummary("nanoclaw", { configDir, storage });
    assert.deepEqual(before.channels.enabled, []);
    assert.deepEqual(before.defaults.enabled_channels, []);

    const applied = await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "claude",
        model: "claude-sonnet-4-6",
        anthropicApiKey: "sk-ant-no-channel",
        enabledChannels: []
      },
      { configDir, storage }
    );
    assert.equal(applied.ok, true);

    const registry = await readRegistry(configDir);
    assert.deepEqual(registry.nanoclaw.channels_enabled, []);
    assert.deepEqual(registry.nanoclaw.app_config_state.enabled_channels, []);

    const after = await nanoclawSetupSummary("nanoclaw", { configDir, storage });
    assert.deepEqual(after.channels.enabled, []);
    assert.deepEqual(after.defaults.enabled_channels, []);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw setup accepts explicit routed provider secrets", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-explicit-vault-"));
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
    const storage = new ArmorerCoreStorage({ configDir });
    const applied = await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "custom",
        model: "custom-model",
        providerSecrets: [
          {
            key: "CUSTOM_PROVIDER_KEY",
            value: "custom-secret",
            type: "generic",
            hostPattern: "api.custom.test"
          }
        ]
      },
      { configDir, storage }
    );
    assert.equal(applied.ok, true);
    assert.equal(applied.armorer_vault.secret_keys.CUSTOM_PROVIDER_KEY, "NANOCLAW__CUSTOM_PROVIDER_KEY");
    const vaultFile = await readFile(join(configDir, "armorer-vault.json"), "utf8");
    assert.doesNotMatch(vaultFile, /custom-secret/);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
