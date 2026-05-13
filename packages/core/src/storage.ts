import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  parseArmorerTask,
  parseJobRecord,
  parseOutboxEnvelope,
  type ArmorerTask,
  type CoreResponse,
  type JobRecord,
  type OutboxEnvelope
} from "@armorer/shared";

export interface ArmorerCorePaths {
  configDir: string;
  inboxDir: string;
  outboxDir: string;
  statusDir: string;
  jobsDir: string;
}

export interface StatusRecord {
  message: string;
  timestamp: number;
}

export interface CoreStorageOptions {
  configDir?: string;
  now?: () => number;
  staleJobAfterSeconds?: number;
}

export class ArmorerCoreStorage {
  readonly paths: ArmorerCorePaths;
  readonly staleJobAfterSeconds: number;
  private readonly now: () => number;

  constructor(options: CoreStorageOptions = {}) {
    const configDir = resolveArmorerConfigDir(options.configDir);
    this.paths = {
      configDir,
      inboxDir: join(configDir, "inbox"),
      outboxDir: join(configDir, "outbox"),
      statusDir: join(configDir, "status"),
      jobsDir: join(configDir, "jobs")
    };
    this.now = options.now ?? (() => Date.now() / 1000);
    this.staleJobAfterSeconds = options.staleJobAfterSeconds ?? 120;
  }

  async ensureDirs(): Promise<void> {
    await Promise.all([
      mkdir(this.paths.inboxDir, { recursive: true }),
      mkdir(this.paths.outboxDir, { recursive: true }),
      mkdir(this.paths.statusDir, { recursive: true }),
      mkdir(this.paths.jobsDir, { recursive: true })
    ]);
  }

  async listInboxTasks(): Promise<Array<{ path: string; task: ArmorerTask }>> {
    await this.ensureDirs();
    const names = (await readdir(this.paths.inboxDir))
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort();
    const tasks = [];
    for (const name of names) {
      const path = join(this.paths.inboxDir, name);
      const task = parseArmorerTask(await readJson(path));
      tasks.push({ path, task });
    }
    return tasks;
  }

  async readOutbox(taskId: string): Promise<OutboxEnvelope | null> {
    const path = join(this.paths.outboxDir, `${taskId}.json`);
    if (!existsSync(path)) return null;
    return parseOutboxEnvelope(await readJson(path));
  }

  async writeOutbox(taskId: string, response: CoreResponse | string): Promise<OutboxEnvelope> {
    await this.ensureDirs();
    const envelope: OutboxEnvelope = {
      id: taskId,
      response,
      timestamp: this.now()
    };
    await writeJsonAtomic(join(this.paths.outboxDir, `${taskId}.json`), envelope);
    return envelope;
  }

  async writeStatus(taskId: string, message: string): Promise<StatusRecord> {
    await this.ensureDirs();
    const status = { message: " ".concat(message).trim().replace(/\s+/g, " "), timestamp: this.now() };
    await writeJsonAtomic(join(this.paths.statusDir, `${taskId}.json`), status);
    return status;
  }

  async removeInboxTask(taskId: string): Promise<void> {
    await rm(join(this.paths.inboxDir, `${taskId}.json`), { force: true });
  }

  async readJob(jobId: string): Promise<JobRecord | null> {
    const path = join(this.paths.jobsDir, `${jobId}.json`);
    if (!existsSync(path)) return null;
    return this.reconcileJob(parseJobRecord(await readJson(path)));
  }

  async listJobs(): Promise<JobRecord[]> {
    await this.ensureDirs();
    const names = (await readdir(this.paths.jobsDir))
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort();
    const jobs = [];
    for (const name of names) {
      jobs.push(this.reconcileJob(parseJobRecord(await readJson(join(this.paths.jobsDir, name)))));
    }
    return jobs;
  }

  async writeJob(job: JobRecord): Promise<JobRecord> {
    await this.ensureDirs();
    const next = { ...job, updated_at: this.now(), heartbeat_at: job.heartbeat_at ?? this.now() };
    await writeJsonAtomic(join(this.paths.jobsDir, `${job.job_id}.json`), next);
    return next;
  }

  reconcileJob(job: JobRecord): JobRecord {
    if (!["queued", "running"].includes(String(job.status).toLowerCase())) return job;
    const heartbeatAt = job.heartbeat_at ?? job.updated_at ?? job.started_at;
    if (!heartbeatAt || this.now() - heartbeatAt <= this.staleJobAfterSeconds) return job;
    return {
      ...job,
      status: "failed",
      phase: "stale",
      message: "Job became stale; no active worker process was found.",
      returncode: job.returncode ?? 1,
      result: {
        ok: false,
        error: "stale_job",
        stale: true
      }
    };
  }
}

export function resolveArmorerConfigDir(explicit?: string): string {
  const envOverride = process.env.ARMORER_CONFIG_DIR || process.env.CONFIG_DIR || "";
  return resolve(explicit || envOverride || join(homedir(), ".armorer"));
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}
