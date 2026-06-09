import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import Database from "better-sqlite3";

import {
  ArmorerConfigStore,
  ArmorerCoreStorage,
  applyNanoclawSetup,
  applyOpenclawSetup,
  createDebugBundle,
  installNanoclawProviderAddon,
  nanoclawSetupSummary,
  openclawSetupSummary,
  readRegistry,
  startNanoclawTelegramPairing,
  startLifecycleJob,
  writeRegistry
} from "../dist/index.js";
import {
  parseOneCliCertVolumeSpec,
  relocateOneCliCertMounts
} from "../dist/nanoclaw-onecli-certs.js";

process.env.ARMORER_OBSERVABILITY_AUTOSTART = "0";

const nodeRequire = createRequire(import.meta.url);

async function installFakeGuard(configDir) {
  const guardBin = join(configDir, "fake-armorer-guard.mjs");
  await writeFile(
    guardBin,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('armorer-guard 99.0.0');
  process.exit(0);
}
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({
    suspicious: false,
    sanitized_text: '',
    reasons: [],
    confidence: 0,
    scan_id: 'test-clean'
  }));
});
`
  );
  await chmod(guardBin, 0o755);
  await writeFile(join(configDir, "guard_settings.json"), JSON.stringify({ guard_enabled: true, binary_path: guardBin }));
  return guardBin;
}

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
    const setupJob = await storage.readJob(applied.job_id);
    assert.ok(setupJob);
    assert.match(setupJob.command, /Using Armorer Vault for NanoClaw credentials/);
    assert.match(setupJob.command, /Building\/verifying NanoClaw agent container/);
    assert.match(setupJob.command, /Starting Colima for NanoClaw container setup/);
    assert.match(setupJob.command, /Using Colima Docker socket for NanoClaw/);
    assert.match(setupJob.command, /Checking Dockerfile frontend \$\{frontend\}/);
    assert.match(setupJob.command, /spawn\('docker', \['pull', frontend\]/);
    assert.match(setupJob.command, /Docker could not resolve Dockerfile frontend \$\{frontend\} within 45s/);
    assert.match(setupJob.command, /pnpm exec tsx setup\/index\.ts --step container/);
    assert.doesNotMatch(setupJob.command, /setup\/index\.ts --step onecli/);
    assert.doesNotMatch(setupJob.command, /ONECLI_URL/);
    assert.match(setupJob.command, /armorer_wait_nanoclaw_socket/);
    assert.match(setupJob.command, /ARMORER_NANOCLAW_NODE_RESOLVED.*node.*dist\/index\.js/);
    assert.match(setupJob.command, /armorer_verify_native/);
    assert.match(setupJob.command, /\$_armorer_node.*require.*better-sqlite3/);
    assert.match(setupJob.command, /ARMORER_WORKER_WRITABLE_MOUNTS_PATCH/);
    assert.match(setupJob.command, /Normalized NanoClaw runtime permissions/);
    assert.match(setupJob.command, /scripts\/upgrade-state\.ts set/);
    assert.match(setupJob.command, /Verified NanoClaw upgrade-state marker/);
    assert.match(setupJob.command, /\.armorer-run\.pid/);
    assert.match(setupJob.command, /host_processes\/nanoclaw\.json/);
    assert.match(setupJob.command, /NanoClaw setup verification complete; daemon is running/);
    assert.match(setupJob.command, /NanoClaw daemon did not open CLI socket/);

    const env = await readFile(join(installDir, ".env"), "utf8");
    assert.doesNotMatch(env, /ANTHROPIC_API_KEY=/);
    assert.doesNotMatch(env, /ONECLI_URL=/);
    assert.doesNotMatch(env, /sk-ant-test/);

    const registry = await readRegistry(configDir);
    assert.equal(registry.nanoclaw.vault_provider, "armorer");
    assert.equal(registry.nanoclaw.app_config_state.credential_gateway, "armorer_vault");
    assert.equal(registry.nanoclaw.armorer_vault.secret_keys.ANTHROPIC_API_KEY, "NANOCLAW__ANTHROPIC_API_KEY");
    const vaultFile = await readFile(join(configDir, "armorer-vault.json"), "utf8");
    assert.doesNotMatch(vaultFile, /sk-ant-test/);
  } finally {
    await cleanupTempRoot(root);
  }
});

test("NanoClaw setup normalizes structured channel and skill choices for aliases", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-structured-choices-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "armorer-reddit");
    await mkdir(configDir, { recursive: true });
    await mkdir(installDir, { recursive: true });
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        "armorer-reddit": {
          name: "armorer-reddit",
          install_path: installDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          app_config_state: {}
        }
      })
    );

    const storage = new ArmorerCoreStorage({ configDir });
    const applied = await applyNanoclawSetup(
      "armorer-reddit",
      {
        displayName: "Cristian",
        agentName: "Terminal Agent",
        provider: "minimax",
        model: "MiniMax-M3",
        minimaxApiKey: "mm-structured-secret",
        channels: { item: "telegram" },
        skills: { item: "agent-browser" },
        telegramBotToken: "123456:abcdefghijklmnopqrstuvwxyzABCDEFGHI",
        timezone: "America/New_York"
      },
      {
        configDir,
        storage,
        waitForCompletion: true,
        telegramTokenValidator: async () => ({ ok: true, bot_valid: true, status: "telegram_token_valid", username: "armorer_reddit_bot" })
      }
    );

    assert.equal(applied.ok, true);
    assert.deepEqual(applied.pending_pairing_channels, ["telegram"]);
    assert.equal(applied.armorer_vault.secret_keys.MINIMAX_API_KEY, "ARMORER_REDDIT__MINIMAX_API_KEY");
    assert.equal(applied.armorer_vault.secret_keys.TELEGRAM_BOT_TOKEN, "ARMORER_REDDIT__TELEGRAM_BOT_TOKEN");

    const registry = await readRegistry(configDir);
    assert.deepEqual(registry["armorer-reddit"].channels_enabled, ["telegram"]);
    assert.deepEqual(registry["armorer-reddit"].skills_enabled, ["agent-browser"]);
    assert.deepEqual(registry["armorer-reddit"].app_config_state.enabled_channels, ["telegram"]);
    assert.deepEqual(registry["armorer-reddit"].app_config_state.enabled_skills, ["agent-browser"]);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw setup rejects invalid Telegram bot token before creating setup job", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-invalid-telegram-"));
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
        provider: "codex",
        model: "gpt-5.5",
        enabledChannels: ["telegram"],
        telegramBotToken: "123456:abcdefghijklmnopqrstuvwxyzABCDEFGHI",
        timezone: "UTC"
      },
      {
        configDir,
        storage,
        waitForCompletion: true,
        telegramTokenValidator: async () => ({
          ok: false,
          bot_valid: false,
          status: "telegram_token_invalid",
          message: "Telegram bot token is invalid or revoked.",
          sanitized_error: "Telegram getMe returned 404."
        })
      }
    );

    assert.equal(applied.ok, false);
    assert.equal(applied.status, "telegram_token_invalid");
    assert.equal(applied.channel, "telegram");
    assert.equal(applied.bot_valid, false);
    assert.match(applied.message, /invalid or revoked/i);
    assert.equal((await storage.listJobs()).length, 0);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw setup summary requires attention after failed setup verification job", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-failed-setup-summary-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    await mkdir(configDir, { recursive: true });
    await mkdir(installDir, { recursive: true });
    await writeFile(join(installDir, ".env"), "NANOCLAW_DISPLAY_NAME=Operator\nNANOCLAW_PROVIDER=minimax\nNANOCLAW_MODEL=MiniMax-M3\n");
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        nanoclaw: {
          name: "nanoclaw",
          install_path: installDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          app_config_state: {
            primary_provider: "minimax",
            default_model: "MiniMax-M3",
            nanoclaw_setup_status: "failed",
            nanoclaw_setup_job_id: "failed-nanoclaw-setup"
          },
          armorer_vault: {
            provider: "armorer",
            secret_keys: { MINIMAX_API_KEY: "NANOCLAW__MINIMAX_API_KEY" }
          }
        }
      })
    );

    const storage = new ArmorerCoreStorage({ configDir });
    await storage.writeJob({
      job_id: "failed-nanoclaw-setup",
      type: "nanoclaw_setup",
      status: "failed",
      phase: "failed",
      message: "Job failed.",
      cwd: installDir,
      started_at: Date.now() / 1000,
      recent_output: ["ERROR: runtime_not_available"],
      returncode: 2
    });

    const summary = await nanoclawSetupSummary("nanoclaw", { configDir, storage });
    assert.equal(summary.setup.requires_setup, true);
    assert.equal(summary.setup.setup_job_status, "failed");
    assert.equal(summary.setup.setup_job_requires_attention, true);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw setup summary reports upgrade-state marker readiness", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-upgrade-state-summary-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    await mkdir(join(installDir, "scripts"), { recursive: true });
    await mkdir(join(installDir, "data"), { recursive: true });
    await writeFile(join(installDir, "package.json"), JSON.stringify({ version: "2.1.0" }));
    await writeFile(join(installDir, "scripts", "upgrade-state.ts"), "console.log('set');\n");
    await writeFile(join(installDir, ".env"), "NANOCLAW_DISPLAY_NAME=Operator\nNANOCLAW_PROVIDER=codex\nNANOCLAW_MODEL=gpt-5.5\n");
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        nanoclaw: {
          name: "nanoclaw",
          install_path: installDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          app_config_state: { nanoclaw_setup_status: "completed" }
        }
      })
    );

    const storage = new ArmorerCoreStorage({ configDir });
    const missing = await nanoclawSetupSummary("nanoclaw", { configDir, storage });
    assert.equal(missing.setup.upgrade_state, "missing");
    assert.equal(missing.setup.upgrade_requires_attention, true);
    assert.equal(missing.setup.requires_setup, true);

    await writeFile(join(installDir, "data", "upgrade-state.json"), JSON.stringify({ version: "2.1.0" }));
    const current = await nanoclawSetupSummary("nanoclaw", { configDir, storage });
    assert.equal(current.setup.upgrade_state, "current");
    assert.equal(current.setup.upgrade_requires_attention, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw setup rejects OneCLI credential gateway inputs", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-reject-onecli-"));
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
    const onecliGateway = await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "codex",
        model: "gpt-5.5",
        credentialGateway: "onecli"
      },
      { configDir, storage, waitForCompletion: true }
    );
    assert.equal(onecliGateway.ok, false);
    assert.match(onecliGateway.message, /Armorer Vault/);
    assert.match(onecliGateway.message, /OneCLI/);

    const onecliUrl = await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "codex",
        model: "gpt-5.5",
        credentialGateway: "armorer_vault",
        onecliUrl: "http://127.0.0.1:10254"
      },
      { configDir, storage, waitForCompletion: true }
    );
    assert.equal(onecliUrl.ok, false);
    assert.match(onecliUrl.message, /OneCLI URLs are legacy/);
    await assert.rejects(readFile(join(installDir, ".env"), "utf8"));
    const jobs = await storage.listJobs();
    assert.equal(jobs.length, 0);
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

test("NanoClaw setup exposes MiniMax through Claude SDK compatibility", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-minimax-"));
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
    assert.deepEqual(before.options.providers, ["codex", "claude", "minimax"]);
    assert.equal(before.defaults.provider, "codex");
    assert.equal(before.defaults.model, "gpt-5.5");
    assert.deepEqual(before.options.provider_models.minimax, ["MiniMax-M3", "MiniMax-M2.7"]);
    assert.equal(before.options.provider_default_models.minimax, "MiniMax-M3");
    assert.equal(before.options.provider_secret_routes.minimax.key, "MINIMAX_API_KEY");
    assert.equal(before.options.provider_secret_routes.minimax.headerName, "X-Api-Key");

    const applied = await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "minimax",
        model: "MiniMax-M2.7",
        providerApiKey: "sk-minimax-runtime"
      },
      { configDir, storage, waitForCompletion: false }
    );
    assert.equal(applied.ok, true);
    assert.equal(applied.armorer_vault.secret_keys.MINIMAX_API_KEY, "NANOCLAW__MINIMAX_API_KEY");
    const setupJob = await storage.readJob(applied.job_id);
    assert.ok(setupJob);
    assert.match(setupJob.command, /NanoClaw MiniMax provider wired through Claude SDK compatibility/);
    assert.match(setupJob.command, /src\/providers\/minimax\.ts/);
    assert.match(setupJob.command, /container\/agent-runner\/src\/providers\/minimax\.ts/);
    assert.match(setupJob.command, /ANTHROPIC_BASE_URL: anthropicBaseUrl/);
    assert.match(setupJob.command, /ANTHROPIC_API_KEY:\[REDACTED_SECRET_VALUE\]/);
    assert.match(setupJob.command, /registerProvider\('minimax'/);
    assert.match(setupJob.command, /return \['codex', 'claude', 'minimax', 'opencode'\]\.includes\(provider\);/);
    assert.match(setupJob.command, /Skipping OneCLI gateway for Armorer-managed provider/);
    assert.match(setupJob.command, /Checking Dockerfile frontend \$\{frontend\}/);
    assert.match(setupJob.command, /spawn\('docker', \['pull', frontend\]/);
    assert.match(setupJob.command, /Docker could not resolve Dockerfile frontend \$\{frontend\} within 45s/);
    const env = await readFile(join(installDir, ".env"), "utf8");
    assert.match(env, /NANOCLAW_PROVIDER=minimax/);
    assert.match(env, /NANOCLAW_MODEL=MiniMax-M2\.7/);
    assert.match(env, /ANTHROPIC_BASE_URL=https:\/\/api\.minimax\.io\/anthropic/);
    assert.match(env, /ARMORER_NANOCLAW_SKIP_ONECLI_GATEWAY=1/);
    assert.doesNotMatch(env, /sk-minimax-runtime/);
    const vaultFile = await readFile(join(configDir, "armorer-vault.json"), "utf8");
    assert.doesNotMatch(vaultFile, /sk-minimax-runtime/);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw setup reuses an active setup job for duplicate applies", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-active-setup-dedupe-"));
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
    await storage.writeJob({
      job_id: "running-nanoclaw-setup",
      type: "nanoclaw_setup",
      status: "running",
      phase: "running",
      message: "NanoClaw setup is running.",
      cwd: installDir,
      started_at: Date.now() / 1000,
      recent_output: []
    });

    const applied = await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "codex",
        model: "gpt-5.4-mini"
      },
      { configDir, storage }
    );

    assert.equal(applied.ok, true);
    assert.equal(applied.reused_existing_job, true);
    assert.equal(applied.job_id, "running-nanoclaw-setup");
    await assert.rejects(readFile(join(installDir, ".env"), "utf8"));
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw setup skips a completed same-config setup without explicit new secrets", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-completed-setup-dedupe-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    const webhookPort = "43123";
    const setupSignature = testNanoclawSetupSignature({
      agent: "nanoclaw",
      displayName: "Operator",
      agentName: "Terminal Agent",
      provider: "codex",
      model: "gpt-5.4-mini",
      runtime_auth_mode: "armorer-vault-runtime-env-v1",
      credentialGateway: "armorer_vault",
      timezone: "UTC",
      webhookPort,
      enabledChannels: [],
      enabledSkills: [],
      secretKeys: [],
      connectionGrantIds: []
    });
    await mkdir(configDir, { recursive: true });
    await mkdir(installDir, { recursive: true });
    await writeRegistry({
      nanoclaw: {
        name: "nanoclaw",
        install_path: installDir,
        agent_id: "nanoclaw",
        install_type: "host-process",
        app_config_state: {
          primary_provider: "codex",
          default_model: "gpt-5.4-mini",
          enabled_channels: [],
          nanoclaw_setup_signature: setupSignature,
          nanoclaw_setup_status: "completed",
          nanoclaw_setup_job_id: "completed-nanoclaw-setup"
        },
        armorer_vault: {
          provider: "armorer",
          secret_keys: {},
          connection_grants: []
        }
      }
    }, configDir);

    const storage = new ArmorerCoreStorage({ configDir });
    await storage.writeJob({
      job_id: "completed-nanoclaw-setup",
      type: "nanoclaw_setup",
      status: "completed",
      phase: "done",
      message: "Job completed successfully.",
      cwd: installDir,
      started_at: Date.now() / 1000,
      recent_output: [],
      returncode: 0
    });

    const applied = await applyNanoclawSetup(
      "nanoclaw",
      {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "codex",
        model: "gpt-5.4-mini",
        webhookPort
      },
      { configDir, storage }
    );

    assert.equal(applied.ok, true);
    assert.equal(applied.reused_existing_job, true);
    assert.equal(applied.already_configured, true);
    assert.equal(applied.job_id, "completed-nanoclaw-setup");
    assert.equal((await storage.listJobs()).length, 1);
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
    assert.match(command, /copiedCodexAuth/);
    assert.match(command, /NanoClaw Codex auth missing/);
    assert.match(command, /parseOneCliCertVolumeSpec/);
    assert.match(command, /relocateOneCliCertMounts\(args\);/);
    assert.match(command, /ARMORER_CODEX_ONECLI_GATEWAY_SKIP_PATCH/);
    assert.match(command, /shouldSkipOneCliGatewayForCodex/);
    assert.match(command, /ARMORER_NANOCLAW_SKIP_ONECLI_GATEWAY/);
    assert.match(command, /Skipping OneCLI gateway for Armorer-managed provider/);
    assert.match(command, /ARMORER_DOCKER_MOUNT_REALPATH_PATCH/);
    assert.match(command, /canonicalHostMountPath/);
    assert.match(command, /ARMORER_WORKER_LOG_CAPTURE_PATCH/);
    assert.match(command, /ARMORER_WORKER_WRITABLE_MOUNTS_PATCH/);
    assert.match(command, /Normalized NanoClaw runtime permissions/);
    assert.match(command, /redactWorkerContainerLogChunk/);
    assert.match(command, /appendWorkerContainerLog/);
    assert.match(command, /ARMORER_NANOCLAW_KEEP_WORKER/);
    assert.match(command, /ARMORER_PROVIDER_ERROR_VISIBILITY_PATCH/);
    assert.match(command, /dispatchProviderError\(event, routing\);/);
    assert.match(command, /NANOCLAW_CLI_SOCKET_PATH/);
    assert.match(command, /scripts\/chat\.ts/);
    assert.match(command, /ARMORER_NANOCLAW_BUN_ARCHIVE/);
    assert.match(command, /ARMORER_VENDORED_BUN_PATCH/);
    assert.match(command, /corepack prepare \\?"pnpm@/);
    assert.match(command, /npm install --global --force \\?"pnpm@/);
    assert.match(command, /pnpm --version \| grep -Fx/);
    assert.match(command, /pnpm rebuild better-sqlite3/);
    assert.doesNotMatch(command, /corepack pnpm/);
    assert.ok(command.indexOf("ensureOneCliCertRelocationPatch();") < command.indexOf("pnpm run build"));
    assert.ok(command.indexOf("ensureManagedCodexGatewayPatch();") < command.indexOf("pnpm run build"));
    assert.ok(command.indexOf("ensureDockerMountRealpathPatch();") < command.indexOf("pnpm run build"));
    assert.ok(command.indexOf("ensureCodexHomeAuthPatch();") < command.indexOf("pnpm run build"));
    assert.ok(command.indexOf("ensureWorkerContainerLogCapturePatch();") < command.indexOf("pnpm run build"));
    assert.ok(command.indexOf("ensureProviderErrorVisibilityPatch();") < command.indexOf("pnpm run build"));
    assert.ok(command.indexOf("NANOCLAW_CLI_SOCKET_PATH") < command.indexOf("pnpm run build"));
    assert.ok(command.indexOf("ensureVendoredBunDockerfilePatch();") < command.indexOf("pnpm run build"));
    assert.match(command, /Checking Dockerfile frontend \$\{frontend\}/);
    assert.match(command, /spawn\('docker', \['pull', frontend\]/);
    assert.match(command, /Docker could not resolve Dockerfile frontend \$\{frontend\} within 45s/);
    assert.ok(command.indexOf("Dockerfile frontend") > command.indexOf("pnpm run build"));
    assert.ok(command.indexOf("Dockerfile frontend") < command.indexOf("pnpm exec tsx setup/index.ts --step container"));
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw MiniMax add-on creates Claude SDK compatibility providers idempotently", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-minimax-addon-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    await mkdir(configDir, { recursive: true });
    await mkdir(join(installDir, "src", "providers"), { recursive: true });
    await mkdir(join(installDir, "container", "agent-runner", "src", "providers"), { recursive: true });
    await writeFile(join(installDir, "src", "providers", "index.ts"), "import './claude.js';\n");
    await writeFile(join(installDir, "container", "agent-runner", "src", "providers", "index.ts"), "import './claude.js';\n");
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
    const started = await installNanoclawProviderAddon("nanoclaw", "minimax", { configDir, storage, waitForCompletion: true });
    assert.equal(started.ok, true);
    const job = await storage.readJob(started.job_id);
    assert.equal(job.status, "completed");
    assert.match(job.command, /NanoClaw MiniMax provider wired through Claude SDK compatibility/);

    const hostProvider = await readFile(join(installDir, "src", "providers", "minimax.ts"), "utf8");
    assert.match(hostProvider, /registerProviderContainerConfig\('minimax'/);
    assert.match(hostProvider, /ANTHROPIC_BASE_URL: anthropicBaseUrl/);
    assert.match(hostProvider, /ANTHROPIC_API_KEY: ctx\.hostEnv\.MINIMAX_API_KEY/);
    assert.match(hostProvider, /https:\/\/api\.minimax\.io\/anthropic/);

    const workerProvider = await readFile(join(installDir, "container", "agent-runner", "src", "providers", "minimax.ts"), "utf8");
    assert.match(workerProvider, /new ClaudeProvider/);
    assert.match(workerProvider, /registerProvider\('minimax'/);
    assert.match(workerProvider, /ANTHROPIC_API_KEY: opts\.env\?\.ANTHROPIC_API_KEY/);

    const hostIndex = await readFile(join(installDir, "src", "providers", "index.ts"), "utf8");
    const workerIndex = await readFile(join(installDir, "container", "agent-runner", "src", "providers", "index.ts"), "utf8");
    assert.equal((hostIndex.match(/import '\.\/minimax\.js';/g) || []).length, 1);
    assert.equal((workerIndex.match(/import '\.\/minimax\.js';/g) || []).length, 1);

    const second = await installNanoclawProviderAddon("nanoclaw", "minimax", { configDir, storage, waitForCompletion: true });
    assert.equal(second.ok, true);
    const hostIndexAfter = await readFile(join(installDir, "src", "providers", "index.ts"), "utf8");
    assert.equal((hostIndexAfter.match(/import '\.\/minimax\.js';/g) || []).length, 1);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw Codex add-on patches buildMounts across upstream layout shifts", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-codex-buildmounts-"));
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
    const patchScript = extractNanoclawProviderAddonNodePatch(job.command);

    const oldLayoutDir = join(root, "old-layout");
    await writeNanoclawProviderAddonFixture(oldLayoutDir, oldBuildMountsLayout());
    await runNodePatchScript(oldLayoutDir, patchScript);
    let patched = await readFile(join(oldLayoutDir, "src", "container-runner.ts"), "utf8");
    assert.match(patched, /ARMORER_CODEX_ONECLI_GATEWAY_SKIP_PATCH/);
    assert.match(patched, /shouldSkipOneCliGatewayForCodex\(provider, providerContribution\)/);
    assert.match(patched, /if \(shouldSkipOneCliGatewayForCodex\(provider, providerContribution\)\)/);
    assert.match(patched, /ARMORER_DOCKER_MOUNT_REALPATH_PATCH/);
    assert.match(patched, /return mounts\.map\(\(mount\) => \(\{ \.\.\.mount, hostPath: canonicalHostMountPath\(mount\.hostPath\) \}\)\);/);
    assert.match(patched, /ARMORER_WORKER_LOG_CAPTURE_PATCH/);
    assert.match(patched, /redactWorkerContainerLogChunk\(data\.toString\(\)\)/);
    assert.match(patched, /redacted-telegram-token/);
    assert.match(patched, /appendWorkerContainerLog\(containerName, 'stdout', data\)/);
    assert.match(patched, /appendWorkerContainerLog\(containerName, 'stderr', data\)/);
    assert.match(patched, /log\.warn\(line, \{ container: agentGroup\.folder, containerName, workerLog \}\)/);
    assert.match(patched, /Worker container exited with non-zero code/);
    assert.match(patched, /workerLog: workerContainerLogPath\(containerName\)/);
    assert.match(patched, /ARMORER_NANOCLAW_KEEP_WORKER === '1'/);
    assert.match(patched, /args\.splice\(rmIndex, 1\)/);
    const oldCodexProvider = await readFile(join(oldLayoutDir, "src", "providers", "codex.ts"), "utf8");
    assert.match(oldCodexProvider, /copiedCodexAuth/);
    assert.match(oldCodexProvider, /NanoClaw Codex auth missing/);
    assert.match(oldCodexProvider, /hostCodexDirs\.join\(', '\)/);
    const patchedBeforeSecondRun = patched;
    await runNodePatchScript(oldLayoutDir, patchScript);
    patched = await readFile(join(oldLayoutDir, "src", "container-runner.ts"), "utf8");
    assert.equal(patched, patchedBeforeSecondRun);

    const shiftedLayoutDir = join(root, "shifted-layout");
    await writeNanoclawProviderAddonFixture(shiftedLayoutDir, shiftedBuildMountsLayout());
    await writeFile(
      join(shiftedLayoutDir, "container", "Dockerfile"),
      [
        "ARG BUN_VERSION=1.3.0",
        "ENV PATH=\"/root/.bun/bin:${PATH}\"",
        "RUN echo ready",
        ""
      ].join("\n")
    );
    await runNodePatchScript(shiftedLayoutDir, patchScript);
    patched = await readFile(join(shiftedLayoutDir, "src", "container-runner.ts"), "utf8");
    assert.match(patched, /ARMORER_CODEX_ONECLI_GATEWAY_SKIP_PATCH/);
    assert.match(patched, /if \(shouldSkipOneCliGatewayForCodex\(provider, providerContribution\)\)/);
    assert.doesNotMatch(patched, /OneCLI gateway not applied — container will have no credentials/);
    assert.match(patched, /ARMORER_DOCKER_MOUNT_REALPATH_PATCH/);
    assert.match(patched, /ARMORER_WORKER_LOG_CAPTURE_PATCH/);
    assert.match(patched, /return mounts\.map\(\(mount\) => \(\{ \.\.\.mount, hostPath: canonicalHostMountPath\(mount\.hostPath\) \}\)\);/);
    const shiftedDockerfile = await readFile(join(shiftedLayoutDir, "container", "Dockerfile"), "utf8");
    assert.match(shiftedDockerfile, /ARG CODEX_VERSION=0\.124\.0/);
    assert.match(shiftedDockerfile, /ARG AGENT_BROWSER_VERSION=0\.27\.1/);
    assert.match(shiftedDockerfile, /@openai\/codex@\$\{CODEX_VERSION\}/);
    assert.match(shiftedDockerfile, /agent-browser@\$\{AGENT_BROWSER_VERSION\}/);
    assert.match(shiftedDockerfile, /apt-get install -y --no-install-recommends chromium/);
    assert.match(shiftedDockerfile, /ENV AGENT_BROWSER_EXECUTABLE_PATH=\/usr\/bin\/chromium/);
    assert.match(shiftedDockerfile, /AGENT_BROWSER_EXECUTABLE_PATH=\/usr\/bin\/chromium agent-browser doctor --offline --quick --json/);
    assert.doesNotMatch(shiftedDockerfile, /agent-browser install --with-deps/);
    const shiftedDockerfileBeforeSecondRun = shiftedDockerfile;
    await runNodePatchScript(shiftedLayoutDir, patchScript);
    assert.equal(await readFile(join(shiftedLayoutDir, "container", "Dockerfile"), "utf8"), shiftedDockerfileBeforeSecondRun);

    const legacyBrowserDir = join(root, "legacy-browser-layout");
    await writeNanoclawProviderAddonFixture(legacyBrowserDir, shiftedBuildMountsLayout());
    await writeFile(
      join(legacyBrowserDir, "container", "Dockerfile"),
      [
        "ARG BUN_VERSION=1.3.0",
        "ARG AGENT_BROWSER_VERSION=0.27.1",
        "ENV PATH=\"/root/.bun/bin:${PATH}\"",
        "RUN --mount=type=cache,target=/root/.cache/pnpm pnpm install -g \"agent-browser@latest\"",
        "RUN --mount=type=cache,target=/root/.cache/pnpm pnpm install -g \"agent-browser@${AGENT_BROWSER_VERSION}\" && agent-browser install --with-deps",
        "RUN echo ready",
        ""
      ].join("\n")
    );
    await runNodePatchScript(legacyBrowserDir, patchScript);
    const legacyDockerfile = await readFile(join(legacyBrowserDir, "container", "Dockerfile"), "utf8");
    assert.match(legacyDockerfile, /ARG AGENT_BROWSER_VERSION=0\.27\.1/);
    assert.match(legacyDockerfile, /agent-browser@\$\{AGENT_BROWSER_VERSION\}/);
    assert.match(legacyDockerfile, /apt-get install -y --no-install-recommends chromium/);
    assert.match(legacyDockerfile, /ENV AGENT_BROWSER_EXECUTABLE_PATH=\/usr\/bin\/chromium/);
    assert.match(legacyDockerfile, /agent-browser doctor --offline --quick --json/);
    assert.doesNotMatch(legacyDockerfile, /agent-browser@latest/);
    assert.doesNotMatch(legacyDockerfile, /agent-browser install --with-deps/);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw setup accepts agent-style snake_case payload aliases", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-snake-payload-"));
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
        display_name: "Operator",
        agent_name: "Terminal Agent",
        provider: "claude",
        model: "claude-sonnet-4-6",
        anthropic_api_key: "sk-ant-snake",
        enabled_channels: [],
        timezone: "UTC"
      },
      { configDir, storage, waitForCompletion: true }
    );
    assert.equal(applied.ok, true);

    const env = await readFile(join(installDir, ".env"), "utf8");
    assert.match(env, /NANOCLAW_DISPLAY_NAME=Operator/);
    assert.match(env, /NANOCLAW_AGENT_NAME=Terminal Agent/);
    assert.doesNotMatch(env, /sk-ant-snake/);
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
    assert.match(command, /armorer_wait_nanoclaw_socket/);
    assert.match(command, /ARMORER_NANOCLAW_NODE_RESOLVED.*node.*dist\/index\.js/);
    assert.match(command, /armorer_verify_native/);
    assert.match(command, /\$_armorer_node.*require.*better-sqlite3/);
    assert.match(command, /NanoClaw daemon did not open CLI socket/);
    assert.match(command, /createPairing/);
    assert.match(command, /createMessagingGroupAgent/);
    assert.match(command, /upsertUser/);
    assert.match(command, /getUserRoles/);
    assert.match(command, /grantRole/);
    assert.match(command, /hasAnyOwner/);
    assert.match(command, /addMember/);
    assert.match(command, /sender_scope: 'known'/);
    assert.match(command, /Wired Telegram/);
    assert.match(command, /TELEGRAM_BOT_USERNAME/);
    assert.match(command, /BOT_USERNAME:/);
    assert.match(command, /Persisted NanoClaw Telegram bot username for pairing/);
    assert.match(command, /ARMORER_TELEGRAM_PAIRING_RUNTIME_PATCH/);
    assert.match(command, /resolveTelegramBotUsername/);
    assert.match(command, /wireConsumedTelegramPairing/);
    assert.match(command, /botUsername: botUsername \|\| ''/);
    assert.match(command, /Telegram pairing candidate observed/);
    assert.match(command, /Telegram pairing consumed and wired/);
    assert.match(command, /trap nanoclaw_scrub_local_secrets EXIT/);
    assert.match(command, /Materialized NanoClaw Telegram token for startup/);
    assert.match(command, /Scrubbed local NanoClaw secret files/);
    assert.match(command, /ARMORER_WORKER_WRITABLE_MOUNTS_PATCH/);
    assert.match(command, /Normalized NanoClaw runtime permissions/);
    assert.match(command, /private chat with the bot, send only this 4-digit code/);
    assert.match(command, /groups with privacy enabled, send @botname <code> instead/);
    assert.match(command, /ARMORER_NANOCLAW_TELEGRAM_PAIRING_WAIT_MS \|\| 600000/);
    assert.match(command, /send the exact NanoClaw code shown above/);
    const spawnIndex = command.indexOf("const child = spawn(command");
    const postStartScrubIndex = command.lastIndexOf("Scrubbed local NanoClaw secret files");
    assert.ok(spawnIndex > -1, "detached daemon spawn not found in command");
    assert.ok(command.indexOf("bash setup/add-telegram.sh") < spawnIndex);
    assert.ok(command.indexOf("bash setup/add-telegram.sh") < command.indexOf("Persisted NanoClaw Telegram bot username"));
    assert.ok(command.indexOf("Persisted NanoClaw Telegram bot username") < command.indexOf("Patched NanoClaw Telegram runtime pairing interceptor"));
    assert.ok(command.indexOf("Patched NanoClaw Telegram runtime pairing interceptor") < spawnIndex);
    assert.ok(command.indexOf("Materialized NanoClaw Telegram token for startup") < command.indexOf("bash setup/add-telegram.sh"));
    assert.ok(spawnIndex < postStartScrubIndex);
    const createPairingCodeIndex = command.indexOf("const { createPairing } = fromModule");
    const waitWireIndex = command.lastIndexOf("Wired Telegram");
    assert.ok(createPairingCodeIndex > -1, "pairing code creation script not found");
    assert.ok(postStartScrubIndex < createPairingCodeIndex);
    assert.ok(createPairingCodeIndex < waitWireIndex);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw Telegram pairing reuses an active pairing job", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-telegram-active-dedupe-"));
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
          app_config_state: { enabled_channels: ["telegram"] }
        }
      })
    );

    const storage = new ArmorerCoreStorage({ configDir });
    await storage.writeJob({
      job_id: "running-telegram-pairing",
      type: "nanoclaw_telegram_pairing",
      status: "running",
      phase: "running",
      message: "Waiting for Telegram pairing.",
      cwd: installDir,
      started_at: Date.now() / 1000,
      recent_output: [
        "BOT_USERNAME: armorerbot",
        "=== NANOCLAW SETUP: PAIR_TELEGRAM_CODE ===",
        "CODE: 2473",
        "=== END ==="
      ]
    });

    const startedAt = Date.now();
    const started = await startNanoclawTelegramPairing("nanoclaw", { configDir, storage, waitForPairingCodeMs: 15000 });
    assert.equal(started.ok, true);
    assert.equal(started.reused_existing_job, true);
    assert.equal(started.waiting_for_user, true);
    assert.equal(started.job_id, "running-telegram-pairing");
    assert.equal(started.job_type, "nanoclaw_telegram_pairing");
    assert.equal(started.next, "track_job");
    assert.equal(started.pairing_code, "2473");
    assert.equal(started.bot_username, "armorerbot");
    assert.equal((await storage.listJobs()).length, 1);
    assert.ok(Date.now() - startedAt < 1000, "active pairing code should return without waiting for pairing completion");
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw Telegram pairing restarts watcher for an existing pending code", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-telegram-pending-dedupe-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    await mkdir(configDir, { recursive: true });
    await mkdir(join(installDir, "data"), { recursive: true });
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
            secret_keys: {
              OPENAI_API_KEY: "NANOCLAW__OPENAI_API_KEY",
              TELEGRAM_BOT_TOKEN: "NANOCLAW__TELEGRAM_BOT_TOKEN"
            }
          }
        }
      })
    );
    await writeFile(
      join(installDir, "data", "telegram-pairings.json"),
      JSON.stringify({ pairings: [{ code: "1122", intent: "main", status: "pending", createdAt: "2026-05-21T00:00:00.000Z" }] })
    );

    const storage = new ArmorerCoreStorage({ configDir });
    const store = new ArmorerConfigStore({ configDir });
    await store.saveToVault("NANOCLAW__TELEGRAM_BOT_TOKEN", "123456:abcdefghijklmnopqrstuvwxyzABCDEFGHI", {
      description: "NanoClaw Telegram token",
      aliases: ["TELEGRAM_BOT_TOKEN"]
    });
    const started = await startNanoclawTelegramPairing("nanoclaw", { configDir, storage });
    assert.equal(started.ok, true);
    assert.equal(started.waiting_for_user, true);
    assert.equal(started.pairing_code, "1122");
    assert.equal(started.pairing_state, "waiting_for_user");
    assert.equal(started.can_retry, true);
    assert.equal(started.restarted_watcher, true);
    assert.equal(started.job_type, "nanoclaw_telegram_pairing");
    assert.equal(started.next, "track_job");
    assert.ok(started.job_id);
    assert.equal((await storage.listJobs()).length, 1);
    const job = await storage.readJob(started.job_id);
    assert.ok(job);
    assert.match(job.command, /REASON: existing-pending/);
    assert.match(job.command, /TELEGRAM_BOT_USERNAME/);
    assert.match(job.command, /resolveTelegramBotUsername/);
    assert.match(job.command, /botUsername: botUsername \|\| ''/);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw Telegram pairing retires active jobs that advertise stale codes", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-telegram-stale-active-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    await mkdir(configDir, { recursive: true });
    await mkdir(join(installDir, "data"), { recursive: true });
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
    await writeFile(
      join(installDir, "data", "telegram-pairings.json"),
      JSON.stringify({ pairings: [{ code: "0997", intent: "main", status: "pending", createdAt: "2026-06-02T18:23:46.264Z" }] })
    );

    const storage = new ArmorerCoreStorage({ configDir });
    const store = new ArmorerConfigStore({ configDir });
    await store.saveToVault("NANOCLAW__TELEGRAM_BOT_TOKEN", "123456:abcdefghijklmnopqrstuvwxyzABCDEFGHI", {
      description: "NanoClaw Telegram token",
      aliases: ["TELEGRAM_BOT_TOKEN"]
    });
    await storage.writeJob({
      job_id: "stale-telegram-pairing",
      type: "nanoclaw_telegram_pairing",
      status: "running",
      phase: "running",
      message: "Waiting for stale Telegram pairing.",
      cwd: installDir,
      worker_pid: 999999999,
      started_at: Date.now() / 1000,
      recent_output: [
        "BOT_USERNAME: armorerbot",
        "=== NANOCLAW SETUP: PAIR_TELEGRAM_CODE ===",
        "CODE: 1799",
        "=== END ==="
      ]
    });

    const started = await startNanoclawTelegramPairing("nanoclaw", { configDir, storage });
    assert.equal(started.ok, true);
    assert.equal(started.waiting_for_user, true);
    assert.equal(started.pairing_code, "0997");
    assert.equal(started.pairing_state, "waiting_for_user");
    assert.equal(started.restarted_watcher, true);
    assert.notEqual(started.job_id, "stale-telegram-pairing");

    const stale = await storage.readJob("stale-telegram-pairing");
    assert.equal(stale.status, "failed");
    assert.equal(stale.phase, "cancelled");
    assert.equal(stale.result.error, "pairing_invalidated");
    assert.match(stale.message, /stale code/);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw Telegram pairing reports observed DMs that did not consume a pending code", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-telegram-diagnostic-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    const dataDir = join(installDir, "data");
    await mkdir(configDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        nanoclaw: {
          name: "nanoclaw",
          install_path: installDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          app_config_state: { enabled_channels: ["telegram"] }
        }
      })
    );
    await writeFile(
      join(dataDir, "telegram-pairings.json"),
      JSON.stringify({ pairings: [{ code: "7781", intent: "main", status: "pending", createdAt: "2026-05-21T00:00:00.000Z" }] })
    );
    const db = new Database(join(dataDir, "v2.db"));
    try {
      db.exec("CREATE TABLE unregistered_senders (platform_id TEXT, reason TEXT, created_at TEXT)");
      db.prepare("INSERT INTO unregistered_senders (platform_id, reason, created_at) VALUES (?, ?, ?)").run(
        "telegram:8773027794",
        "no_agent_wired",
        "2026-05-21T00:01:00.000Z"
      );
    } finally {
      db.close();
    }

    const storage = new ArmorerCoreStorage({ configDir });
    const started = await startNanoclawTelegramPairing("nanoclaw", { configDir, storage });
    assert.equal(started.ok, true);
    assert.equal(started.waiting_for_user, true);
    assert.equal(started.pairing_code, "7781");
    assert.equal(started.pairing_state, "waiting_for_user");
    assert.equal(started.can_retry, false);
    assert.match(started.diagnostics.join("\n"), /Telegram message was observed/);
    assert.equal(started.watcher_repair_error.ok, false);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("debug bundle captures redacted NanoClaw setup evidence and training references", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-debug-bundle-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    await mkdir(join(installDir, "data"), { recursive: true });
    await mkdir(join(configDir, "training_data", "raw", "2026-05-26"), { recursive: true });
    await writeFile(join(installDir, ".armorer-run.log"), "started\ntelegram token=123456:abcdefghijklmnopqrstuvwxyzABCDEFGHI\n");
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        nanoclaw: {
          name: "nanoclaw",
          install_path: installDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          app_config_state: { enabled_channels: ["telegram"] }
        }
      })
    );
    await writeFile(
      join(configDir, "training_data", "raw", "2026-05-26", "trace.json"),
      JSON.stringify({
        trace_id: "trace-1",
        timestamp: Date.now() / 1000,
        task_type: "manager_chat",
        outcome: "success",
        final_response: "ok",
        messages: [{ role: "user", content: "token=123456:abcdefghijklmnopqrstuvwxyzABCDEFGHI" }]
      })
    );
    const storage = new ArmorerCoreStorage({ configDir });
    await storage.writeJob({
      job_id: "debug-job",
      type: "nanoclaw_telegram_pairing",
      status: "running",
      phase: "running",
      message: "Pairing with token=123456:abcdefghijklmnopqrstuvwxyzABCDEFGHI",
      command: `bash -c "echo ${"x".repeat(5000)}"`,
      cwd: installDir,
      started_at: Date.now() / 1000,
      recent_output: ["CODE: 1234", "token=123456:abcdefghijklmnopqrstuvwxyzABCDEFGHI"]
    });

    const result = await createDebugBundle({ configDir, agent: "nanoclaw", since: "24h" });
    assert.equal(result.ok, true);
    const bundle = JSON.parse(await readFile(result.path, "utf8"));
    assert.equal(bundle.jobs[0].job_id, "debug-job");
    assert.match(bundle.jobs[0].message, /REDACTED/);
    assert.match(bundle.runtime.runtime_log_tail.join("\n"), /REDACTED/);
    assert.equal(bundle.training.included_raw, false);
    assert.equal(bundle.training.traces[0].raw, null);
    assert.ok(bundle.training.traces[0].sha256);
    assert.match(bundle.jobs[0].command, /REDACTED_LONG_COMMAND/);
    assert.ok(bundle.jobs[0].command.length < 4200);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw Telegram pairing returns paired when authorization is ready", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-telegram-already-paired-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    const dataDir = join(installDir, "data");
    await mkdir(configDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        nanoclaw: {
          name: "nanoclaw",
          install_path: installDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          app_config_state: { enabled_channels: ["telegram"] }
        }
      })
    );
    await writeFile(
      join(dataDir, "telegram-pairings.json"),
      JSON.stringify({
        pairings: [
          {
            code: "7788",
            intent: "main",
            status: "consumed",
            consumed: { platformId: "telegram:42", isGroup: false, consumedAt: "2026-05-21T00:00:00.000Z" }
          }
        ]
      })
    );
    await writeFile(join(installDir, ".armorer-run.log"), "Telegram polling started\n");
    const db = new Database(join(dataDir, "v2.db"));
    try {
      createNanoclawRepairSchema(db);
      db.prepare("INSERT INTO users (id, kind, display_name, created_at) VALUES (?, ?, ?, ?)").run("telegram:42", "telegram", "Operator", "2026-05-21T00:00:00.000Z");
      db.prepare("INSERT INTO agent_groups (id, name, folder, agent_provider, created_at) VALUES (?, ?, ?, ?, ?)").run("ag-1", "Terminal Agent", "telegram-with-operator", "codex", "2026-05-21T00:00:00.000Z");
      db.prepare("INSERT INTO messaging_groups (id, channel_type, platform_id, name, is_group, unknown_sender_policy, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run("mg-1", "telegram", "telegram:42", "Operator", 0, "request_approval", "2026-05-21T00:00:00.000Z");
      db.prepare("INSERT INTO messaging_group_agents (id, messaging_group_id, agent_group_id, session_mode, priority, created_at, sender_scope) VALUES (?, ?, ?, ?, ?, ?, ?)").run("mga-1", "mg-1", "ag-1", "shared", 0, "2026-05-21T00:00:00.000Z", "known");
      db.prepare("INSERT INTO user_roles (user_id, role, agent_group_id, granted_by, granted_at) VALUES (?, ?, ?, ?, ?)").run("telegram:42", "owner", null, "armorer", "2026-05-21T00:00:00.000Z");
      db.prepare("INSERT INTO agent_group_members (user_id, agent_group_id, added_by, added_at) VALUES (?, ?, ?, ?)").run("telegram:42", "ag-1", "armorer", "2026-05-21T00:00:00.000Z");
    } finally {
      db.close();
    }

    const storage = new ArmorerCoreStorage({ configDir });
    const started = await startNanoclawTelegramPairing("nanoclaw", { configDir, storage });
    assert.equal(started.ok, true);
    assert.equal(started.paired, true);
    assert.equal(started.paired_groups, 1);
    assert.equal(started.pairing_state, "paired");
    assert.equal(started.authorization_ready, true);
    assert.equal((await storage.listJobs()).length, 0);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw paired Telegram reinstalls adapter when runtime adapter is missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-telegram-adapter-repair-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    const dataDir = join(installDir, "data");
    await mkdir(configDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await mkdir(join(installDir, "setup"), { recursive: true });
    await writeFile(join(installDir, ".env"), "WEBHOOK_PORT=0\nNANOCLAW_CREDENTIAL_GATEWAY=armorer_vault\nARMORER_NANOCLAW_CREDENTIAL_GATEWAY=armorer_vault\n");
    await writeFile(join(installDir, "setup", "add-telegram.sh"), "#!/usr/bin/env bash\nprintf 'adapter repair\\n'\n");
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        nanoclaw: {
          name: "nanoclaw",
          install_path: installDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          app_config_state: { enabled_channels: ["telegram"] },
          armorer_vault: {
            secret_keys: { TELEGRAM_BOT_TOKEN: "NANOCLAW__TELEGRAM_BOT_TOKEN" }
          }
        }
      })
    );
    await writeFile(
      join(dataDir, "telegram-pairings.json"),
      JSON.stringify({
        pairings: [
          {
            code: "4488",
            intent: "main",
            status: "consumed",
            consumed: { platformId: "telegram:42", isGroup: false, consumedAt: "2026-05-21T00:00:00.000Z" }
          }
        ]
      })
    );
    const db = new Database(join(dataDir, "v2.db"));
    try {
      createNanoclawRepairSchema(db);
      db.prepare("INSERT INTO users (id, kind, display_name, created_at) VALUES (?, ?, ?, ?)").run("telegram:42", "telegram", "Operator", "2026-05-21T00:00:00.000Z");
      db.prepare("INSERT INTO agent_groups (id, name, folder, agent_provider, created_at) VALUES (?, ?, ?, ?, ?)").run("ag-1", "Terminal Agent", "telegram-with-operator", "codex", "2026-05-21T00:00:00.000Z");
      db.prepare("INSERT INTO messaging_groups (id, channel_type, platform_id, name, is_group, unknown_sender_policy, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run("mg-1", "telegram", "telegram:42", "Operator", 0, "request_approval", "2026-05-21T00:00:00.000Z");
      db.prepare("INSERT INTO messaging_group_agents (id, messaging_group_id, agent_group_id, session_mode, priority, created_at, sender_scope) VALUES (?, ?, ?, ?, ?, ?, ?)").run("mga-1", "mg-1", "ag-1", "shared", 0, "2026-05-21T00:00:00.000Z", "known");
      db.prepare("INSERT INTO user_roles (user_id, role, agent_group_id, granted_by, granted_at) VALUES (?, ?, ?, ?, ?)").run("telegram:42", "owner", null, "armorer", "2026-05-21T00:00:00.000Z");
      db.prepare("INSERT INTO agent_group_members (user_id, agent_group_id, added_by, added_at) VALUES (?, ?, ?, ?)").run("telegram:42", "ag-1", "armorer", "2026-05-21T00:00:00.000Z");
    } finally {
      db.close();
    }
    const storage = new ArmorerCoreStorage({ configDir });
    const store = new ArmorerConfigStore({ configDir });
    await store.saveToVault("NANOCLAW__TELEGRAM_BOT_TOKEN", "123456:telegramTokenForAdapterRepairABCDE", {
      description: "nanoclaw Telegram token",
      aliases: ["TELEGRAM_BOT_TOKEN"]
    });

    const started = await startNanoclawTelegramPairing("nanoclaw", { configDir, storage });
    assert.equal(started.ok, true);
    assert.equal(started.paired, true);
    assert.equal(started.adapter_repair_started, true);
    assert.match(started.message, /reinstalling the Telegram adapter/);
    assert.equal(started.job_id, (await storage.listJobs())[0].job_id);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw Telegram pairing jobs are scoped to each alias", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-telegram-alias-dedupe-"));
  try {
    const configDir = join(root, "config");
    const nanoOneDir = join(root, "nano-one");
    const nanoTwoDir = join(root, "nano-two");
    await mkdir(configDir, { recursive: true });
    await mkdir(nanoOneDir, { recursive: true });
    await mkdir(join(nanoTwoDir, "data"), { recursive: true });
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        "nano-one": {
          name: "nano-one",
          install_path: nanoOneDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          app_config_state: { enabled_channels: ["telegram"] }
        },
        "nano-two": {
          name: "nano-two",
          install_path: nanoTwoDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          app_config_state: { enabled_channels: ["telegram"] }
        }
      })
    );
    await writeFile(
      join(nanoTwoDir, "data", "telegram-pairings.json"),
      JSON.stringify({ pairings: [{ code: "3344", intent: "main", status: "pending", createdAt: "2026-05-21T00:00:00.000Z" }] })
    );
    const storage = new ArmorerCoreStorage({ configDir });
    await storage.writeJob({
      job_id: "nano-one-pairing",
      type: "nanoclaw_telegram_pairing",
      status: "running",
      phase: "running",
      message: "Waiting for nano-one.",
      cwd: nanoOneDir,
      started_at: Date.now() / 1000,
      recent_output: ["CODE: 9999"]
    });

    const started = await startNanoclawTelegramPairing("nano-two", { configDir, storage });
    assert.equal(started.ok, true);
    assert.equal(started.waiting_for_user, true);
    assert.equal(started.pairing_code, "3344");
    assert.notEqual(started.job_id, "nano-one-pairing");
    assert.equal((await storage.listJobs()).length, 1);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw already-paired Telegram repair seeds paired user authorization", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-telegram-repair-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    const dataDir = join(installDir, "data");
    await mkdir(configDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      join(dataDir, "telegram-pairings.json"),
      JSON.stringify({
        pairings: [
          {
            code: "2852",
            intent: "main",
            status: "consumed",
            consumed: {
              platformId: "telegram:8773027794",
              isGroup: false,
              name: "Armorer",
              consumedAt: "2026-05-20T20:12:20.386Z"
            }
          }
        ]
      })
    );
    await writeNanoclawRepairFixture(installDir);
    await writeFile(join(installDir, ".armorer-run.log"), "Telegram polling started\n");
    const dbPath = join(dataDir, "v2.db");
    const db = new Database(dbPath);
    try {
      createNanoclawRepairSchema(db);
      db.prepare("INSERT INTO agent_groups (id, name, folder, agent_provider, created_at) VALUES (?, ?, ?, ?, ?)").run(
        "ag-1",
        "Terminal Agent",
        "cli-with-daniel",
        "codex",
        "2026-05-20T19:38:11.806Z"
      );
      db.prepare("INSERT INTO messaging_groups (id, channel_type, platform_id, name, is_group, unknown_sender_policy, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        "mg-telegram",
        "telegram",
        "telegram:8773027794",
        null,
        0,
        "request_approval",
        "2026-05-20T20:07:45.028Z"
      );
    } finally {
      db.close();
    }
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        nanoclaw: {
          name: "nanoclaw",
          install_path: installDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          app_config_state: { enabled_channels: ["telegram"] }
        }
      })
    );

    const storage = new ArmorerCoreStorage({ configDir });
    const repaired = await startNanoclawTelegramPairing("nanoclaw", { configDir, storage, waitForCompletion: true });
    assert.equal(repaired.ok, true);
    assert.equal(repaired.authorization_repair_started, true);
    assert.equal(repaired.authorization_repair_reason, "missing_member");
    const repairJob = await storage.readJob(repaired.job_id);
    assert.equal(repairJob?.status, "completed", repairJob?.result?.stdout_tail || repairJob?.message);

    const after = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      assert.ok(after.prepare("SELECT 1 FROM users WHERE id = ? AND kind = ? LIMIT 1").get("telegram:8773027794", "telegram"));
      assert.ok(after.prepare("SELECT 1 FROM user_roles WHERE user_id = ? AND role = 'owner' AND agent_group_id IS NULL LIMIT 1").get("telegram:8773027794"));
      assert.ok(after.prepare("SELECT 1 FROM agent_group_members WHERE user_id = ? AND agent_group_id = ? LIMIT 1").get("telegram:8773027794", "ag-1"));
      assert.ok(after.prepare("SELECT 1 FROM messaging_group_agents WHERE messaging_group_id = ? AND agent_group_id = ? AND sender_scope = 'known' LIMIT 1").get("mg-telegram", "ag-1"));
    } finally {
      after.close();
    }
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
      {
        configDir,
        storage,
        waitForCompletion: true,
        telegramTokenValidator: async () => ({ ok: true, bot_valid: true, status: "telegram_token_valid", username: "nanoclaw_reuse_bot" })
      }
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

    assert.equal(applied.ok, false);
    assert.equal(applied.status, "telegram_token_missing");
    assert.equal(applied.channel, "telegram");
    assert.match(applied.message, /does not have a Telegram bot token/i);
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
      {
        configDir,
        storage,
        waitForCompletion: true,
        telegramTokenValidator: async () => ({ ok: true, bot_valid: true, status: "telegram_token_valid", username: "nanoclaw_one_bot" })
      }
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
      {
        configDir,
        storage,
        waitForCompletion: true,
        telegramTokenValidator: async () => ({ ok: true, bot_valid: true, status: "telegram_token_valid", username: "nanoclaw_two_bot" })
      }
    );

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(first.armorer_vault.secret_keys.TELEGRAM_BOT_TOKEN, "NANO_ONE__TELEGRAM_BOT_TOKEN");
    assert.equal(second.armorer_vault.secret_keys.TELEGRAM_BOT_TOKEN, "NANO_TWO__TELEGRAM_BOT_TOKEN");
    const nanoOneEnv = await readFile(join(nanoOneDir, ".env"), "utf8");
    const nanoTwoEnv = await readFile(join(nanoTwoDir, ".env"), "utf8");
    assert.match(nanoOneEnv, /ARMORER_NANOCLAW_SKIP_ONECLI_GATEWAY=1/);
    assert.match(nanoTwoEnv, /ARMORER_NANOCLAW_SKIP_ONECLI_GATEWAY=1/);
    assert.match(nanoOneEnv, /CODEX_MODEL=gpt-5\.4/);
    assert.match(nanoOneEnv, /LOG_LEVEL=debug/);
    assert.match(nanoOneEnv, /ARMORER_NANOCLAW_DEBUG_WORKER=1/);
    assert.doesNotMatch(nanoOneEnv, /ARMORER_NANOCLAW_KEEP_WORKER/);
    assert.match(nanoTwoEnv, /CODEX_MODEL=gpt-5\.4/);
    assert.match(nanoTwoEnv, /LOG_LEVEL=debug/);
    assert.match(nanoTwoEnv, /ARMORER_NANOCLAW_DEBUG_WORKER=1/);
    assert.doesNotMatch(nanoTwoEnv, /ARMORER_NANOCLAW_KEEP_WORKER/);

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

test("OpenClaw and NanoClaw both expose MiniMax M3 setup options", async () => {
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
    const beforeOpenClaw = await openclawSetupSummary("openclaw", { configDir, storage });
    assert.equal(beforeOpenClaw.context.options.provider_default_models.minimax, "MiniMax-M3");
    assert.deepEqual(beforeOpenClaw.context.options.provider_models.minimax, ["MiniMax-M3", "MiniMax-M2.7"]);

    const beforeNanoClaw = await nanoclawSetupSummary("nanoclaw", { configDir, storage });
    assert.equal(beforeNanoClaw.options.providers.includes("minimax"), true);
    assert.equal(beforeNanoClaw.options.installed_providers.includes("minimax"), true);
    assert.deepEqual(beforeNanoClaw.options.provider_models.minimax, ["MiniMax-M3", "MiniMax-M2.7"]);
    assert.equal(beforeNanoClaw.options.provider_default_models.minimax, "MiniMax-M3");
    assert.equal(beforeNanoClaw.options.provider_secret_routes.minimax.key, "MINIMAX_API_KEY");
    assert.equal(beforeNanoClaw.options.provider_secret_routes.minimax.headerName, "X-Api-Key");
    assert.deepEqual(beforeNanoClaw.defaults.enabled_channels, []);

    const openclaw = await applyOpenclawSetup(
      "openclaw",
      { provider: "minimax", model: "MiniMax-M2.7", providerApiKey: "mm-openclaw", telegramEnabled: false },
      { configDir, storage, waitForCompletion: true }
    );
    assert.equal(openclaw.ok, true);

  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("setup summaries expose bundled skills and setup persists selected skill keys", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-setup-skills-"));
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
    const openclawSummary = await openclawSetupSummary("openclaw", { configDir, storage });
    const nanoclawSummary = await nanoclawSetupSummary("nanoclaw", { configDir, storage });
    const openclawBrowserSkill = openclawSummary.context.options.skills.find((skill) => skill.key === "agent-browser" && skill.source === "bundled");
    const nanoclawBrowserSkill = nanoclawSummary.options.skills.find((skill) => skill.key === "agent-browser" && skill.source === "bundled");
    assert.ok(openclawBrowserSkill);
    assert.ok(nanoclawBrowserSkill);
    assert.equal(openclawBrowserSkill.runtime, "agent-browser");
    assert.equal(nanoclawBrowserSkill.requires_binary, "agent-browser");
    assert.equal(nanoclawSummary.agent_browser.enabled, false);

    const applied = await applyOpenclawSetup(
      "openclaw",
      {
        provider: "openai-codex",
        model: "gpt-5.5",
        telegramEnabled: false,
        enabledSkills: ["agent-browser"]
      },
      { configDir, storage, waitForCompletion: true }
    );
    assert.equal(applied.ok, true);

    const registry = await readRegistry(configDir);
    assert.deepEqual(registry.openclaw.skills_enabled, ["agent-browser"]);
    assert.deepEqual(registry.openclaw.injected_skills, ["agent-browser"]);
    assert.deepEqual(registry.openclaw.app_config_state.enabled_skills, ["agent-browser"]);
    const updatedSummary = await openclawSetupSummary("openclaw", { configDir, storage });
    assert.equal(updatedSummary.agent_browser.enabled, true);
    assert.match(updatedSummary.agent_browser.session_name, /openclaw/);
  } finally {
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
    assert.equal(before.setup.pairing_required, false);
    assert.deepEqual(before.setup.pending_pairing_channels, []);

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
    assert.equal(after.setup.pairing_required, false);
    assert.deepEqual(after.setup.pending_pairing_channels, []);
    assert.deepEqual(after.channels.pairing_summary.pending, []);
  } finally {
    await cleanupTempRoot(root);
  }
});

test("NanoClaw setup requires pairing when Telegram is enabled but unpaired", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-telegram-setup-gate-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    await mkdir(configDir, { recursive: true });
    await mkdir(installDir, { recursive: true });
    await installFakeGuard(configDir);
    await writeFile(join(installDir, ".env"), "NANOCLAW_DISPLAY_NAME=Operator\nNANOCLAW_PROVIDER=codex\nNANOCLAW_MODEL=gpt-5.5\nTZ=UTC\n");
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        nanoclaw: {
          name: "nanoclaw",
          install_path: installDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          channels_enabled: ["telegram"],
          app_config_state: { enabled_channels: ["telegram"] },
          vault_provider: "armorer",
          armorer_vault: {
            secret_keys: {
              OPENAI_API_KEY: "NANOCLAW__OPENAI_API_KEY",
              TELEGRAM_BOT_TOKEN: "NANOCLAW__TELEGRAM_BOT_TOKEN"
            }
          }
        }
      })
    );
    const storage = new ArmorerCoreStorage({ configDir });
    const store = new ArmorerConfigStore({ configDir, secretBackend: "local" });
    await store.saveToVault("NANOCLAW__OPENAI_API_KEY", "sk-test-codex-provider", {
      description: "NanoClaw Codex provider credential",
      aliases: ["OPENAI_API_KEY"]
    });
    await store.saveToVault("NANOCLAW__TELEGRAM_BOT_TOKEN", "123456:telegramSetupGateTokenABCDE", {
      description: "NanoClaw Telegram token",
      aliases: ["TELEGRAM_BOT_TOKEN"]
    });

    const summary = await nanoclawSetupSummary("nanoclaw", { configDir, storage, secretBackend: "local" });
    assert.equal(summary.setup.cli_agent_ready, true);
    assert.equal(summary.model_config.provider_credential_present, true);
    assert.equal(summary.setup.requires_setup, true);
    assert.equal(summary.setup.pairing_required, true);
    assert.deepEqual(summary.setup.pending_pairing_channels, ["telegram"]);
    assert.deepEqual(summary.channels.pairing_summary.pending, ["telegram"]);
    assert.equal(summary.channels.pairing_summary.total_paired, 0);
  } finally {
    await sleep(100);
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw setup completes after consumed and authorized Telegram pairing", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-nanoclaw-telegram-setup-authorized-"));
  try {
    const configDir = join(root, "config");
    const installDir = join(root, "nanoclaw");
    const dataDir = join(installDir, "data");
    await mkdir(configDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await installFakeGuard(configDir);
    await writeFile(join(installDir, ".env"), "NANOCLAW_DISPLAY_NAME=Operator\nNANOCLAW_PROVIDER=codex\nNANOCLAW_MODEL=gpt-5.5\nTZ=UTC\n");
    await writeFile(
      join(configDir, "registry.json"),
      JSON.stringify({
        nanoclaw: {
          name: "nanoclaw",
          install_path: installDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          channels_enabled: ["telegram"],
          app_config_state: { enabled_channels: ["telegram"] },
          vault_provider: "armorer",
          armorer_vault: {
            secret_keys: {
              OPENAI_API_KEY: "NANOCLAW__OPENAI_API_KEY",
              TELEGRAM_BOT_TOKEN: "NANOCLAW__TELEGRAM_BOT_TOKEN"
            }
          }
        }
      })
    );
    const storage = new ArmorerCoreStorage({ configDir });
    const store = new ArmorerConfigStore({ configDir, secretBackend: "local" });
    await store.saveToVault("NANOCLAW__OPENAI_API_KEY", "sk-test-codex-provider", {
      description: "NanoClaw Codex provider credential",
      aliases: ["OPENAI_API_KEY"]
    });
    await store.saveToVault("NANOCLAW__TELEGRAM_BOT_TOKEN", "123456:telegramSetupPairedTokenABCDE", {
      description: "NanoClaw Telegram token",
      aliases: ["TELEGRAM_BOT_TOKEN"]
    });
    await seedNanoclawAuthorizedTelegramPairing(dataDir);

    const summary = await nanoclawSetupSummary("nanoclaw", { configDir, storage, secretBackend: "local" });
    assert.equal(summary.setup.requires_setup, false);
    assert.equal(summary.setup.pairing_required, false);
    assert.deepEqual(summary.setup.pending_pairing_channels, []);
    assert.deepEqual(summary.channels.pairing_summary.pending, []);
    assert.equal(summary.channels.pairing_summary.total_paired, 1);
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

function extractNanoclawProviderAddonNodePatch(command) {
  const contentMarker = "ensureDockerMountRealpathPatch();";
  const contentIndex = command.indexOf(contentMarker);
  assert.notEqual(contentIndex, -1);
  const startMarker = "<<'NODE'";
  const start = command.lastIndexOf(startMarker, contentIndex);
  assert.notEqual(start, -1);
  let contentStart = start + startMarker.length;
  if (command.startsWith("\\n", contentStart)) contentStart += 2;
  else if (command.startsWith("\n", contentStart)) contentStart += 1;
  let end = command.indexOf("\\nNODE", contentStart);
  if (end === -1) end = command.indexOf("\nNODE", contentStart);
  assert.notEqual(end, -1);
  return decodeShellEscapedNewlines(command.slice(contentStart, end));
}

function decodeShellEscapedNewlines(value) {
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char !== "\\") {
      out += char;
      continue;
    }
    let slashCount = 1;
    while (value[index + slashCount] === "\\") slashCount += 1;
    const next = value[index + slashCount];
    if (next === "n") {
      out += "\\".repeat(Math.floor(slashCount / 2));
      out += slashCount % 2 === 1 ? "\n" : "n";
      index += slashCount;
      continue;
    }
    if (next === '"') {
      out += "\\".repeat(Math.floor(slashCount / 2));
      out += slashCount % 2 === 1 ? '"' : '\\"';
      index += slashCount;
      continue;
    }
    out += "\\".repeat(Math.ceil(slashCount / 2));
    index += slashCount - 1;
  }
  return out;
}

function testNanoclawSetupSignature(value) {
  return `sha256:${createHash("sha256").update(stableJson(value)).digest("hex")}`;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function writeNanoclawProviderAddonFixture(installDir, containerRunnerSource) {
  await mkdir(join(installDir, "src", "providers"), { recursive: true });
  await mkdir(join(installDir, "container", "agent-runner", "src", "providers"), { recursive: true });
  await mkdir(join(installDir, "container", "agent-runner", "src"), { recursive: true });
  await mkdir(join(installDir, "container"), { recursive: true });
  await writeFile(join(installDir, "src", "container-runner.ts"), containerRunnerSource);
  await writeFile(join(installDir, "src", "providers", "index.ts"), "");
  await writeFile(join(installDir, "container", "agent-runner", "src", "providers", "index.ts"), "");
  await writeFile(
    join(installDir, "src", "providers", "codex.ts"),
    [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "export function setup(ctx, codexDir) {",
      "  const hostHome = ctx.hostEnv.HOME;",
      "  if (hostHome) {",
      "    const hostAuth = path.join(hostHome, '.codex', 'auth.json');",
      "    if (fs.existsSync(hostAuth)) {",
      "      fs.copyFileSync(hostAuth, path.join(codexDir, 'auth.json'));",
      "    }",
      "  }",
      "}",
      ""
    ].join("\n")
  );
  await writeFile(
    join(installDir, "container", "Dockerfile"),
    [
      "ARG CLAUDE_CODE_VERSION=2.1.128",
      "RUN --mount=type=cache,target=/root/.cache/pnpm pnpm install -g \"@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}\"",
      ""
    ].join("\n")
  );
  await writeFile(
    join(installDir, "container", "agent-runner", "src", "poll-loop.ts"),
    [
      "type ProviderEvent = { type: string; retryable?: boolean; classification?: string; message: string };",
      "type RoutingContext = { inReplyTo?: string; platformId?: string; channelType?: string; threadId?: string };",
      "function generateId() { return 'id'; }",
      "function writeMessageOut(_value: unknown) {}",
      "function markCompleted(_ids: unknown[]) {}",
      "function handleEvent(event: ProviderEvent, _routing: RoutingContext): void {",
      "  const routing = _routing;",
      "  const initialBatchIds = [];",
      "  const query = { abort() {}, end() {} };",
      "  try {",
      "    while (true) {",
      "      if (event.type === 'message') {",
      "        if (false) {",
      "        }",
      "      } else if (event.type === 'result') {",
      "        if (true) {",
      "        }",
      "      }",
      "    }",
      "  } finally {",
      "  }",
      "}",
      ""
    ].join("\n")
  );
}

function workerContainerHarnessLines(functionDeclaration = "export async function startContainer(session, agentGroup) {") {
  return [
    "const CONTAINER_INSTALL_LABEL = 'armorer-test';",
    "const activeContainers = new Map();",
    "function markContainerRunning(_id: string) {}",
    "function markContainerStopped(_id: string) {}",
    "function stopTypingRefresh(_id: string) {}",
    functionDeclaration,
    "  const containerName = 'worker-test';",
    "  const container = {",
    "    stderr: { on(_event, _callback) {} },",
    "    stdout: { on(_event, _callback) {} },",
    "    on(_event, _callback) {}",
    "  };",
    "",
    "  activeContainers.set(session.id, { process: container, containerName });",
    "  markContainerRunning(session.id);",
    "",
    "  // Log stderr",
    "  container.stderr?.on('data', (data) => {",
    "    for (const line of data.toString().trim().split('\\n')) {",
    "      if (line) log.debug(line, { container: agentGroup.folder });",
    "    }",
    "  });",
    "",
    "  // stdout is unused in v2 (all IO is via session DB)",
    "  container.stdout?.on('data', () => {});",
    "",
    "  container.on('close', (code) => {",
    "    activeContainers.delete(session.id);",
    "    markContainerStopped(session.id);",
    "    stopTypingRefresh(session.id);",
    "    log.info('Container exited', { sessionId: session.id, code, containerName });",
    "  });",
    "}",
    ""
  ];
}

function oldBuildMountsLayout() {
  return [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const DATA_DIR = '/tmp/nanoclaw-data';",
    "const log = { info() {}, debug() {}, warn() {} };",
    "const onecli = { applyContainerConfig: async () => true };",
    ...workerContainerHarnessLines(),
    "export async function buildMounts() {",
    "  const mounts = [];",
    "  return mounts;",
    "}",
    "",
    "/**",
    " * Sync skill symlinks in .claude-shared/skills/ to match the container.json",
    " */",
    "async function syncSkillSymlinks() {}",
    "async function buildContainerArgs(agentIdentifier: string) {",
    "  const containerName = 'worker-test';",
    "  const args: string[] = ['run', '--rm', '--name', containerName, '--label', CONTAINER_INSTALL_LABEL];",
    "  const onecliApplied = await onecli.applyContainerConfig(args, { addHostMapping: false, agent: agentIdentifier });",
    "  if (!onecliApplied) {",
    "    throw new Error('OneCLI gateway not applied \u2014 refusing to spawn container without credentials');",
    "  }",
    "  return args;",
    "}",
    ""
  ].join("\n");
}

function shiftedBuildMountsLayout() {
  return [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const DATA_DIR = '/tmp/nanoclaw-data';",
    "const log = { info() {}, debug() {}, warn() {} };",
    "const onecli = { applyContainerConfig: async () => true };",
    ...workerContainerHarnessLines("async function spawnContainer(session, agentGroup) {"),
    "function buildMounts(config: unknown) {",
    "  const mounts = [];",
    "  if (config) {",
    "    mounts.push({ hostPath: String(config), containerPath: '/tmp' });",
    "  }",
    "",
    "  return mounts;",
    "}",
    "",
    "const afterBuildMounts = true;",
    "async function buildContainerArgs(_mounts, containerName: string, agentGroup, _containerConfig, provider: string, providerContribution, agentIdentifier?: string) {",
    "  const args: string[] = ['run', '--rm', '--name', containerName, '--label', CONTAINER_INSTALL_LABEL];",
    "  try {",
    "    if (agentIdentifier) {",
    "      await onecli.ensureAgent({ name: agentGroup.name, identifier: agentIdentifier });",
    "    }",
    "    const onecliApplied = await onecli.applyContainerConfig(args, { addHostMapping: false, agent: agentIdentifier });",
    "    if (onecliApplied) {",
    "      log.info('OneCLI gateway applied', { containerName });",
    "    } else {",
    "      log.warn('OneCLI gateway not applied \u2014 container will have no credentials', { containerName });",
    "    }",
    "  } catch (err) {",
    "    log.warn('OneCLI gateway error \u2014 container will have no credentials', { containerName, err });",
    "  }",
    "  return args;",
    "}",
    ""
  ].join("\n");
}

function runNodePatchScript(cwd, script) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module"], { cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr || stdout || `patch script exited with ${code}`));
    });
    child.stdin.end(script);
  });
}

async function writeNanoclawRepairFixture(installDir) {
  await mkdir(join(installDir, "dist", "db", "migrations"), { recursive: true });
  await mkdir(join(installDir, "dist", "modules", "permissions", "db"), { recursive: true });
  await mkdir(join(installDir, "node_modules"), { recursive: true });
  await symlink(dirname(nodeRequire.resolve("better-sqlite3/package.json")), join(installDir, "node_modules", "better-sqlite3"), "dir");
  await writeFile(join(installDir, "package.json"), JSON.stringify({ type: "module" }));
  await writeFile(join(installDir, "dist", "config.js"), "export const DATA_DIR = new URL('../data/', import.meta.url).pathname;\n");
  await writeFile(join(installDir, "dist", "group-init.js"), "export function initGroupFilesystem() {}\n");
  await writeFile(
    join(installDir, "dist", "db", "connection.js"),
    [
      "import Database from 'better-sqlite3';",
      "let current = null;",
      "export function initDb(path) { current = new Database(path); return current; }",
      "export function getDb() {",
      "  if (!current) current = new Database(new URL('../../data/v2.db', import.meta.url).pathname);",
      "  return current;",
      "}",
      ""
    ].join("\n")
  );
  await writeFile(
    join(installDir, "dist", "db", "migrations", "index.js"),
    [
      "export function runMigrations(db) {",
      "  db.exec(`",
      nanoclawRepairSchemaSql().replace(/`/g, "\\`"),
      "  `);",
      "}",
      ""
    ].join("\n")
  );
  await writeFile(
    join(installDir, "dist", "db", "agent-groups.js"),
    [
      "import { getDb } from './connection.js';",
      "export function getAllAgentGroups() {",
      "  return getDb().prepare('SELECT * FROM agent_groups ORDER BY created_at').all();",
      "}",
      ""
    ].join("\n")
  );
  await writeFile(
    join(installDir, "dist", "db", "messaging-groups.js"),
    [
      "import { getDb } from './connection.js';",
      "export function getMessagingGroupByPlatform(channelType, platformId) {",
      "  return getDb().prepare('SELECT * FROM messaging_groups WHERE channel_type = ? AND platform_id = ? LIMIT 1').get(channelType, platformId);",
      "}",
      "export function createMessagingGroup(row) {",
      "  getDb().prepare('INSERT INTO messaging_groups (id, channel_type, platform_id, name, is_group, unknown_sender_policy, created_at) VALUES (@id, @channel_type, @platform_id, @name, @is_group, @unknown_sender_policy, @created_at)').run(row);",
      "}",
      "export function updateMessagingGroup(id, patch) {",
      "  getDb().prepare('UPDATE messaging_groups SET name = coalesce(@name, name), is_group = @is_group WHERE id = @id').run({ id, name: patch.name ?? null, is_group: patch.is_group ?? 0 });",
      "}",
      "export function getMessagingGroupAgentByPair(messagingGroupId, agentGroupId) {",
      "  return getDb().prepare('SELECT * FROM messaging_group_agents WHERE messaging_group_id = ? AND agent_group_id = ? LIMIT 1').get(messagingGroupId, agentGroupId);",
      "}",
      "export function createMessagingGroupAgent(row) {",
      "  getDb().prepare(`INSERT INTO messaging_group_agents (id, messaging_group_id, agent_group_id, session_mode, priority, created_at, engage_mode, engage_pattern, sender_scope, ignored_message_policy) VALUES (@id, @messaging_group_id, @agent_group_id, @session_mode, @priority, @created_at, @engage_mode, @engage_pattern, @sender_scope, @ignored_message_policy)`).run(row);",
      "}",
      ""
    ].join("\n")
  );
  await writeFile(
    join(installDir, "dist", "modules", "permissions", "db", "agent-group-members.js"),
    [
      "import { getDb } from '../../../db/connection.js';",
      "export function addMember(row) {",
      "  getDb().prepare('INSERT OR IGNORE INTO agent_group_members (user_id, agent_group_id, added_by, added_at) VALUES (@user_id, @agent_group_id, @added_by, @added_at)').run(row);",
      "}",
      ""
    ].join("\n")
  );
  await writeFile(
    join(installDir, "dist", "modules", "permissions", "db", "user-roles.js"),
    [
      "import { getDb } from '../../../db/connection.js';",
      "export function getUserRoles(userId) { return getDb().prepare('SELECT * FROM user_roles WHERE user_id = ?').all(userId); }",
      "export function grantRole(row) {",
      "  getDb().prepare('INSERT INTO user_roles (user_id, role, agent_group_id, granted_by, granted_at) VALUES (@user_id, @role, @agent_group_id, @granted_by, @granted_at)').run(row);",
      "}",
      "export function hasAnyOwner() { return Boolean(getDb().prepare(\"SELECT 1 FROM user_roles WHERE role = 'owner' AND agent_group_id IS NULL LIMIT 1\").get()); }",
      ""
    ].join("\n")
  );
  await writeFile(
    join(installDir, "dist", "modules", "permissions", "db", "users.js"),
    [
      "import { getDb } from '../../../db/connection.js';",
      "export function upsertUser(row) {",
      "  getDb().prepare('INSERT INTO users (id, kind, display_name, created_at) VALUES (@id, @kind, @display_name, @created_at) ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name').run(row);",
      "}",
      ""
    ].join("\n")
  );
}

function createNanoclawRepairSchema(db) {
  db.exec(nanoclawRepairSchemaSql());
}

function nanoclawRepairSchemaSql() {
  return `
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      display_name TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      folder TEXT NOT NULL UNIQUE,
      agent_provider TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messaging_groups (
      id TEXT PRIMARY KEY,
      channel_type TEXT NOT NULL,
      platform_id TEXT NOT NULL,
      name TEXT,
      is_group INTEGER DEFAULT 0,
      unknown_sender_policy TEXT NOT NULL DEFAULT 'strict',
      created_at TEXT NOT NULL,
      UNIQUE(channel_type, platform_id)
    );
    CREATE TABLE IF NOT EXISTS messaging_group_agents (
      id TEXT PRIMARY KEY,
      messaging_group_id TEXT NOT NULL,
      agent_group_id TEXT NOT NULL,
      session_mode TEXT DEFAULT 'shared',
      priority INTEGER DEFAULT 0,
      created_at TEXT NOT NULL,
      engage_mode TEXT,
      engage_pattern TEXT,
      sender_scope TEXT,
      ignored_message_policy TEXT,
      UNIQUE(messaging_group_id, agent_group_id)
    );
    CREATE TABLE IF NOT EXISTS user_roles (
      user_id TEXT NOT NULL,
      role TEXT NOT NULL,
      agent_group_id TEXT,
      granted_by TEXT,
      granted_at TEXT NOT NULL,
      PRIMARY KEY (user_id, role, agent_group_id)
    );
    CREATE TABLE IF NOT EXISTS agent_group_members (
      user_id TEXT NOT NULL,
      agent_group_id TEXT NOT NULL,
      added_by TEXT,
      added_at TEXT NOT NULL,
      PRIMARY KEY (user_id, agent_group_id)
    );
  `;
}

async function seedNanoclawAuthorizedTelegramPairing(dataDir) {
  await mkdir(dataDir, { recursive: true });
  await writeFile(
    join(dataDir, "telegram-pairings.json"),
    JSON.stringify({
      pairings: [
        {
          code: "7788",
          intent: "main",
          status: "consumed",
          consumed: { platformId: "telegram:42", isGroup: false, consumedAt: "2026-05-21T00:00:00.000Z" }
        }
      ]
    })
  );
  const db = new Database(join(dataDir, "v2.db"));
  try {
    createNanoclawRepairSchema(db);
    db.prepare("INSERT INTO users (id, kind, display_name, created_at) VALUES (?, ?, ?, ?)").run("telegram:42", "telegram", "Operator", "2026-05-21T00:00:00.000Z");
    db.prepare("INSERT INTO agent_groups (id, name, folder, agent_provider, created_at) VALUES (?, ?, ?, ?, ?)").run("ag-1", "Terminal Agent", "telegram-with-operator", "codex", "2026-05-21T00:00:00.000Z");
    db.prepare("INSERT INTO messaging_groups (id, channel_type, platform_id, name, is_group, unknown_sender_policy, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run("mg-1", "telegram", "telegram:42", "Operator", 0, "request_approval", "2026-05-21T00:00:00.000Z");
    db.prepare("INSERT INTO messaging_group_agents (id, messaging_group_id, agent_group_id, session_mode, priority, created_at, sender_scope) VALUES (?, ?, ?, ?, ?, ?, ?)").run("mga-1", "mg-1", "ag-1", "shared", 0, "2026-05-21T00:00:00.000Z", "known");
    db.prepare("INSERT INTO user_roles (user_id, role, agent_group_id, granted_by, granted_at) VALUES (?, ?, ?, ?, ?)").run("telegram:42", "owner", null, "armorer", "2026-05-21T00:00:00.000Z");
    db.prepare("INSERT INTO agent_group_members (user_id, agent_group_id, added_by, added_at) VALUES (?, ?, ?, ?)").run("telegram:42", "ag-1", "armorer", "2026-05-21T00:00:00.000Z");
  } finally {
    db.close();
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function cleanupTempRoot(root) {
  let lastError;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await sleep(100);
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}
