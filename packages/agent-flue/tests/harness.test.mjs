import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ArmorerConfigStore, ArmorerCoreStorage, createAgentRun, listAgentRunEvents, readAgentRun, updateAgentRun } from "@armorer/core";
import {
  applyLearningProposal,
  armorerAgentToolNames,
  armorerDefaultBaseUrlFor,
  armorerFlueProviderFor,
  createLearningProposal,
  createModelBackedArmorerAgent,
  createArmorerFlueHarness,
  approveActiveArmorerRunAction,
  consumeAgentRunApproval,
  evaluateAgentPolicy,
  flueBuiltinToolAllowedForAgentMode,
  flueBuiltinToolNames,
  flueSandboxForAgentMode,
  includeFlueEventsInResponse,
  linkedJobFromToolResult,
  listLearningProposals,
  nanoclawTelegramPairingWaitMessage,
  nanoclawTelegramPairingWaitingForUser,
  resolveArmorerModelProviderConfig,
  routeAgentIntent,
  selectAgentMode,
  toolNamesForAgentMode,
  unresolvedFailedLinkedJobId
} from "../dist/index.js";

const cliEntry = new URL("../dist/index.js", import.meta.url).pathname;
const coreRequire = createRequire(new URL("../../core/package.json", import.meta.url));
const Database = coreRequire("better-sqlite3");

test("routes former deterministic prompts through the agent boundary", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-"));
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "registry.json"),
    JSON.stringify({
      demo: {
        name: "demo",
        install_path: "/tmp/demo",
        agent_id: "demo",
        install_type: "docker-compose"
      }
    })
  );
  const harness = createArmorerFlueHarness({
    storage: new ArmorerCoreStorage({ configDir: root }),
    fallbackAgent: {
      run: async (turn) => ({ message: `agent handled: ${turn.prompt}` })
    }
  });
  const response = await harness.runTurn({
    session: { id: "s1", source: "cli", metadata: {} },
    prompt: "agents list"
  });
  assert.equal(response.message, "agent handled: agents list");
});

test("uses a fallback agent for non-deterministic turns", async () => {
  const harness = createArmorerFlueHarness({
    fallbackAgent: {
      run: async () => ({ message: "fallback handled it" })
    }
  });
  const response = await harness.runTurn({
    session: { id: "s1", source: "cli", metadata: {} },
    prompt: "do something creative"
  });
  assert.equal(response.message, "fallback handled it");
});

test("exposes Armorer Ops tools for lifecycle, setup, vault, channels, and telemetry", async () => {
  const tools = armorerAgentToolNames();
  for (const name of [
    "armorer_install_agent",
    "armorer_self_diagnose",
    "armorer_self_repair",
    "armorer_job_wait",
    "armorer_job_diagnose_context",
    "armorer_agent_setup_summary",
    "armorer_apply_nanoclaw_setup",
    "armorer_apply_openclaw_setup",
    "armorer_guard_status",
    "armorer_guard_ensure",
    "armorer_vault_ensure",
    "armorer_container_runtime_status",
    "armorer_vault_write_secret",
    "armorer_vault_save_model_credential",
    "armorer_vault_connections",
    "armorer_vault_connection_grant",
    "armorer_gmail_search",
    "armorer_notion_search",
    "armorer_channels_update",
    "armorer_telegram_start_pairing",
    "armorer_runtime_events"
  ]) {
    assert.equal(tools.includes(name), true, `${name} should be exposed`);
  }
  assert.equal(tools.includes("armorer_agent_browser_status"), true);
  assert.equal(tools.includes("armorer_agent_browser_run"), true);
  assert.equal(tools.includes("armorer_agent_browser_auth_sync"), true);
});

test("owner-aware channel tools require owner and NanoClaw pairing alias still works", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-owner-tools-"));
  try {
    const installDir = join(root, "nanoclaw");
    await mkdir(installDir, { recursive: true });
    await writeFile(
      join(root, "registry.json"),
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
    const storage = new ArmorerCoreStorage({ configDir: root });
    await storage.writeJob({
      job_id: "running-nanoclaw-telegram-pair",
      type: "nanoclaw_telegram_pairing",
      status: "running",
      phase: "running",
      message: "Waiting for Telegram pairing.",
      cwd: installDir,
      started_at: Date.now() / 1000,
      recent_output: [
        "BOT_USERNAME: nanoclawbot",
        "=== NANOCLAW SETUP: PAIR_TELEGRAM_CODE ===",
        "CODE: 9317",
        "=== END ==="
      ]
    });
    const agent = createModelBackedArmorerAgent({ storage, provider: "not-a-real-provider", model: "not-a-real-model", apiKey: "test-key" });
    const mode = selectAgentMode({ session: { id: "s1", source: "web", metadata: {} }, prompt: "setup telegram for nanoclaw" });
    const tools = agent.tools(mode);

    for (const name of ["armorer_channels_update", "armorer_telegram_start_pairing", "armorer_telegram_sync", "armorer_telegram_unpair"]) {
      const tool = tools.find((candidate) => candidate.name === name);
      assert.ok(tool, `${name} should be exposed`);
      assert.equal(tool.parameters.required.includes("owner"), true, `${name} should require owner`);
    }

    const alias = tools.find((candidate) => candidate.name === "armorer_nanoclaw_telegram_pair");
    assert.ok(alias);
    const result = JSON.parse(await alias.execute({ agent: "nanoclaw" }));
    assert.equal(result.ok, true);
    assert.equal(result.owner.type, "installed_agent");
    assert.equal(result.owner.alias, "nanoclaw");
    assert.equal(result.target_app, "nanoclaw");
    assert.equal(result.pairing_code, "9317");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw setup workflow gates completion on Telegram pairing", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-nanoclaw-pairing-workflow-"));
  const originalPath = process.env.PATH;
  try {
    await installFakeGuard(root);
    await installFakeAgentBrowser(root);
    const installDir = join(root, "nanoclaw");
    const dataDir = join(installDir, "data");
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      join(root, "registry.json"),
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
    const storage = new ArmorerCoreStorage({ configDir: root });
    const agent = createModelBackedArmorerAgent({ storage, provider: "not-a-real-provider", model: "not-a-real-model", apiKey: "test-key" });
    const draft = {
      provider: "codex",
      model: "gpt-5.5",
      credentialMode: "reuse",
      enabledChannels: ["telegram"],
      enabledSkills: ["agent-browser"],
      telegramBotToken: "123456:nanoclawWorkflowTelegramABCDE",
      displayName: "Operator",
      timezone: "UTC"
    };

    const apply = await agent.setupWorkflow("nanoclaw", draft, true);
    assert.equal(apply.next_action, "apply_setup");
    assert.equal(apply.apply_allowed, true);
    assert.deepEqual(apply.payload.enabledSkills, ["agent-browser"]);

    const store = new ArmorerConfigStore({ configDir: root, secretBackend: "local" });
    await store.saveToVault("NANOCLAW__TELEGRAM_BOT_TOKEN", draft.telegramBotToken, {
      description: "NanoClaw Telegram token",
      aliases: ["TELEGRAM_BOT_TOKEN"]
    });
    await writeFile(join(installDir, ".env"), "NANOCLAW_DISPLAY_NAME=Operator\nNANOCLAW_PROVIDER=codex\nNANOCLAW_MODEL=gpt-5.5\nTZ=UTC\n");
    await writeFile(
      join(root, "registry.json"),
      JSON.stringify({
        nanoclaw: {
          name: "nanoclaw",
          install_path: installDir,
          agent_id: "nanoclaw",
          install_type: "host-process",
          channels_enabled: ["telegram"],
          skills_enabled: ["agent-browser"],
          app_config_state: { enabled_channels: ["telegram"], enabled_skills: ["agent-browser"] },
          vault_provider: "armorer",
          armorer_vault: {
            secret_keys: { TELEGRAM_BOT_TOKEN: "NANOCLAW__TELEGRAM_BOT_TOKEN" }
          }
        }
      })
    );
    await storage.writeJob({
      job_id: "running-nanoclaw-telegram-pair",
      type: "nanoclaw_telegram_pairing",
      status: "running",
      phase: "running",
      message: "Waiting for Telegram pairing.",
      cwd: installDir,
      started_at: Date.now() / 1000,
      recent_output: [
        "BOT_USERNAME: nanoclawbot",
        "=== NANOCLAW SETUP: PAIR_TELEGRAM_CODE ===",
        "CODE: 4421",
        "=== END ==="
      ]
    });

    const pair = await agent.setupWorkflow("nanoclaw", draft, true);
    assert.equal(pair.next_action, "pair_channel");
    assert.equal(pair.apply_allowed, false);
    assert.equal(pair.owner.type, "installed_agent");
    assert.equal(pair.owner.alias, "nanoclaw");
    assert.equal(pair.channel, "telegram");
    assert.equal(pair.waiting_for_user, true);
    assert.equal(pair.job_id, "running-nanoclaw-telegram-pair");
    assert.equal(pair.job_type, "nanoclaw_telegram_pairing");
    assert.equal(pair.next, "track_job");
    assert.equal(pair.pairing.code, "4421");
    assert.match(pair.waiting_message, /Send code 4421/);

    const run = createAgentRun({ configDir: root, runId: "setup-workflow-run", surface: "manager", sessionId: "session-1", prompt: "setup nanoclaw" });
    const mode = selectAgentMode({ session: { id: "session-1", source: "web", metadata: { surface: "manager" } }, prompt: "setup nanoclaw" });
    const workflowTool = agent.tools(mode, run.run_id).find((tool) => tool.name === "armorer_agent_setup_workflow");
    assert.ok(workflowTool);
    const toolPayload = JSON.parse(await workflowTool.execute({ agent: "nanoclaw", draft, user_confirmed_review: true }));
    assert.equal(toolPayload.next_action, "pair_channel");
    assert.equal(toolPayload.next, "track_job");
    assert.equal(toolPayload.job_id, "running-nanoclaw-telegram-pair");
    const linkedRun = readAgentRun(run.run_id, { configDir: root });
    assert.equal(linkedRun.jobs[0].job_id, "running-nanoclaw-telegram-pair");
    assert.equal(linkedRun.jobs[0].job_type, "nanoclaw_telegram_pairing");

    await seedAuthorizedTelegramPairing(dataDir);
    const complete = await agent.setupWorkflow("nanoclaw", draft, true);
    assert.equal(complete.next_action, "setup_complete", JSON.stringify(complete.summary?.setup || {}, null, 2));
    assert.equal(complete.setup_complete, true);
  } finally {
    process.env.PATH = originalPath;
    await rm(root, { recursive: true, force: true });
  }
});

async function installFakeGuard(root) {
  const binDir = join(root, "bin");
  await mkdir(binDir, { recursive: true });
  const guardBin = join(binDir, "armorer-guard");
  await writeFile(
    guardBin,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('armorer-guard 0.2.4');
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
  await writeFile(join(root, "guard_settings.json"), JSON.stringify({
    guard_enabled: true,
    binary_path: guardBin,
    install_source: "test"
  }));
}

async function installFakeAgentBrowser(root) {
  const binDir = join(root, "bin");
  await mkdir(binDir, { recursive: true });
  const browserBin = join(binDir, "agent-browser");
  await writeFile(
    browserBin,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('agent-browser 0.27.1');
  process.exit(0);
}
if (args[0] === 'doctor') {
  console.log(JSON.stringify({ ok: true, browser_ready: true }));
  process.exit(0);
}
console.log(JSON.stringify({ ok: true }));
`
  );
  await chmod(browserBin, 0o755);
  process.env.PATH = `${binDir}:${process.env.PATH || ""}`;
}

test("NanoClaw setup workflow preserves MiniMax credentials for apply while redacting review", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-nanoclaw-minimax-workflow-"));
  try {
    const installDir = join(root, "nanoclaw");
    await mkdir(installDir, { recursive: true });
    await writeFile(
      join(root, "registry.json"),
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
    const storage = new ArmorerCoreStorage({ configDir: root });
    const agent = createModelBackedArmorerAgent({ storage, provider: "not-a-real-provider", model: "not-a-real-model", apiKey: "test-key" });
    const draft = {
      provider: "minimax",
      model: "MiniMax-M3",
      minimaxApiKey: "mm-workflow-secret",
      enabledChannels: [],
      enabledSkills: ["agent-browser"],
      displayName: "Cristian",
      timezone: "America/New_York"
    };

    const apply = await agent.setupWorkflow("nanoclaw", draft, false);
    assert.equal(apply.next_action, "apply_setup");
    assert.equal(apply.apply_allowed, true);
    assert.equal(apply.auto_apply, true);
    assert.equal(apply.review.providerCredential, "provided");
    assert.equal(apply.review.minimaxApiKey, undefined);
    assert.equal(apply.review.providerApiKey, undefined);
    assert.doesNotMatch(JSON.stringify(apply.review), /mm-workflow-secret/);
    assert.equal(apply.payload.provider, "minimax");
    assert.equal(apply.payload.model, "MiniMax-M3");
    assert.equal(apply.payload.credentialGateway, "armorer_vault");
    assert.equal(apply.payload.providerApiKey, "mm-workflow-secret");
    assert.equal(apply.payload.minimaxApiKey, "mm-workflow-secret");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw apply setup accepts workflow-confirmed review payloads", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-nanoclaw-confirmed-apply-"));
  try {
    const storage = new ArmorerCoreStorage({ configDir: root });
    const agent = createModelBackedArmorerAgent({ storage, provider: "not-a-real-provider", model: "not-a-real-model", apiKey: "test-key" });
    const mode = selectAgentMode({ session: { id: "s1", source: "web", metadata: {} }, prompt: "setup nanoclaw" });
    const tool = agent.tools(mode).find((candidate) => candidate.name === "armorer_apply_nanoclaw_setup");
    assert.ok(tool);

    const result = JSON.parse(await tool.execute({
      agent: "nanoclaw",
      payload: {
        armorerSetupReviewConfirmed: true,
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "codex",
        model: "gpt-5.5",
        credentialGateway: "armorer_vault",
        enabledChannels: ["telegram"],
        timezone: "UTC"
      }
    }));

    assert.notEqual(result.next_action, "review_required");
    assert.equal(result.ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw apply setup no longer requires a chat review confirmation", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-nanoclaw-natural-confirm-"));
  try {
    const storage = new ArmorerCoreStorage({ configDir: root });
    const agent = createModelBackedArmorerAgent({ storage, provider: "not-a-real-provider", model: "not-a-real-model", apiKey: "test-key" });
    const turn = { session: { id: "s1", source: "web", metadata: {} }, prompt: "setup nanoclaw: ok i revieweid it, apply it" };
    const mode = selectAgentMode(turn);
    const tool = agent.tools(mode, undefined, turn).find((candidate) => candidate.name === "armorer_apply_nanoclaw_setup");
    assert.ok(tool);

    const result = JSON.parse(await tool.execute({
      agent: "nanoclaw",
      payload: {
        displayName: "Operator",
        agentName: "Terminal Agent",
        provider: "codex",
        model: "gpt-5.5",
        credentialGateway: "armorer_vault",
        enabledChannels: ["telegram"],
        timezone: "UTC"
      }
    }));

    assert.notEqual(result.next_action, "review_required");
    assert.equal(result.ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("startRun delegates to autonomous fallback agents", async () => {
  const harness = createArmorerFlueHarness({
    fallbackAgent: {
      run: async () => ({ message: "run fallback should not be used" }),
      startRun: async () => ({ message: "started autonomous run", status: "running", data: { run_id: "run-1" } })
    }
  });
  const response = await harness.startRun({
    session: { id: "s1", source: "web", metadata: {} },
    prompt: "install nanoclaw"
  });
  assert.equal(response.status, "running");
  assert.equal(response.data.run_id, "run-1");
});

test("omits Flue event payloads from Telegram source responses", async () => {
  assert.equal(includeFlueEventsInResponse("telegram"), false);
  assert.equal(includeFlueEventsInResponse("Telegram"), false);
  assert.equal(includeFlueEventsInResponse("web"), true);
  assert.equal(includeFlueEventsInResponse("cli"), true);
});

test("Telegram source model errors stay final-only without streamed event payloads", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-telegram-events-"));
  try {
    const agent = createModelBackedArmorerAgent({
      storage: new ArmorerCoreStorage({ configDir: root }),
      provider: "not-a-real-provider",
      model: "not-a-real-model",
      apiKey: "test-key",
      maxEvents: 5
    });

    const telegram = await agent.run({
      session: { id: "telegram:123", source: "telegram", metadata: {} },
      prompt: "hello"
    });
    assert.equal(telegram.status, "flue_error");
    assert.equal(Object.hasOwn(telegram.data, "flue_events"), false);

    const web = await agent.run({
      session: { id: "web", source: "web", metadata: {} },
      prompt: "hello"
    });
    assert.equal(web.status, "flue_error");
    assert.equal(Array.isArray(web.data.flue_events), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("startRun records sanitized Flue transport diagnostics when prompt fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-transport-debug-"));
  try {
    const agent = createModelBackedArmorerAgent({
      storage: new ArmorerCoreStorage({ configDir: root }),
      provider: "not-a-real-provider",
      model: "not-a-real-model",
      apiKey: "test-key",
      maxEvents: 5
    });

    const started = await agent.startRun({
      session: { id: "web-debug", source: "web", metadata: { surface: "manager" } },
      prompt: "hello"
    });
    assert.equal(started.status, "running");
    const runId = started.data.run_id;
    assert.ok(runId);

    const run = await waitForRunTerminal(root, runId);
    assert.equal(run.status, "failed");

    const events = listAgentRunEvents({ configDir: root, runId, limit: 200 });
    const transport = events.find((event) => event.category === "transport_error");
    assert.ok(transport, events.map((event) => event.category).join(", "));
    assert.match(transport.message, /^Flue transport failed:/);
    assert.equal(transport.payload.provider, "not-a-real-provider");
    assert.equal(transport.payload.flue_provider, "not-a-real-provider");
    assert.equal(transport.payload.model, "not-a-real-model");
    assert.equal(transport.payload.session_id, "web-debug");
    assert.equal(transport.payload.run_id, runId);
    assert.equal(transport.payload.linked_jobs_present, false);
    assert.equal(typeof transport.payload.elapsed_ms, "number");
    assert.equal(typeof transport.payload.pid, "number");
    assert.equal(typeof transport.payload.node_version, "string");
    assert.equal(typeof transport.payload.error.message, "string");
    assert.equal(typeof transport.payload.error.stack_head, "string");
    assert.equal(events.some((event) => event.category === "debug" && event.payload?.stage === "provider_config_resolved"), true);
    assert.equal(events.some((event) => event.category === "debug" && event.payload?.stage === "flue_prompt_failed"), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("documents local Flue shell and filesystem tools for diagnostics", async () => {
  assert.deepEqual(flueBuiltinToolNames(), ["read", "write", "edit", "bash", "grep", "glob", "task"]);
});

test("maps Armorer Gemini to Flue Google and registers MiniMax with its compatible endpoint", async () => {
  assert.equal(armorerFlueProviderFor("gemini"), "google");
  assert.equal(armorerFlueProviderFor("google"), "google");
  assert.equal(armorerFlueProviderFor("minimax"), "minimax");
  assert.equal(armorerDefaultBaseUrlFor("minimax"), "https://api.minimax.io/anthropic");
});

test("uses custom base URLs only for OpenAI-compatible providers", async () => {
  assert.equal(armorerDefaultBaseUrlFor("openrouter", "https://gateway.example/v1"), "https://gateway.example/v1");
  assert.equal(armorerDefaultBaseUrlFor("gemini", "https://gateway.example/v1"), "");
});

test("resolves Manager chat MiniMax settings from Armorer config without OpenAI fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-minimax-config-"));
  try {
    const storage = new ArmorerCoreStorage({ configDir: root });
    const store = new ArmorerConfigStore({ configDir: root, secretBackend: "local" });
    await store.setKey("MODEL_PROVIDER", "minimax");
    await store.setKey("Armorer_MODEL", "MiniMax-M2.7");
    await store.setKey("MINIMAX_API_KEY", "sk-minimax-test");

    const config = await resolveArmorerModelProviderConfig({ storage, configStore: store });

    assert.equal(config.provider, "minimax");
    assert.equal(config.flueProvider, "minimax");
    assert.equal(config.model, "MiniMax-M2.7");
    assert.equal(config.requiredKey, "MINIMAX_API_KEY");
    assert.equal(config.apiKeyPresent, true);
    assert.equal(config.baseUrl, "https://api.minimax.io/anthropic");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("selects Hermes-like agent modes without answering deterministically", () => {
  const greeting = selectAgentMode({ session: { id: "s1", source: "web", metadata: {} }, prompt: "hi" });
  assert.equal(greeting.mode, "quick");
  assert.equal(greeting.intent.intent, "chat");
  assert.equal(greeting.intent.expected_duration, "instant");

  const quick = selectAgentMode({ session: { id: "s1", source: "web", metadata: {} }, prompt: "jobs list" });
  assert.equal(quick.mode, "quick");
  assert.equal(quick.thinkingLevel, "low");

  const operator = selectAgentMode({ session: { id: "s1", source: "web", metadata: {} }, prompt: "install nanoclaw" });
  assert.equal(operator.mode, "operator");

  const diagnostic = selectAgentMode({ session: { id: "s1", source: "web", metadata: {} }, prompt: "check the telegram logs and diagnose why it failed" });
  assert.equal(diagnostic.mode, "diagnostic");
  assert.equal(diagnostic.intent.intent, "diagnose");

  const deep = selectAgentMode({ session: { id: "s1", source: "web", metadata: {} }, prompt: "please implement a full migration and test it end to end" });
  assert.equal(deep.mode, "deep");
  assert.equal(deep.thinkingLevel, "high");
});

test("narrows Armorer tools by Hermes-like mode", () => {
  const quickTools = toolNamesForAgentMode("quick");
  assert.equal(quickTools.has("armorer_jobs_list"), true);
  assert.equal(quickTools.has("armorer_self_diagnose"), true);
  assert.equal(quickTools.has("armorer_guard_status"), true);
  assert.equal(quickTools.has("armorer_container_runtime_status"), true);
  assert.equal(quickTools.has("armorer_install_agent"), false);
  assert.equal(quickTools.has("armorer_guard_ensure"), false);
  assert.equal(quickTools.has("armorer_todo_update"), false);

  const operatorTools = toolNamesForAgentMode("operator");
  assert.equal(operatorTools.has("armorer_install_agent"), true);
  assert.equal(operatorTools.has("armorer_self_repair"), true);
  assert.equal(operatorTools.has("armorer_guard_ensure"), true);
  assert.equal(operatorTools.has("armorer_vault_ensure"), true);
  assert.equal(operatorTools.has("armorer_vault_connection_grant"), true);

  const diagnosticTools = toolNamesForAgentMode("diagnostic");
  assert.equal(diagnosticTools.has("armorer_job_diagnose_context"), true);
  assert.equal(diagnosticTools.has("armorer_app_runtime_log"), true);
  assert.equal(diagnosticTools.has("armorer_self_repair"), true);
  assert.equal(diagnosticTools.has("armorer_gmail_send"), false);

  const backgroundTools = toolNamesForAgentMode("background-review");
  assert.equal(backgroundTools.has("armorer_learning_propose_memory"), true);
  assert.equal(backgroundTools.has("armorer_install_agent"), false);
});

test("allows policy-gated terminal inspection for operator and diagnostic turns", () => {
  const operator = selectAgentMode({ session: { id: "s1", source: "web", metadata: {} }, prompt: "install nanoclaw" });
  assert.equal(operator.mode, "operator");
  assert.equal(flueSandboxForAgentMode(operator), "local");
  assert.equal(flueBuiltinToolAllowedForAgentMode(operator, "grep"), true);
  assert.equal(flueBuiltinToolAllowedForAgentMode(operator, "read"), true);
  assert.equal(flueBuiltinToolAllowedForAgentMode(operator, "bash"), true);
  assert.equal(flueBuiltinToolAllowedForAgentMode(operator, "edit"), false);

  const quick = selectAgentMode({ session: { id: "s1", source: "web", metadata: {} }, prompt: "jobs list" });
  assert.equal(flueSandboxForAgentMode(quick), "empty");
  assert.equal(flueBuiltinToolAllowedForAgentMode(quick, "task"), false);

  const diagnostic = selectAgentMode({ session: { id: "s1", source: "web", metadata: {} }, prompt: "diagnose the failed run logs" });
  assert.equal(flueSandboxForAgentMode(diagnostic), "local");
  assert.equal(flueBuiltinToolAllowedForAgentMode(diagnostic, "grep"), true);
  assert.equal(flueBuiltinToolAllowedForAgentMode(diagnostic, "bash"), true);
  assert.equal(flueBuiltinToolAllowedForAgentMode(diagnostic, "edit"), false);
  assert.equal(flueBuiltinToolAllowedForAgentMode(diagnostic, "glob"), false);
  assert.equal(flueBuiltinToolAllowedForAgentMode(diagnostic, "task"), true);

  const deep = selectAgentMode({ session: { id: "s1", source: "web", metadata: {} }, prompt: "debug traces and inspect source files end to end" });
  assert.equal(deep.mode, "deep");
  assert.equal(flueSandboxForAgentMode(deep), "local");
  assert.equal(flueBuiltinToolAllowedForAgentMode(deep, "grep"), true);
  assert.equal(flueBuiltinToolAllowedForAgentMode(deep, "bash"), true);
  assert.equal(flueBuiltinToolAllowedForAgentMode(deep, "edit"), false);
  assert.equal(flueBuiltinToolAllowedForAgentMode(deep, "glob"), true);
  assert.equal(flueBuiltinToolAllowedForAgentMode(deep, "task"), true);
});

test("routes structured intents without regex matching", () => {
  const install = routeAgentIntent("install nanoclaw", {});
  assert.equal(install.intent, "install");
  assert.equal(install.mode, "operator");
  assert.equal(install.target.agent, "nanoclaw");

  const logs = routeAgentIntent("look at the telegram logs and diagnose failure", {});
  assert.equal(logs.intent, "diagnose");
  assert.equal(logs.mode, "diagnostic");
  assert.equal(logs.target.channel, "telegram");
});

test("evaluates runtime policy decisions for risky tools", () => {
  const operator = selectAgentMode({ session: { id: "s1", source: "web", metadata: {} }, prompt: "install nanoclaw" });
  assert.equal(evaluateAgentPolicy({ toolName: "armorer_install_agent", args: { agent: "nanoclaw" }, mode: operator }).action, "allow");
  assert.equal(evaluateAgentPolicy({ toolName: "armorer_uninstall_agent", args: { agent: "nanoclaw" }, mode: operator, runId: "run-1" }).action, "ask");
  const uninstallNanoclaw = evaluateAgentPolicy({ toolName: "armorer_uninstall_agent", args: { agent: "nanoclaw" }, mode: operator, runId: "run-1" });
  const uninstallNanoclawForced = evaluateAgentPolicy({ toolName: "armorer_uninstall_agent", args: { alias: "nanoclaw", yes: true, force: true }, mode: operator, runId: "run-1" });
  const uninstallOther = evaluateAgentPolicy({ toolName: "armorer_uninstall_agent", args: { agent: "other" }, mode: operator, runId: "run-1" });
  assert.equal(uninstallNanoclaw.approval_binding, uninstallNanoclawForced.approval_binding);
  assert.notEqual(uninstallNanoclaw.approval_binding, uninstallOther.approval_binding);
  assert.equal(evaluateAgentPolicy({ toolName: "armorer_gmail_send", args: {}, mode: operator, runId: "run-1" }).action, "ask");
  assert.equal(evaluateAgentPolicy({ toolName: "armorer_agent_browser_status", args: {}, mode: operator }).action, "allow");
  assert.equal(evaluateAgentPolicy({ toolName: "armorer_agent_browser_auth_sync", args: { agent: "nanoclaw", service: "reddit" }, mode: operator, runId: "run-1" }).action, "ask");
  assert.equal(evaluateAgentPolicy({ toolName: "armorer_agent_browser_run", args: { args: ["open", "https://reddit.com"] }, mode: operator }).action, "allow");
  assert.equal(evaluateAgentPolicy({ toolName: "armorer_agent_browser_run", args: { args: ["click", ".primary"] }, mode: operator, runId: "run-1" }).action, "allow");
  assert.equal(evaluateAgentPolicy({ toolName: "armorer_agent_browser_run", args: { args: ["state", "clear", "--all"] }, mode: operator, runId: "run-1" }).action, "deny");

  const quick = selectAgentMode({ session: { id: "s1", source: "web", metadata: {} }, prompt: "hi" });
  assert.equal(evaluateAgentPolicy({ toolName: "bash", args: { command: "rm -rf /tmp/demo" }, mode: quick }).action, "deny");

  const diagnostic = selectAgentMode({ session: { id: "s1", source: "web", metadata: {} }, prompt: "diagnose logs" });
  assert.equal(evaluateAgentPolicy({ toolName: "bash", args: { command: "docker logs --tail 50 armorer" }, mode: diagnostic }).action, "allow");
  assert.equal(evaluateAgentPolicy({ toolName: "bash", args: { command: "cd /app/installed/nanoclaw && pnpm exec tsx scripts/upgrade-state.ts set" }, mode: diagnostic }).action, "allow");
  assert.equal(evaluateAgentPolicy({ toolName: "bash", args: { command: "node -e \"require('fs').readFileSync('/etc/passwd','utf8')\"" }, mode: diagnostic, runId: "run-1" }).action, "deny");
  assert.equal(evaluateAgentPolicy({ toolName: "bash", args: { command: "cd /tmp && node -e \"console.log(process.env.HOME)\"" }, mode: diagnostic, runId: "run-1" }).action, "deny");
  assert.equal(evaluateAgentPolicy({ toolName: "bash", args: { command: "pnpm exec sh -c \"echo hi\"" }, mode: diagnostic, runId: "run-1" }).action, "deny");
  assert.equal(evaluateAgentPolicy({ toolName: "bash", args: { command: "printenv" }, mode: diagnostic, runId: "run-1" }).action, "deny");
  assert.equal(evaluateAgentPolicy({ toolName: "bash", args: { command: "rm -rf ~/.armorer" }, mode: diagnostic, runId: "run-1" }).action, "deny");
  assert.equal(evaluateAgentPolicy({ toolName: "bash", args: { command: "cat ~/.codex/auth.json" }, mode: diagnostic, runId: "run-1" }).action, "deny");
});

test("policy-gated tools pause runs with structured permission events", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-permission-pause-"));
  try {
    const storage = new ArmorerCoreStorage({ configDir: root });
    const agent = createModelBackedArmorerAgent({ storage, provider: "not-a-real-provider", model: "not-a-real-model", apiKey: "test-key" });
    const run = createAgentRun({ configDir: root, surface: "manager", sessionId: "s1", prompt: "uninstall nanoclaw" });
    const turn = { session: { id: "s1", source: "web", metadata: { surface: "manager" } }, prompt: "uninstall nanoclaw" };
    const mode = selectAgentMode(turn);
    const tool = agent.tools(mode, run.run_id, turn).find((candidate) => candidate.name === "armorer_uninstall_agent");
    assert.ok(tool);

    const result = JSON.parse(await tool.execute({ agent: "nanoclaw", force: true }));
    assert.equal(result.status, "permission_required");
    assert.equal(result.ui_action.type, "approve_agent_action");
    assert.equal(result.ui_action.run_id, run.run_id);
    assert.equal(result.ui_action.tool_name, "armorer_uninstall_agent");

    const paused = readAgentRun(run.run_id, { configDir: root });
    assert.equal(paused.status, "waiting_permission");
    assert.match(paused.message, /requires approval/i);
    const events = listAgentRunEvents({ configDir: root, runId: run.run_id });
    const permission = events.find((event) => event.category === "permission" && event.payload?.action === "ask");
    assert.ok(permission);
    assert.equal(permission.payload.tool_name, "armorer_uninstall_agent");
    assert.equal(typeof permission.payload.approval_id, "string");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("records and consumes agent run approvals", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-approval-"));
  try {
    const run = createAgentRun({ configDir: root, surface: "manager", sessionId: "s1", prompt: "diagnose and repair" });
    updateAgentRun({ configDir: root, runId: run.run_id, status: "waiting_permission", message: "Approval needed." });
    const approved = approveActiveArmorerRunAction({
      configDir: root,
      runId: run.run_id,
      approvalId: "approval-1",
      toolName: "bash",
      scope: "once"
    });
    assert.equal(approved.ok, true);
    assert.equal(readAgentRun(run.run_id, { configDir: root })?.status, "waiting_permission");
    assert.equal(consumeAgentRunApproval({ runId: run.run_id, toolName: "bash" }), false);
    assert.equal(consumeAgentRunApproval({ runId: run.run_id, toolName: "bash", approvalId: "approval-1" }), true);
    assert.equal(consumeAgentRunApproval({ runId: run.run_id, toolName: "bash", approvalId: "approval-1" }), false);
    const events = listAgentRunEvents({ configDir: root, runId: run.run_id });
    assert.ok(events.some((event) => event.category === "permission" && event.message.includes("approved")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("run approvals survive policy rechecks by stable approval binding", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-approval-binding-"));
  try {
    const run = createAgentRun({ configDir: root, surface: "manager", sessionId: "s1", prompt: "uninstall nanoclaw" });
    updateAgentRun({ configDir: root, runId: run.run_id, status: "waiting_permission", message: "Approval needed." });
    const approved = approveActiveArmorerRunAction({
      configDir: root,
      runId: run.run_id,
      approvalId: `${run.run_id}:armorer_uninstall_agent:first`,
      approvalBinding: "lifecycle:nanoclaw-uninstall",
      toolName: "armorer_uninstall_agent",
      scope: "run"
    });
    assert.equal(approved.ok, true);
    assert.equal(
      consumeAgentRunApproval({
        runId: run.run_id,
        approvalId: `${run.run_id}:armorer_uninstall_agent:second`,
        approvalBinding: "lifecycle:nanoclaw-uninstall",
        toolName: "armorer_uninstall_agent"
      }),
      true
    );
    assert.equal(
      consumeAgentRunApproval({
        runId: run.run_id,
        approvalId: `${run.run_id}:armorer_uninstall_agent:third`,
        approvalBinding: "lifecycle:nanoclaw-uninstall",
        toolName: "armorer_uninstall_agent"
      }),
      true
    );
    assert.equal(
      consumeAgentRunApproval({
        runId: run.run_id,
        approvalId: `${run.run_id}:armorer_uninstall_agent:third`,
        approvalBinding: "lifecycle:other-action",
        toolName: "armorer_uninstall_agent"
      }),
      false
    );
    const events = listAgentRunEvents({ configDir: root, runId: run.run_id });
    const approvalEvent = events.find((event) => event.category === "permission" && event.payload?.decision === "approve");
    assert.equal(approvalEvent?.payload?.approval_binding, "lifecycle:nanoclaw-uninstall");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("extracts linked jobs from nested setup tool results", () => {
  assert.deepEqual(
    linkedJobFromToolResult({
      ok: true,
      setup: {
        agent: "nanoclaw",
        job: {
          job_id: "setup-job-1",
          type: "nanoclaw_setup",
          agent: "nanoclaw"
        }
      }
    }),
    {
      jobId: "setup-job-1",
      jobType: "nanoclaw_setup",
      agent: "nanoclaw"
    }
  );
});

test("completed retry supersedes an earlier failed linked job", () => {
  const jobs = [
    {
      link: { job_id: "failed-install", job_type: "install_agent", agent: "nanoclaw" },
      job: { job_id: "failed-install", type: "install_agent", status: "failed" },
      status: "failed",
      purpose: "install_agent:nanoclaw"
    },
    {
      link: { job_id: "successful-retry", job_type: "install_agent", agent: "nanoclaw" },
      job: { job_id: "successful-retry", type: "install_agent", status: "completed" },
      status: "completed",
      purpose: "install_agent:nanoclaw"
    }
  ];

  assert.equal(unresolvedFailedLinkedJobId(jobs), "");
});

test("failed runtime job is not superseded by completed setup job", () => {
  const jobs = [
    {
      link: { job_id: "failed-run", job_type: "run_agent", agent: "nanoclaw" },
      job: { job_id: "failed-run", type: "run_agent", status: "failed" },
      status: "failed",
      purpose: "run_agent:nanoclaw"
    },
    {
      link: { job_id: "completed-setup", job_type: "nanoclaw_setup", agent: "nanoclaw" },
      job: { job_id: "completed-setup", type: "nanoclaw_setup", status: "completed" },
      status: "completed",
      purpose: "nanoclaw_setup:nanoclaw"
    }
  ];

  assert.equal(unresolvedFailedLinkedJobId(jobs), "failed-run");
});

test("NanoClaw Telegram pairing code is treated as waiting for user", () => {
  const job = {
    job_id: "pairing",
    type: "nanoclaw_telegram_pairing",
    status: "running",
    phase: "running",
    message: "=== END ===",
    started_at: Date.now() / 1000,
    recent_output: [
      "BOT_USERNAME: armorerbot",
      "=== NANOCLAW SETUP: PAIR_TELEGRAM_CODE ===",
      "CODE: 2473",
      "ASYNC: true",
      "=== END ==="
    ]
  };

  assert.equal(nanoclawTelegramPairingWaitingForUser(job), true);
  const message = nanoclawTelegramPairingWaitMessage(job);
  assert.match(message, /waiting for you/i);
  assert.match(message, /2473/);
  assert.match(message, /@armorerbot/);
});

test("completed NanoClaw setup supersedes earlier provider add-on failure", () => {
  const jobs = [
    {
      link: { job_id: "failed-addon", job_type: "nanoclaw_provider_addon", agent: "nanoclaw" },
      job: { job_id: "failed-addon", type: "nanoclaw_provider_addon", status: "failed" },
      status: "failed",
      purpose: "nanoclaw_provider_addon:nanoclaw"
    },
    {
      link: { job_id: "successful-setup", job_type: "nanoclaw_setup", agent: "nanoclaw" },
      job: { job_id: "successful-setup", type: "nanoclaw_setup", status: "completed" },
      status: "completed",
      purpose: "nanoclaw_setup:nanoclaw"
    }
  ];

  assert.equal(unresolvedFailedLinkedJobId(jobs), "");
});

test("exposes a JSON CLI boundary for the Flue harness", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-cli-"));
  await writeFile(
    join(root, "registry.json"),
    JSON.stringify({
      demo: {
        name: "demo",
        install_path: "/tmp/demo",
        agent_id: "demo",
        install_type: "docker-compose"
      }
    })
  );
  const stdout = await runCliWithInput(JSON.stringify({ prompt: "agents list", config_dir: root }));
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, true);
  assert.notEqual(parsed.response.message, "Found 1 installed agent.");
  assert.match(String(parsed.response.status || ""), /model_unconfigured|flue_error/);
});

test("exposes a final-only JSON CLI boundary for Telegram turns", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-cli-telegram-"));
  try {
    await writeFile(
      join(root, "registry.json"),
      JSON.stringify({
        demo: {
          name: "demo",
          install_path: "/tmp/demo",
          agent_id: "demo",
          install_type: "docker-compose"
        }
      })
    );
    const stdout = await runCliWithInput(JSON.stringify({ prompt: "agents list", source: "telegram", session_id: "telegram:123", config_dir: root }));
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.notEqual(parsed.response.message, "Found 1 installed agent.");
    assert.match(String(parsed.response.status || ""), /model_unconfigured|flue_error/);
    assert.equal(Object.hasOwn(parsed.response.data || {}, "flue_events"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("stores learning proposals and applies approved memory updates only on request", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-learning-"));
  try {
    const proposal = await createLearningProposal({
      configDir: root,
      kind: "memory",
      title: "Remember concise replies",
      proposal: {
        target: "USER",
        content: "The user prefers concise replies for simple status questions."
      }
    });
    const pending = await listLearningProposals({ configDir: root, status: "pending" });
    assert.equal(pending.length, 1);
    assert.equal(pending[0].id, proposal.id);

    const applied = await applyLearningProposal({ configDir: root, id: proposal.id });
    assert.equal(applied.status, "applied");
    const all = await listLearningProposals({ configDir: root, status: "all" });
    assert.equal(all[0].status, "applied");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function runCliWithInput(input) {
  return new Promise((resolve, reject) => {
    const child = spawn("node", [cliEntry, "run"], { stdio: ["pipe", "pipe", "pipe"] });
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
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr || `armorer-flue exited with ${code}`));
    });
    child.stdin.end(input);
  });
}

async function waitForRunTerminal(configDir, runId) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const run = readAgentRun(runId, { configDir });
    if (run && ["completed", "failed", "cancelled", "waiting_input"].includes(String(run.status))) return run;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for agent run ${runId}`);
}

async function seedAuthorizedTelegramPairing(dataDir) {
  await writeFile(
    join(dataDir, "telegram-pairings.json"),
    JSON.stringify({
      pairings: [
        {
          code: "4421",
          intent: "main",
          status: "consumed",
          consumed: { platformId: "telegram:42", isGroup: false, consumedAt: "2026-05-21T00:00:00.000Z" }
        }
      ]
    })
  );
  const db = new Database(join(dataDir, "v2.db"));
  try {
    db.exec(`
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
    `);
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
