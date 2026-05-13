import { setTimeout as sleep } from "node:timers/promises";

import { ArmorerTaskProcessor, type ProcessTaskResult } from "./processor.js";
import { ArmorerCoreStorage } from "./storage.js";

export interface CoreServerOptions {
  storage?: ArmorerCoreStorage;
  pollIntervalMs?: number;
  once?: boolean;
  maxIterations?: number;
  logger?: Pick<Console, "log" | "error">;
  abortSignal?: AbortSignal;
}

export interface CoreServerSummary {
  iterations: number;
  processed: number;
  stopped: boolean;
}

export class ArmorerCoreServer {
  readonly storage: ArmorerCoreStorage;
  readonly processor: ArmorerTaskProcessor;
  readonly pollIntervalMs: number;
  private readonly logger: Pick<Console, "log" | "error">;

  constructor(options: CoreServerOptions = {}) {
    this.storage = options.storage ?? new ArmorerCoreStorage();
    this.processor = new ArmorerTaskProcessor(this.storage);
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.logger = options.logger ?? console;
  }

  async run(options: Omit<CoreServerOptions, "storage" | "pollIntervalMs" | "logger"> = {}): Promise<CoreServerSummary> {
    await this.storage.ensureDirs();
    let iterations = 0;
    let processed = 0;
    const maxIterations = options.once ? 1 : options.maxIterations;
    this.logger.log(
      JSON.stringify({
        level: "info",
        component: "armorer-ts-core",
        event: "started",
        config_dir: this.storage.paths.configDir,
        poll_interval_ms: this.pollIntervalMs
      })
    );
    while (!options.abortSignal?.aborted) {
      iterations += 1;
      const results = await this.processor.processAllInboxTasks();
      processed += results.length;
      for (const result of results) this.logProcessed(result);
      if (maxIterations && iterations >= maxIterations) break;
      await sleep(this.pollIntervalMs, undefined, { signal: options.abortSignal }).catch((error) => {
        if (error?.name !== "AbortError") throw error;
      });
    }
    const summary = { iterations, processed, stopped: true };
    this.logger.log(
      JSON.stringify({
        level: "info",
        component: "armorer-ts-core",
        event: "stopped",
        ...summary
      })
    );
    return summary;
  }

  private logProcessed(result: ProcessTaskResult): void {
    this.logger.log(
      JSON.stringify({
        level: "info",
        component: "armorer-ts-core",
        event: "task_processed",
        task_id: result.task.id,
        source: result.task.source,
        status: result.response.status || "ok",
        message: result.response.message
      })
    );
  }
}
