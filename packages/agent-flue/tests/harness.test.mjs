import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ArmorerConfigStore, ArmorerCoreStorage } from "@armorer/core";
import {
  armorerAgentToolNames,
  armorerDefaultBaseUrlFor,
  armorerFlueProviderFor,
  createModelBackedArmorerAgent,
  createArmorerFlueHarness,
  flueBuiltinToolNames,
  includeFlueEventsInResponse,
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
