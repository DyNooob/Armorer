import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

import type { JobRecord } from "@armorer/shared";

import { sanitizeTextForDisplay } from "./redaction.js";
import { ArmorerCoreStorage } from "./storage.js";

export interface CommandJobOptions {
  type: string;
  command: string[];
  cwd?: string;
  description?: string;
  env?: Record<string, string>;
  storage?: ArmorerCoreStorage;
  recentOutputLimit?: number;
  waitForCompletion?: boolean;
  onComplete?: (result: CommandJobResult) => Promise<void> | void;
}

export interface CommandJobResult {
  job_id: string;
  ok: boolean;
  returncode: number | null;
}

export class ArmorerJobRunner {
  constructor(private readonly storage = new ArmorerCoreStorage()) {}

  async runCommandJob(options: Omit<CommandJobOptions, "storage">): Promise<CommandJobResult> {
    if (!options.command.length) throw new Error("command must not be empty");
    const jobId = randomUUID();
    const startedAt = Date.now() / 1000;
    const recent: string[] = [];
    const recentLimit = options.recentOutputLimit ?? 60;
    const commandText = options.command.map((part) => quoteCommandPart(part)).join(" ");
    await this.storage.writeJob({
      job_id: jobId,
      type: options.type,
      status: "queued",
      phase: "queued",
      message: options.description || "Queued.",
      command: sanitizeTextForDisplay(commandText),
      cwd: options.cwd,
      started_at: startedAt,
      recent_output: [],
      returncode: null,
      result: null
    });

    return new Promise((resolve) => {
      let resolved = false;
      let closed = false;
      let writeQueue = Promise.resolve();
      const finish = (result: CommandJobResult) => {
        if (resolved) return;
        resolved = true;
        resolve(result);
      };
      const child = spawn(options.command[0], options.command.slice(1), {
        cwd: options.cwd,
        env: { ...process.env, ...(options.env || {}) },
        stdio: ["ignore", "pipe", "pipe"]
      });
      const writeRunning = (message: string, phase = "running") => {
        if (closed) return writeQueue;
        writeQueue = writeQueue.then(async () => {
          if (closed) return;
          await this.storage.writeJob({
            job_id: jobId,
            type: options.type,
            status: "running",
            phase,
            message: sanitizeTextForDisplay(message || options.description || "Running."),
            command: sanitizeTextForDisplay(commandText),
            cwd: options.cwd,
            started_at: startedAt,
            recent_output: [...recent],
            worker_pid: child.pid,
            returncode: null,
            result: null
          });
        });
        return writeQueue;
      };
      const heartbeatMs = Math.max(250, Math.min(30000, (this.storage.staleJobAfterSeconds * 1000) / 3));
      const heartbeat = setInterval(() => {
        void writeRunning(recent[recent.length - 1] || options.description || "Running.", "running");
      }, heartbeatMs);
      const append = (chunk: Buffer | string) => {
        for (const rawLine of String(chunk).split(/\r?\n/)) {
          const line = sanitizeTextForDisplay(rawLine.trim());
          if (!line) continue;
          recent.push(line.slice(-500));
          while (recent.length > recentLimit) recent.shift();
          void writeRunning(line, phaseForLine(line));
        }
      };
      child.stdout?.on("data", append);
      child.stderr?.on("data", append);
      child.on("error", async (error) => {
        closed = true;
        clearInterval(heartbeat);
        await writeQueue.catch(() => undefined);
        const result = { job_id: jobId, ok: false, returncode: 1 };
        await this.storage.writeJob({
          job_id: jobId,
          type: options.type,
          status: "failed",
          phase: "failed",
          message: sanitizeTextForDisplay(`Job failed: ${error.message}`),
          command: sanitizeTextForDisplay(commandText),
          cwd: options.cwd,
          started_at: startedAt,
          recent_output: [...recent],
          worker_pid: child.pid,
          returncode: 1,
          result: { ok: false, error: sanitizeTextForDisplay(error.message) }
        });
        await options.onComplete?.(result);
        finish(result);
      });
      child.on("close", async (code) => {
        closed = true;
        clearInterval(heartbeat);
        await writeQueue.catch(() => undefined);
        const ok = code === 0;
        const result = { job_id: jobId, ok, returncode: code };
        await this.storage.writeJob({
          job_id: jobId,
          type: options.type,
          status: ok ? "completed" : "failed",
          phase: ok ? "done" : "failed",
          message: ok ? "Job completed successfully." : summarizeFailedOutput(recent),
          command: sanitizeTextForDisplay(commandText),
          cwd: options.cwd,
          started_at: startedAt,
          recent_output: [...recent],
          worker_pid: child.pid,
          returncode: code,
          result: {
            ok,
            returncode: code,
            stdout_tail: sanitizeTextForDisplay(recent.join("\n").slice(-12000))
          }
        });
        await options.onComplete?.(result);
        finish(result);
      });
      void writeRunning(options.description || "Starting.", "starting");
      if (options.waitForCompletion === false) {
        finish({ job_id: jobId, ok: true, returncode: null });
      }
    });
  }
}

export async function runCommandJob(options: CommandJobOptions): Promise<CommandJobResult> {
  return new ArmorerJobRunner(options.storage).runCommandJob(options);
}

function phaseForLine(line: string): string {
  const lowered = line.toLowerCase();
  if (/build|install|clone/.test(lowered)) return "installing";
  if (/config|setup|saving/.test(lowered)) return "configuring";
  if (/success|complete|ready|health/.test(lowered)) return "verifying";
  return "running";
}

function summarizeFailedOutput(recent: string[]): string {
  const storageLine = recent.find((line) => /no space left|enospc|input\/output error/i.test(line));
  if (storageLine) return `${storageLine} Free disk/cache or restart the runtime, then retry.`;
  return "Job failed.";
}

function quoteCommandPart(part: string): string {
  return /^[A-Za-z0-9_./:@=-]+$/.test(part) ? part : JSON.stringify(part);
}
