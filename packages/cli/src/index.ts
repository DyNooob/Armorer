#!/usr/bin/env node

import {
  ArmorerCoreStorage,
  ArmorerCoreServer,
  ArmorerTaskProcessor,
  getInstalledAgentDetails,
  listInstalledAgents,
  oneCliAuthLogin,
  oneCliAuthStatus,
  deleteOneCliManagedAgent,
  readRegistry,
  sanitizeJobForDisplay,
  writeRegistry,
  startLifecycleJob
} from "@armorer/core";
import { ARMORER_CONTRACT_VERSION } from "@armorer/shared";

declare const process: {
  argv: string[];
  stdout: { write(value: string): void };
  stderr: { write(value: string): void };
  exitCode?: number;
  on(event: "SIGINT" | "SIGTERM", listener: () => void): void;
};

export async function main(argv = process.argv.slice(2)): Promise<void> {
  if (argv.includes("--contract-version")) {
    process.stdout.write(`${ARMORER_CONTRACT_VERSION}\n`);
    return;
  }
  const storage = new ArmorerCoreStorage();
  const [command, subcommand] = argv;
  if (command === "core" && subcommand === "status") {
    await storage.ensureDirs();
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          core: "typescript",
          paths: storage.paths
        },
        null,
        2
      ) + "\n"
    );
    return;
  }
  if (command === "core" && subcommand === "clear-queue") {
    await storage.ensureDirs();
    const tasks = await storage.listInboxTasks();
    await Promise.all(tasks.map((item) => storage.removeInboxTask(item.task.id)));
    process.stdout.write(JSON.stringify({ ok: true, cleared: tasks.length }, null, 2) + "\n");
    return;
  }
  if (command === "core" && subcommand === "clear-jobs") {
    await storage.ensureDirs();
    const { rm } = await import("node:fs/promises");
    await rm(storage.paths.jobsDir, { recursive: true, force: true });
    await storage.ensureDirs();
    process.stdout.write(JSON.stringify({ ok: true }, null, 2) + "\n");
    return;
  }
  if (command === "jobs" && (subcommand === "list" || !subcommand)) {
    const jobs = await storage.listJobs();
    process.stdout.write(
      JSON.stringify({ ok: true, count: jobs.length, jobs: jobs.map(sanitizeJobForDisplay) }, null, 2) + "\n"
    );
    return;
  }
  if (command === "inbox" && (subcommand === "list" || !subcommand)) {
    const tasks = await storage.listInboxTasks();
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          count: tasks.length,
          tasks: tasks.map((item) => item.task)
        },
        null,
        2
      ) + "\n"
    );
    return;
  }
  if ((command === "agents" && (subcommand === "list" || !subcommand)) || command === "list") {
    const agents = await listInstalledAgents();
    process.stdout.write(JSON.stringify({ ok: true, count: agents.length, agents }, null, 2) + "\n");
    return;
  }
  if (command === "agents" && subcommand === "get") {
    const alias = argv[2] || "";
    if (!alias) {
      process.stderr.write("Usage: armorer agents get <alias>\n");
      process.exitCode = 2;
      return;
    }
    const agent = await getInstalledAgentDetails(alias);
    if (!agent) {
      process.stderr.write(`Agent '${alias}' is not installed.\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(JSON.stringify({ ok: true, agent }, null, 2) + "\n");
    return;
  }
  if (command === "onecli" && (subcommand === "status" || !subcommand)) {
    const status = await oneCliAuthStatus();
    process.stdout.write(JSON.stringify({ ok: true, onecli: status }, null, 2) + "\n");
    return;
  }
  if (command === "onecli" && subcommand === "login") {
    const apiKey = stringArg(argv, "--api-key") || "";
    if (!apiKey) {
      process.stderr.write("Usage: armorer onecli login --api-key oc_...\n");
      process.exitCode = 2;
      return;
    }
    const status = await oneCliAuthLogin(apiKey);
    process.stdout.write(JSON.stringify({ ok: true, onecli: status }, null, 2) + "\n");
    return;
  }
  if (command === "onecli" && argv[1] === "agent" && argv[2] === "show") {
    const alias = stringArg(argv, "--alias") || "";
    if (!alias) {
      process.stderr.write("Usage: armorer onecli agent show --alias <alias>\n");
      process.exitCode = 2;
      return;
    }
    const registry = await readRegistry(storage.paths.configDir);
    const entry = registry[alias];
    if (!entry) {
      process.stderr.write(`Agent '${alias}' is not installed.\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(JSON.stringify({ ok: true, alias, onecli: entry.onecli || null }, null, 2) + "\n");
    return;
  }
  if (command === "onecli" && argv[1] === "agent" && argv[2] === "revoke") {
    const alias = stringArg(argv, "--alias") || "";
    if (!alias) {
      process.stderr.write("Usage: armorer onecli agent revoke --alias <alias> [--purge-secrets]\n");
      process.exitCode = 2;
      return;
    }
    const registry = await readRegistry(storage.paths.configDir);
    const entry = registry[alias];
    if (!entry) {
      process.stderr.write(`Agent '${alias}' is not installed.\n`);
      process.exitCode = 1;
      return;
    }
    const errors = entry.onecli ? await deleteOneCliManagedAgent(entry.onecli as unknown as Parameters<typeof deleteOneCliManagedAgent>[0], { purgeSecrets: argv.includes("--purge-secrets") }) : [];
    delete entry.onecli;
    registry[alias] = entry;
    await writeRegistry(registry, storage.paths.configDir);
    process.stdout.write(JSON.stringify({ ok: errors.length === 0, alias, errors }, null, 2) + "\n");
    return;
  }
  if (["install", "run", "stop", "uninstall"].includes(command || "")) {
    const agent = subcommand || "";
    if (!agent) {
      process.stderr.write(`Usage: armorer ${command} <agent>\n`);
      process.exitCode = 2;
      return;
    }
    const result = await startLifecycleJob({
      action: command as "install" | "run" | "stop" | "uninstall",
      agent,
      storage,
      mode: stringArg(argv, "--mode"),
      alias: stringArg(argv, "--alias"),
      command: passthroughArgs(argv)
    });
    process.stdout.write(JSON.stringify({ ok: result.ok, job_id: result.job_id, returncode: result.returncode }, null, 2) + "\n");
    return;
  }
  if (command === "core" && subcommand === "process-once") {
    const result = await new ArmorerTaskProcessor(storage).processNextInboxTask();
    process.stdout.write(
      JSON.stringify(
        result
          ? { ok: true, processed: true, task_id: result.task.id, response: result.response }
          : { ok: true, processed: false, message: "No inbox tasks found." },
        null,
        2
      ) + "\n"
    );
    return;
  }
  if (command === "core" && subcommand === "process-all") {
    const results = await new ArmorerTaskProcessor(storage).processAllInboxTasks();
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          count: results.length,
          tasks: results.map((result) => ({ task_id: result.task.id, response: result.response }))
        },
        null,
        2
      ) + "\n"
    );
    return;
  }
  if (command === "core" && subcommand === "serve") {
    const abort = new AbortController();
    process.on("SIGINT", () => abort.abort());
    process.on("SIGTERM", () => abort.abort());
    const pollIntervalMs = numberArg(argv, "--poll-ms") ?? 1000;
    const maxIterations = numberArg(argv, "--max-iterations");
    await new ArmorerCoreServer({ storage, pollIntervalMs }).run({
      abortSignal: abort.signal,
      maxIterations
    });
    return;
  }
  process.stdout.write(
    [
      "armorer TypeScript CLI",
      "Available commands:",
      "  --contract-version",
      "  core status",
      "  core clear-queue",
      "  core clear-jobs",
      "  core process-once",
      "  core process-all",
      "  core serve [--poll-ms N] [--max-iterations N]",
      "  list",
      "  jobs list",
      "  inbox list",
      "  agents list",
      "  agents get <alias>",
      "  onecli status",
      "  onecli login --api-key oc_...",
      "  onecli agent show --alias <alias>",
      "  onecli agent revoke --alias <alias> [--purge-secrets]",
      "  install/run/stop/uninstall <agent>"
    ].join("\n") + "\n"
  );
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});

function numberArg(argv: string[], name: string): number | undefined {
  const index = argv.indexOf(name);
  if (index === -1) return undefined;
  const raw = argv[index + 1];
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function stringArg(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index === -1) return undefined;
  return argv[index + 1] || undefined;
}

function passthroughArgs(argv: string[]): string[] | undefined {
  const index = argv.indexOf("--");
  return index === -1 ? undefined : argv.slice(index + 1);
}
