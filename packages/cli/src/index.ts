#!/usr/bin/env node

import {
  ArmorerCoreStorage,
  ArmorerCoreServer,
  ArmorerTaskProcessor,
  agentDetailsResponse,
  agentsListResponse,
  armorerGuardFeedbackExport,
  armorerGuardFeedbackRecord,
  armorerGuardFeedbackStats,
  createDebugBundle,
  armorerGuardStatus,
  ensureArmorerGuard,
  jobsListResponse,
  readRegistry,
  simulateRecoveryFromFile,
  startLifecycleJob
} from "@armorer/core";
import { ARMORER_CONTRACT_VERSION } from "@armorer/shared";

declare const process: {
  argv: string[];
  stdin: {
    setEncoding(value: string): void;
    on(event: "data", listener: (chunk: string) => void): void;
    on(event: "end", listener: () => void): void;
    resume(): void;
  };
  stdout: { write(value: string): void };
  stderr: { write(value: string): void };
  exitCode?: number;
  on(event: "SIGINT" | "SIGTERM", listener: () => void): void;
};

export async function main(argv = process.argv.slice(2)): Promise<void> {
  if (argv[0] === "--") argv = argv.slice(1);
  if (argv.includes("--contract-version")) {
    process.stdout.write(`${ARMORER_CONTRACT_VERSION}\n`);
    return;
  }
  const storage = new ArmorerCoreStorage();
  const [command, subcommand] = argv;
  if (command === "guard") {
    if (subcommand === "status" || !subcommand) {
      process.stdout.write(JSON.stringify(await armorerGuardStatus({ configDir: storage.paths.configDir }), null, 2) + "\n");
      return;
    }
    if (subcommand === "ensure") {
      process.stdout.write(JSON.stringify(await ensureArmorerGuard({ configDir: storage.paths.configDir }), null, 2) + "\n");
      return;
    }
    if (subcommand === "feedback-record") {
      const input = await readStdin();
      const output = await armorerGuardFeedbackRecord(input, { configDir: storage.paths.configDir });
      process.stdout.write(output.endsWith("\n") ? output : `${output}\n`);
      return;
    }
    if (subcommand === "feedback-stats") {
      process.stdout.write(JSON.stringify(await armorerGuardFeedbackStats({ configDir: storage.paths.configDir }), null, 2) + "\n");
      return;
    }
    if (subcommand === "feedback-export") {
      const output = await armorerGuardFeedbackExport(argv.includes("--reviewed-only"), { configDir: storage.paths.configDir });
      process.stdout.write(output.endsWith("\n") ? output : `${output}\n`);
      return;
    }
    process.stderr.write("Usage: armorer guard status|ensure|feedback-record|feedback-stats|feedback-export [--reviewed-only]\n");
    process.exitCode = 2;
    return;
  }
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
    const response = await jobsListResponse(storage);
    const jobs = listData(response.data, "jobs");
    process.stdout.write(JSON.stringify({ ok: true, count: jobs.length, jobs }, null, 2) + "\n");
    return;
  }
  if (command === "debug" && subcommand === "bundle") {
    const result = await createDebugBundle({
      configDir: storage.paths.configDir,
      agent: stringArg(argv, "--agent"),
      runId: stringArg(argv, "--run-id"),
      since: stringArg(argv, "--since"),
      includeTraining: argv.includes("--include-training"),
      outPath: stringArg(argv, "--out")
    });
    process.stdout.write(JSON.stringify({ ok: true, path: result.path }, null, 2) + "\n");
    return;
  }
  if (command === "recovery" && subcommand === "simulate") {
    const signalPath = stringArg(argv, "--signal") || argv[2] || "";
    if (!signalPath) {
      process.stderr.write("Usage: armorer recovery simulate --signal <fixture.json>\n");
      process.exitCode = 2;
      return;
    }
    const result = await simulateRecoveryFromFile(signalPath, { storage });
    process.stdout.write(JSON.stringify({ ok: result.recovered, recovery: result }, null, 2) + "\n");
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
    const response = await agentsListResponse(storage);
    const agents = listData(response.data, "agents");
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
    const response = await agentDetailsResponse(alias, storage);
    if (response.status === "not_found") {
      process.stderr.write(`Agent '${alias}' is not installed.\n`);
      process.exitCode = 1;
      return;
    }
    const agent = recordData(response.data, "agent");
    process.stdout.write(JSON.stringify({ ok: true, agent }, null, 2) + "\n");
    return;
  }
  if (command === "vault" && argv[1] === "agent" && argv[2] === "show") {
    const alias = stringArg(argv, "--alias") || "";
    if (!alias) {
      process.stderr.write("Usage: armorer vault agent show --alias <alias>\n");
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
    process.stdout.write(JSON.stringify({ ok: true, alias, armorer_vault: entry.armorer_vault || null }, null, 2) + "\n");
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
      "  guard status",
      "  guard ensure",
      "  guard feedback-record",
      "  guard feedback-stats",
      "  guard feedback-export [--reviewed-only]",
      "  list",
      "  jobs list",
      "  debug bundle [--agent <alias>] [--run-id <id>] [--since 24h] [--include-training] [--out <path>]",
      "  recovery simulate --signal <fixture.json>",
      "  inbox list",
      "  agents list",
      "  agents get <alias>",
      "  vault agent show --alias <alias>",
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

function listData(data: unknown, key: string): unknown[] {
  const record = recordValue(data);
  const value = record?.[key];
  return Array.isArray(value) ? value : [];
}

function recordData(data: unknown, key: string): Record<string, unknown> | null {
  const record = recordValue(data);
  const value = record?.[key];
  return recordValue(value);
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      body += chunk;
    });
    process.stdin.on("end", () => resolve(body));
    process.stdin.resume();
  });
}
