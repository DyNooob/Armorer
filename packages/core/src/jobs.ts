import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";

import type { JobRecord } from "@armorer/shared";

import { emitObservabilityEvent, emitObservabilitySpan, emitObservabilityTrace } from "./observability.js";
import { sanitizeTextForDisplay } from "./redaction.js";
import { ArmorerCoreStorage } from "./storage.js";

export interface JobObservabilityParent {
  parentTraceId?: string;
  parentSpanId?: string;
  initiator?: string;
  initiatorSessionId?: string;
  emitLinkSpan?: boolean;
}

export interface CommandJobOptions {
  type: string;
  command: string[];
  cwd?: string;
  description?: string;
  env?: Record<string, string>;
  storage?: ArmorerCoreStorage;
  recentOutputLimit?: number;
  waitForCompletion?: boolean;
  observability?: {
    traceType: "managed_app_install" | "managed_app_setup" | string;
    agentId?: string;
    agentAlias?: string;
    source?: string;
    name?: string;
    parent?: JobObservabilityParent;
  };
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
    const parent = normalizeJobObservabilityParent(options.observability?.parent);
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
      result: null,
      observability_parent: jobParentRecord(parent)
    });

    return new Promise((resolve) => {
      let resolved = false;
      let closed = false;
      let spawnFailed = false;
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
          const summary = summarizeRunningOutput(options.type, message, recent, options.description);
          await this.storage.writeJob({
            job_id: jobId,
            type: options.type,
            status: "running",
            phase,
            message: sanitizeTextForDisplay(summary),
            command: sanitizeTextForDisplay(commandText),
            cwd: options.cwd,
            started_at: startedAt,
            recent_output: [...recent],
            worker_pid: child.pid,
            returncode: null,
            result: null,
            observability_parent: jobParentRecord(parent)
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
        spawnFailed = true;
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
          result: { ok: false, error: sanitizeTextForDisplay(error.message) },
          observability_parent: jobParentRecord(parent)
        });
        await options.onComplete?.(result);
        finish(result);
      });
      child.on("close", async (code) => {
        if (spawnFailed) return;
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
          },
          observability_parent: jobParentRecord(parent)
        });
        await emitObservabilityEvent({
          configDir: this.storage.paths.configDir,
          source: "armorer-jobs",
          event_type: "job",
          subtype: options.type,
          severity: ok ? "info" : "error",
          message: ok ? "Job completed successfully." : summarizeFailedOutput(recent),
          payload: {
            job_id: jobId,
            type: options.type,
            phase: ok ? "done" : "failed",
            returncode: code,
            cwd: options.cwd,
            recent_output: recent
          }
        }).catch(() => undefined);
        if (options.observability) {
          await recordJobTrace({
            storage: this.storage,
            jobId,
            type: options.type,
            commandText,
            cwd: options.cwd,
            startedAt,
            endedAt: Date.now() / 1000,
            ok,
            returncode: code,
            recent,
            observability: options.observability,
            parent
          }).catch(() => undefined);
        }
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

async function recordJobTrace(options: {
  storage: ArmorerCoreStorage;
  jobId: string;
  type: string;
  commandText: string;
  cwd?: string;
  startedAt: number;
  endedAt: number;
  ok: boolean;
  returncode: number | null;
  recent: string[];
  observability: NonNullable<CommandJobOptions["observability"]>;
  parent?: JobObservabilityParent;
}): Promise<void> {
  const traceId = `job:${options.jobId}`;
  const source = options.observability.source || "armorer-jobs";
  const agentId = options.observability.agentId;
  const agentAlias = options.observability.agentAlias;
  await emitObservabilityTrace({
    configDir: options.storage.paths.configDir,
    trace_id: traceId,
    trace_type: options.observability.traceType,
    session_id: options.jobId,
    agent_id: agentId,
    agent_alias: agentAlias,
    source,
    kind: options.observability.traceType,
    name: options.observability.name || `${options.type} job`,
    status: options.ok ? "success" : "error",
    started_at: options.startedAt,
    ended_at: options.endedAt,
    latency_ms: Math.max(0, Math.round((options.endedAt - options.startedAt) * 1000)),
    attributes: {
      job_id: options.jobId,
      job_type: options.type,
      command: options.commandText,
      cwd: options.cwd,
      returncode: options.returncode,
      parent_trace_id: options.parent?.parentTraceId,
      parent_span_id: options.parent?.parentSpanId,
      initiator: options.parent?.initiator,
      initiator_session_id: options.parent?.initiatorSessionId
    }
  });
  if (options.parent?.parentTraceId && options.parent.emitLinkSpan !== false) {
    await emitLinkedJobSpan({
      storage: options.storage,
      parent: options.parent,
      jobId: options.jobId,
      type: options.type,
      commandText: options.commandText,
      cwd: options.cwd,
      startedAt: options.startedAt,
      endedAt: options.endedAt,
      ok: options.ok,
      returncode: options.returncode,
      recent: options.recent,
      source,
      agentId,
      agentAlias,
      name: options.observability.name || `${options.type} job`
    });
  }
  const rootSpanId = stableSpanId(traceId, "job-root");
  await emitObservabilitySpan({
    configDir: options.storage.paths.configDir,
    trace_id: traceId,
    span_id: rootSpanId,
    session_id: options.jobId,
    agent_id: agentId,
    agent_alias: agentAlias,
    source,
    span_type: "job",
    name: options.observability.name || `${options.type} job`,
    status: options.ok ? "success" : "error",
    started_at: options.startedAt,
    ended_at: options.endedAt,
    latency_ms: Math.max(0, Math.round((options.endedAt - options.startedAt) * 1000)),
    payload: { job_id: options.jobId, job_type: options.type, returncode: options.returncode }
  });
  const lines = options.recent.slice(-50);
  for (const [index, line] of lines.entries()) {
    const lineStarted = options.startedAt + Math.min(Math.max(index * 0.05, 0.001), Math.max(options.endedAt - options.startedAt, 0.001));
    await emitObservabilitySpan({
      configDir: options.storage.paths.configDir,
      trace_id: traceId,
      span_id: stableSpanId(traceId, `line:${index}:${line}`),
      parent_span_id: rootSpanId,
      session_id: options.jobId,
      agent_id: agentId,
      agent_alias: agentAlias,
      source,
      span_type: setupSpanTypeForLine(line),
      name: shortLineName(line),
      status: /error|failed|exception|denied/i.test(line) ? "error" : "observed",
      started_at: lineStarted,
      ended_at: lineStarted + 0.01,
      latency_ms: 10,
      payload: { line, index }
    });
  }
}

async function emitLinkedJobSpan(options: {
  storage: ArmorerCoreStorage;
  parent: JobObservabilityParent;
  jobId: string;
  type: string;
  commandText: string;
  cwd?: string;
  startedAt: number;
  endedAt: number;
  ok: boolean;
  returncode: number | null;
  recent: string[];
  source: string;
  agentId?: string;
  agentAlias?: string;
  name: string;
}): Promise<void> {
  await emitObservabilitySpan({
    configDir: options.storage.paths.configDir,
    trace_id: options.parent.parentTraceId || "",
    span_id: stableSpanId(options.parent.parentTraceId || "", `linked-job:${options.jobId}`),
    parent_span_id: options.parent.parentSpanId,
    session_id: options.parent.initiatorSessionId,
    agent_id: options.agentId,
    agent_alias: options.agentAlias,
    source: options.source,
    span_type: "linked_job",
    name: `Job: ${options.name}`,
    status: options.ok ? "success" : "error",
    started_at: options.startedAt,
    ended_at: options.endedAt,
    latency_ms: Math.max(0, Math.round((options.endedAt - options.startedAt) * 1000)),
    input: {
      command: options.commandText,
      cwd: options.cwd
    },
    output: {
      job_id: options.jobId,
      status: options.ok ? "completed" : "failed",
      returncode: options.returncode,
      recent_output: options.recent.slice(-12)
    },
    payload: {
      job_id: options.jobId,
      job_trace_id: `job:${options.jobId}`,
      job_type: options.type,
      initiator: options.parent.initiator || "unknown"
    }
  });
}

export async function runCommandJob(options: CommandJobOptions): Promise<CommandJobResult> {
  return new ArmorerJobRunner(options.storage).runCommandJob(options);
}

function phaseForLine(line: string): string {
  const lowered = line.toLowerCase();
  if (/telegram|pairing|bot/.test(lowered)) return "waiting_for_user";
  if (/build|install|clone/.test(lowered)) return "installing";
  if (/config|setup|saving/.test(lowered)) return "configuring";
  if (/success|complete|ready|health/.test(lowered)) return "verifying";
  return "running";
}

function summarizeRunningOutput(type: string, line: string, recent: string[], fallback?: string): string {
  const loweredType = String(type || "").toLowerCase();
  if (loweredType.includes("nanoclaw_telegram_pairing")) {
    const joined = recent.join("\n");
    const code = joined.match(/^CODE:\s*([0-9]{4})$/m)?.[1] || "";
    if (/conflict: terminated by other getupdates request/i.test(joined)) {
      return "Telegram bot token is already being polled by another running bot instance.";
    }
    if (/pairing code is still pending/i.test(joined)) {
      return code ? `Waiting for Telegram pairing code ${code}.` : "Waiting for Telegram pairing code.";
    }
    if (code) return `Waiting for Telegram pairing code ${code}.`;
    if (/telegram polling started|pairing adapter ready|bot_username/i.test(joined)) return "Starting Telegram pairing watcher.";
  }

  const trimmed = String(line || "").trim();
  if (!trimmed || /^=+\s*end\s*=+$/i.test(trimmed)) return fallback || "Running.";
  return trimmed || fallback || "Running.";
}

function setupSpanTypeForLine(line: string): string {
  const lowered = line.toLowerCase();
  if (/clone|fetching repo|checking out/.test(lowered)) return "clone";
  if (/pnpm|npm|corepack|installing.*dependenc|dependency/.test(lowered)) return "dependency_install";
  if (/docker|image|compose|buildx|container/.test(lowered)) return "docker_build";
  if (/validat|check|health|typecheck/.test(lowered)) return "setup_validation";
  if (/credential|vault|secret|token|api key/.test(lowered)) return "credential_save";
  if (/provider|auth|codex|gemini|openai|ollama|opencode/.test(lowered)) return "provider_auth_check";
  if (/telegram|pair|bot/.test(lowered)) return "telegram_pairing";
  if (/setup|config|saving|appl/.test(lowered)) return "apply_setup";
  if (/start|run|ready|reachable/.test(lowered)) return "run_start_verification";
  if (/error|failed|exception|denied/i.test(line)) return "error";
  return "job_log";
}

function shortLineName(line: string): string {
  return line.length > 96 ? `${line.slice(0, 93)}...` : line;
}

function normalizeJobObservabilityParent(parent?: JobObservabilityParent): JobObservabilityParent | undefined {
  if (!parent?.parentTraceId) return undefined;
  return {
    parentTraceId: String(parent.parentTraceId || "").trim(),
    parentSpanId: String(parent.parentSpanId || "").trim() || undefined,
    initiator: String(parent.initiator || "").trim() || undefined,
    initiatorSessionId: String(parent.initiatorSessionId || "").trim() || undefined,
    emitLinkSpan: parent.emitLinkSpan
  };
}

function jobParentRecord(parent?: JobObservabilityParent): JobRecord["observability_parent"] {
  if (!parent?.parentTraceId) return undefined;
  return {
    parent_trace_id: parent.parentTraceId,
    parent_span_id: parent.parentSpanId,
    initiator: parent.initiator,
    initiator_session_id: parent.initiatorSessionId
  };
}

function stableSpanId(traceId: string, key: string): string {
  return createHash("sha256").update(`${traceId}:${key}`).digest("hex").slice(0, 24);
}

function summarizeFailedOutput(recent: string[]): string {
  const storageLine = recent.find((line) => /no space left|enospc|input\/output error/i.test(line));
  if (storageLine) return `${storageLine} Free disk/cache or restart the runtime, then retry.`;
  return "Job failed.";
}

function quoteCommandPart(part: string): string {
  return /^[A-Za-z0-9_./:@=-]+$/.test(part) ? part : JSON.stringify(part);
}
