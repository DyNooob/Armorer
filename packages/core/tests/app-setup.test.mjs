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
  installNanoclawProviderAddon,
  nanoclawSetupSummary,
  readRegistry,
  startNanoclawTelegramPairing,
  startLifecycleJob
} from "../dist/index.js";
import {
  parseOneCliCertVolumeSpec,
  relocateOneCliCertMounts
} from "../dist/nanoclaw-onecli-certs.js";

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
      { configDir, storage, waitForCompletion: true }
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
    const runCommand = `node -e "require('fs').writeFileSync('runtime-env.json', JSON.stringify({ key: process.env.ANTHROPIC_API_KEY || '', cliSocket: process.env.NANOCLAW_CLI_SOCKET_PATH || '', nclSocket: process.env.NANOCLAW_SOCKET_PATH || '', ci: process.env.CI || '', corepackPrompt: process.env.COREPACK_ENABLE_DOWNLOAD_PROMPT || '', pnpmPurge: process.env.PNPM_CONFIG_CONFIRM_MODULES_PURGE || '' }))"`;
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
      { configDir, storage: new ArmorerCoreStorage({ configDir }), waitForCompletion: true }
    );

    const storage = new ArmorerCoreStorage({ configDir });
    const run = await startLifecycleJob({ action: "run", agent: "nanoclaw", storage, mode: "foreground", waitForCompletion: true });
    assert.equal(run.ok, true);
    const runtime = JSON.parse(await readFile(join(installDir, "runtime-env.json"), "utf8"));
    assert.equal(runtime.key, "sk-ant-runtime");
    assert.match(runtime.cliSocket, /armorer-nanoclaw-nanoclaw/);
    assert.match(runtime.nclSocket, /armorer-nanoclaw-nanoclaw/);
    assert.equal(runtime.ci, "true");
    assert.equal(runtime.corepackPrompt, "0");
    assert.equal(runtime.pnpmPurge, "false");
    const env = await readFile(join(installDir, ".env"), "utf8");
    assert.doesNotMatch(env, /sk-ant-runtime/);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw setup rejects providers Armorer cannot make runnable", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-reject-minimax-"));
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
    assert.deepEqual(before.options.providers, ["codex", "claude"]);
    assert.equal(before.defaults.provider, "codex");
    assert.equal(before.defaults.model, "gpt-5.5");
    assert.equal(before.options.provider_models.minimax, undefined);

    const applied = await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "minimax",
        model: "MiniMax-M2.7",
        providerApiKey: "sk-minimax-runtime"
      },
      { configDir, storage, waitForCompletion: true }
    );
    assert.equal(applied.ok, false);
    assert.match(applied.message, /not available in Armorer-managed setup/);
    await assert.rejects(readFile(join(installDir, ".env"), "utf8"));
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw Codex add-on patches OneCLI cert mounts and provider errors before build", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-codex-addon-"));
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
    const started = await installNanoclawProviderAddon("nanoclaw", "codex", { configDir, storage, waitForCompletion: true });
    assert.equal(started.ok, true);

    const job = await storage.readJob(started.job_id);
    assert.ok(job);
    const command = job.command;
    assert.match(command, /ARMORER_ONECLI_CERT_RELOCATION_PATCH/);
    assert.match(command, /ARMORER_CODEX_HOME_AUTH_PATCH/);
    assert.match(command, /ctx\.hostEnv\.ARMORER_HOST_CODEX_DIR/);
    assert.match(command, /ctx\.hostEnv\.CODEX_HOME/);
    assert.match(command, /parseOneCliCertVolumeSpec/);
    assert.match(command, /relocateOneCliCertMounts\(args\);/);
    assert.match(command, /ARMORER_DOCKER_MOUNT_REALPATH_PATCH/);
    assert.match(command, /canonicalHostMountPath/);
    assert.match(command, /ARMORER_PROVIDER_ERROR_VISIBILITY_PATCH/);
    assert.match(command, /dispatchProviderError\(event, routing\);/);
    assert.match(command, /NANOCLAW_CLI_SOCKET_PATH/);
    assert.match(command, /scripts\/chat\.ts/);
    assert.ok(command.indexOf("ensureOneCliCertRelocationPatch();") < command.indexOf("corepack pnpm run build"));
    assert.ok(command.indexOf("ensureDockerMountRealpathPatch();") < command.indexOf("corepack pnpm run build"));
    assert.ok(command.indexOf("ensureCodexHomeAuthPatch();") < command.indexOf("corepack pnpm run build"));
    assert.ok(command.indexOf("ensureProviderErrorVisibilityPatch();") < command.indexOf("corepack pnpm run build"));
    assert.ok(command.indexOf("NANOCLAW_CLI_SOCKET_PATH") < command.indexOf("corepack pnpm run build"));
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw Telegram pairing restarts runtime with token before scrubbing local files", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-telegram-pair-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    await mkdir(configDir, { recursive: true });
    await mkdir(installDir, { recursive: true });
    await writeFile(join(installDir, ".env"), "WEBHOOK_PORT=49152\nNANOCLAW_PROVIDER=codex\nNANOCLAW_MODEL=gpt-5.5\n");
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        nanoclaw: {
          name: "nanoclaw",
          install_path: installDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          app_config_state: { enabled_channels: ["telegram"] },
          vault_provider: "armorer",
          armorer_vault: {
            secret_keys: { TELEGRAM_BOT_TOKEN: "NANOCLAW__TELEGRAM_BOT_TOKEN" }
          }
        }
      })
    );
    const storage = new ArmorerCoreStorage({ configDir });
    const store = new ArmorerConfigStore({ configDir });
    await store.saveToVault("NANOCLAW__TELEGRAM_BOT_TOKEN", "123456:abcdefghijklmnopqrstuvwxyzABCDEFGHI", {
      description: "NanoClaw Telegram token",
      aliases: ["TELEGRAM_BOT_TOKEN"]
    });

    const started = await startNanoclawTelegramPairing("nanoclaw", { configDir, storage, waitForCompletion: true });
    assert.equal(started.ok, true);
    assert.match(started.message, /private chat with the bot and send only the 4-digit code/);

    const job = await storage.readJob(started.job_id);
    assert.ok(job);
    const command = job.command;
    assert.match(command, /Restarting NanoClaw so Telegram credentials are loaded/);
    assert.match(command, /nohup env TELEGRAM_BOT_TOKEN=.*\$TELEGRAM_BOT_TOKEN/);
    assert.match(command, /createPairing/);
    assert.match(command, /createMessagingGroupAgent/);
    assert.match(command, /Wired Telegram/);
    assert.match(command, /trap nanoclaw_scrub_local_secrets EXIT/);
    assert.match(command, /Materialized NanoClaw Telegram token for startup/);
    assert.match(command, /Scrubbed local NanoClaw secret files/);
    assert.match(command, /private chat with the bot, send only this 4-digit code/);
    assert.match(command, /groups with privacy enabled, send @botname <code> instead/);
    assert.match(command, /ARMORER_NANOCLAW_TELEGRAM_PAIRING_WAIT_MS \|\| 600000/);
    assert.match(command, /send the exact NanoClaw code shown above/);
    const nohupIndex = command.indexOf("nohup env TELEGRAM_BOT_TOKEN");
    const postStartScrubIndex = command.lastIndexOf("Scrubbed local NanoClaw secret files");
    assert.ok(command.indexOf("bash setup/add-telegram.sh") < command.indexOf("nohup env TELEGRAM_BOT_TOKEN"));
    assert.ok(command.indexOf("Materialized NanoClaw Telegram token for startup") < command.indexOf("bash setup/add-telegram.sh"));
    assert.ok(nohupIndex < postStartScrubIndex);
    assert.ok(postStartScrubIndex < command.indexOf("createPairing"));
    assert.ok(command.indexOf("createPairing") < command.indexOf("createMessagingGroupAgent"));
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("OneCLI cert mount relocation handles host temp paths and Docker volume edge cases", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-onecli-certs-"));
  try {
    const dataDir = join(root, "data");
    const macCert = join(root, "var", "folders", "zz", "T", "onecli-combined-ca.pem");
    const linuxCert = join(root, "tmp", "onecli-gateway-ca.pem");
    const spacedColonCert = join(root, "drive:C", "path with spaces", "onecli-combined-ca.pem");
    await mkdir(join(macCert, ".."), { recursive: true });
    await mkdir(join(linuxCert, ".."), { recursive: true });
    await mkdir(join(spacedColonCert, ".."), { recursive: true });
    await writeFile(macCert, "mac-cert");
    await writeFile(linuxCert, "linux-cert");
    await writeFile(spacedColonCert, "colon-cert");

    assert.deepEqual(parseOneCliCertVolumeSpec(`${spacedColonCert}:/tmp/onecli-combined-ca.pem:ro`), {
      hostPath: spacedColonCert,
      containerPath: "/tmp/onecli-combined-ca.pem",
      mode: "ro"
    });

    const args = [
      "-v",
      `${macCert}:/tmp/onecli-combined-ca.pem:ro`,
      "--volume",
      `${linuxCert}:/tmp/onecli-gateway-ca.pem:ro`,
      "-v",
      `${spacedColonCert}:/tmp/onecli-combined-ca.pem:ro`
    ];
    const logs = [];
    const relocated = relocateOneCliCertMounts(args, {
      dataDir,
      logger: { info: (message, details) => logs.push({ message, details }) }
    });

    assert.deepEqual(relocated, [
      "/tmp/onecli-combined-ca.pem",
      "/tmp/onecli-gateway-ca.pem",
      "/tmp/onecli-combined-ca.pem"
    ]);
    assert.match(args[1], /runtime\/onecli-certs\/onecli-combined-ca\.pem:\/tmp\/onecli-combined-ca\.pem:ro$/);
    assert.match(args[3], /runtime\/onecli-certs\/onecli-gateway-ca\.pem:\/tmp\/onecli-gateway-ca\.pem:ro$/);
    assert.match(args[5], /runtime\/onecli-certs\/onecli-combined-ca\.pem:\/tmp\/onecli-combined-ca\.pem:ro$/);
    assert.equal(await readFile(join(dataDir, "runtime", "onecli-certs", "onecli-combined-ca.pem"), "utf8"), "colon-cert");
    assert.equal(await readFile(join(dataDir, "runtime", "onecli-certs", "onecli-gateway-ca.pem"), "utf8"), "linux-cert");
    assert.equal(logs[0].message, "Relocated OneCLI cert mounts");
    assert.equal(logs[0].details.count, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OneCLI cert mount relocation rejects missing, directory, and empty cert sources", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-onecli-certs-invalid-"));
  try {
    const dataDir = join(root, "data");
    const directorySource = join(root, "cert-dir");
    const emptySource = join(root, "empty.pem");
    await mkdir(directorySource, { recursive: true });
    await writeFile(emptySource, "");

    assert.throws(
      () => relocateOneCliCertMounts(["-v", `${join(root, "missing.pem")}:/tmp/onecli-combined-ca.pem:ro`], { dataDir }),
      /OneCLI CA mount source is missing for \/tmp\/onecli-combined-ca\.pem/
    );
    assert.throws(
      () => relocateOneCliCertMounts(["--volume", `${directorySource}:/tmp/onecli-gateway-ca.pem:ro`], { dataDir }),
      /must be a non-empty file, got directory/
    );
    assert.throws(
      () => relocateOneCliCertMounts(["-v", `${emptySource}:/tmp/onecli-combined-ca.pem:ro`], { dataDir }),
      /must be a non-empty file/
    );
  } finally {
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
      { configDir, storage, waitForCompletion: true }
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

test("NanoClaw setup does not reuse Armorer's Telegram bot token", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-armorer-telegram-"));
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
    await store.saveToVault("ARMORER_TELEGRAM_BOT_TOKEN", "123456:abcdefghijklmnopqrstuvwxyzABCDEFGHI", {
      description: "Armorer Telegram bot token",
      aliases: ["TELEGRAM_BOT_TOKEN"]
    });

    const before = await nanoclawSetupSummary("nanoclaw", { configDir, storage });
    assert.equal(before.channels.options.find((channel) => channel.key === "telegram").configured, false);
    assert.equal(before.environment.credential_reuse.telegram_key, "");

    const applied = await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "codex",
        model: "gpt-5.4",
        enabledChannels: ["telegram"]
      },
      { configDir, storage, waitForCompletion: true }
    );

    assert.equal(applied.ok, true);
    assert.equal(applied.armorer_vault.secret_keys.TELEGRAM_BOT_TOKEN, undefined);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw aliases can own distinct Telegram bot tokens", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-distinct-telegram-"));
  try {
    const configDir = join(root, "config");
    const nanoOneDir = join(root, "nano-one");
    const nanoTwoDir = join(root, "nano-two");
    await mkdir(configDir, { recursive: true });
    await mkdir(nanoOneDir, { recursive: true });
    await mkdir(nanoTwoDir, { recursive: true });
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        "nano-one": {
          name: "nano-one",
          install_path: nanoOneDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          app_config_state: {}
        },
        "nano-two": {
          name: "nano-two",
          install_path: nanoTwoDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          app_config_state: {}
        }
      })
    );

    const storage = new ArmorerCoreStorage({ configDir });
    const first = await applyNanoclawSetup(
      "nano-one",
      {
        displayName: "Operator",
        agentName: "Terminal Agent One",
        provider: "codex",
        model: "gpt-5.4",
        enabledChannels: ["telegram"],
        telegramBotToken: "111111:telegramTokenForNanoOneABCDE"
      },
      { configDir, storage, waitForCompletion: true }
    );
    const second = await applyNanoclawSetup(
      "nano-two",
      {
        displayName: "Operator",
        agentName: "Terminal Agent Two",
        provider: "codex",
        model: "gpt-5.4",
        enabledChannels: ["telegram"],
        telegramBotToken: "222222:telegramTokenForNanoTwoABCDE"
      },
      { configDir, storage, waitForCompletion: true }
    );

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(first.armorer_vault.secret_keys.TELEGRAM_BOT_TOKEN, "NANO_ONE__TELEGRAM_BOT_TOKEN");
    assert.equal(second.armorer_vault.secret_keys.TELEGRAM_BOT_TOKEN, "NANO_TWO__TELEGRAM_BOT_TOKEN");

    const registry = await readRegistry(configDir);
    assert.equal(registry["nano-one"].armorer_vault.secret_keys.TELEGRAM_BOT_TOKEN, "NANO_ONE__TELEGRAM_BOT_TOKEN");
    assert.equal(registry["nano-two"].armorer_vault.secret_keys.TELEGRAM_BOT_TOKEN, "NANO_TWO__TELEGRAM_BOT_TOKEN");
    const store = new ArmorerConfigStore({ configDir });
    assert.equal(await store.getKey("NANO_ONE__TELEGRAM_BOT_TOKEN"), "111111:telegramTokenForNanoOneABCDE");
    assert.equal(await store.getKey("NANO_TWO__TELEGRAM_BOT_TOKEN"), "222222:telegramTokenForNanoTwoABCDE");
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw setup rejects a Telegram token owned by another NanoClaw alias", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-alias-telegram-conflict-"));
  try {
    const configDir = join(root, "config");
    const nanoOneDir = join(root, "nano-one");
    const nanoTwoDir = join(root, "nano-two");
    await mkdir(configDir, { recursive: true });
    await mkdir(nanoOneDir, { recursive: true });
    await mkdir(nanoTwoDir, { recursive: true });
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        "nano-one": {
          name: "nano-one",
          install_path: nanoOneDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          app_config_state: { enabled_channels: ["telegram"] },
          vault_provider: "armorer",
          armorer_vault: {
            secret_keys: { TELEGRAM_BOT_TOKEN: "NANO_ONE__TELEGRAM_BOT_TOKEN" }
          }
        },
        "nano-two": {
          name: "nano-two",
          install_path: nanoTwoDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          app_config_state: {}
        }
      })
    );
    const storage = new ArmorerCoreStorage({ configDir });
    const token = "123456:sharedTelegramTokenShouldFailABCDE";
    const store = new ArmorerConfigStore({ configDir });
    await store.saveToVault("NANO_ONE__TELEGRAM_BOT_TOKEN", token, {
      description: "nano-one Telegram bot token",
      aliases: ["TELEGRAM_BOT_TOKEN"]
    });

    const applied = await applyNanoclawSetup(
      "nano-two",
      {
        displayName: "Operator",
        agentName: "Terminal Agent Two",
        provider: "codex",
        model: "gpt-5.4",
        enabledChannels: ["telegram"],
        telegramBotToken: token
      },
      { configDir, storage, waitForCompletion: true }
    );

    assert.equal(applied.ok, false);
    assert.equal(applied.conflict, "telegram_token_already_owned");
    assert.equal(applied.owner_type, "installed_agent");
    assert.equal(applied.owner_alias, "nano-one");
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw setup rejects Armorer's Telegram token when supplied explicitly", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-explicit-armorer-conflict-"));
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
    const token = "123456:armorerTelegramTokenShouldFailABCDE";
    const store = new ArmorerConfigStore({ configDir });
    await store.setArmorerTelegramBotToken(token);

    const applied = await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "codex",
        model: "gpt-5.4",
        enabledChannels: ["telegram"],
        telegramBotToken: token
      },
      { configDir, storage, waitForCompletion: true }
    );

    assert.equal(applied.ok, false);
    assert.equal(applied.conflict, "telegram_token_already_owned");
    assert.equal(applied.owner_type, "armorer");
    assert.equal(applied.owner_alias, "armorer");
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("OpenClaw supports Minimax while NanoClaw hides unsupported Minimax setup", async () => {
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
    assert.equal(beforeNanoClaw.options.providers.includes("minimax"), false);
    assert.equal(beforeNanoClaw.options.installed_providers.includes("minimax"), false);
    assert.equal(beforeNanoClaw.options.provider_models.minimax, undefined);
    assert.equal(beforeNanoClaw.options.provider_default_models.minimax, undefined);
    assert.equal(beforeNanoClaw.options.provider_secret_routes.minimax, undefined);
    assert.deepEqual(beforeNanoClaw.defaults.enabled_channels, []);

    const openclaw = await applyOpenclawSetup(
      "openclaw",
      { provider: "minimax", model: "MiniMax-M2.7", providerApiKey: "mm-openclaw", telegramEnabled: false },
      { configDir, storage, waitForCompletion: true }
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
      { configDir, storage, waitForCompletion: true }
    );
    assert.equal(nanoclaw.ok, false);
    assert.match(nanoclaw.message, /not available in Armorer-managed setup/);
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

test("NanoClaw setup rejects custom provider secrets without a managed provider add-on", async () => {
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
    assert.equal(applied.ok, false);
    assert.match(applied.message, /not available in Armorer-managed setup/);
    await assert.rejects(readFile(join(configDir, "armorer-vault.json"), "utf8"));
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
