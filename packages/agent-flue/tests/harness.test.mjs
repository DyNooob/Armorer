import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ArmorerConfigStore, ArmorerCoreStorage, listAgentRunEvents, readAgentRun } from "@armorer/core";
import {
  armorerAgentToolNames,
  armorerDefaultBaseUrlFor,
  armorerFlueProviderFor,
  createModelBackedArmorerAgent,
  createArmorerFlueHarness,
  flueBuiltinToolNames,
  includeFlueEventsInResponse,
  nanoclawTelegramPairingWaitMessage,
  nanoclawTelegramPairingWaitingForUser,
  resolveArmorerModelProviderConfig,
  unresolvedFailedLinkedJobId
} from "../dist/index.js";

const cliEntry = new URL("../dist/index.js", import.meta.url).pathname;

test("runs deterministic Armorer tools through the Flue harness boundary", async () => {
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
  const harness = createArmorerFlueHarness({ storage: new ArmorerCoreStorage({ configDir: root }) });
  const response = await harness.runTurn({
    session: { id: "s1", source: "cli", metadata: {} },
    prompt: "agents list"
  });
  assert.equal(response.message, "Found 1 installed agent.");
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
    "armorer_job_wait",
    "armorer_job_diagnose_context",
    "armorer_agent_setup_summary",
    "armorer_agent_setup_workflow",
    "armorer_apply_nanoclaw_setup",
    "armorer_apply_openclaw_setup",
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

test("structured UI setup selections advance the NanoClaw workflow draft", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-setup-ui-"));
  try {
    const installDir = join(root, "installed", "nanoclaw");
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
    const agent = createModelBackedArmorerAgent({
      storage: new ArmorerCoreStorage({ configDir: root }),
      provider: "openai-codex",
      model: "gpt-5.5",
      apiKey: "codex-test-token"
    });

    const started = await agent.startRun({
      session: {
        id: "setup-ui",
        source: "web",
        metadata: {
          surface: "manager",
          type: "setup_workflow_action",
          agent: "nanoclaw",
          next_action: "choose_model",
          selected_value: "gpt-5.4-mini",
          selected_label: "gpt-5.4-mini",
          draft: { provider: "codex" }
        }
      },
      prompt: "Current user message:\nUI setup selection: gpt-5.4-mini"
    });
    assert.equal(started.status, "running");

    const run = await waitForRunTerminal(root, started.data.run_id);
    assert.equal(run.status, "completed");
    assert.match(run.final_message, /How should NanoClaw authenticate with Codex/);
    assert.doesNotMatch(run.final_message, /Which model provider should NanoClaw use/);

    const events = listAgentRunEvents({ configDir: root, runId: started.data.run_id, limit: 200 });
    const setupResult = events.find((event) => event.category === "tool_result" && event.payload?.toolName === "armorer_agent_setup_workflow");
    assert.ok(setupResult);
    const text = setupResult.payload.result.content[0].text;
    const workflow = JSON.parse(text);
    assert.equal(workflow.next_action, "choose_credential_mode");
    assert.deepEqual(workflow.selected, { provider: "codex", model: "gpt-5.4-mini" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("structured NanoClaw identity selections preserve auth mode in setup draft", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-setup-identity-"));
  try {
    const installDir = join(root, "installed", "nanoclaw");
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
    const agent = createModelBackedArmorerAgent({
      storage: new ArmorerCoreStorage({ configDir: root }),
      provider: "openai-codex",
      model: "gpt-5.5",
      apiKey: "codex-test-token"
    });

    const started = await agent.startRun({
      session: {
        id: "setup-identity",
        source: "web",
        metadata: {
          surface: "manager",
          type: "setup_workflow_action",
          agent: "nanoclaw",
          next_action: "choose_identity",
          selected_value: "daniel",
          selected_label: "daniel",
          draft: {
            provider: "codex",
            model: "gpt-5.4-mini",
            credential_mode: "reuse",
            enabled_channels: []
          }
        }
      },
      prompt: "Current user message:\nUI setup selection: daniel"
    });
    assert.equal(started.status, "running");

    const run = await waitForRunTerminal(root, started.data.run_id);
    assert.equal(run.status, "completed");
    assert.match(run.final_message, /Which timezone should NanoClaw use/);
    assert.doesNotMatch(run.final_message, /How should NanoClaw authenticate/);

    const events = listAgentRunEvents({ configDir: root, runId: started.data.run_id, limit: 200 });
    const setupResult = events.find((event) => event.category === "tool_result" && event.payload?.toolName === "armorer_agent_setup_workflow");
    assert.ok(setupResult);
    const workflow = JSON.parse(setupResult.payload.result.content[0].text);
    assert.equal(workflow.next_action, "choose_timezone");
    assert.equal(workflow.selected.credential_mode, "reuse");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("NanoClaw setup prompt asks the first workflow question without consuming defaults", async () => {
  const root = await mkdtemp(join(tmpdir(), "armorer-flue-setup-start-"));
  try {
    const installDir = join(root, "installed", "nanoclaw");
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
    const agent = createModelBackedArmorerAgent({
      storage: new ArmorerCoreStorage({ configDir: root }),
      provider: "openai-codex",
      model: "gpt-5.5",
      apiKey: "codex-test-token"
    });

    const started = await agent.startRun({
      session: { id: "setup-start", source: "web", metadata: { surface: "manager" } },
      prompt: "Current user message:\nlets setup nanoclaw"
    });
    assert.equal(started.status, "running");

    const run = await waitForRunTerminal(root, started.data.run_id);
    assert.equal(run.status, "completed");
    assert.match(run.final_message, /Which model provider should NanoClaw use/);
    assert.doesNotMatch(run.final_message, /Review NanoClaw setup/);
    assert.doesNotMatch(run.final_message, /How should NanoClaw authenticate/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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

test("maps Armorer Gemini to Flue Google without overriding Minimax catalog URLs", async () => {
  assert.equal(armorerFlueProviderFor("gemini"), "google");
  assert.equal(armorerFlueProviderFor("google"), "google");
  assert.equal(armorerDefaultBaseUrlFor("minimax"), "");
  assert.notEqual(armorerDefaultBaseUrlFor("minimax"), "https://api.minimax.io/v1");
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
    assert.equal(config.baseUrl, "");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports deterministic Armorer Ops capabilities", async () => {
  const harness = createArmorerFlueHarness({
    fallbackAgent: {
      run: async () => ({ message: "fallback should not run" })
    }
  });
  const response = await harness.runTurn({
    session: { id: "s1", source: "cli", metadata: {} },
    prompt: "armorer actions"
  });
  assert.match(response.message, /Armorer Manager can call/);
  assert.equal(response.data.tools.includes("armorer_vault_save_model_credential"), true);
  assert.equal(response.data.sandbox, "local");
  assert.equal(response.data.flue_builtin_tools.includes("bash"), true);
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
  assert.equal(parsed.response.message, "Found 1 installed agent.");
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
    assert.equal(parsed.response.message, "Found 1 installed agent.");
    assert.equal(Object.hasOwn(parsed.response.data, "flue_events"), false);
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
