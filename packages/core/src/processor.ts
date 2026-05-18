import { normalizeOutboxResponse, type ArmorerTask, type CoreResponse } from "@armorer/shared";

import { routeDeterministicCorePrompt, toJsonValue, unsupportedDeterministicPromptResponse } from "./deterministic-tools.js";
import { inspectWithExternalArmorerGuard, type GuardInspectOptions } from "./guard.js";
import { loadTaskSecurityConfig, verifyTaskSignature, type TaskSecurityConfig } from "./security.js";
import { ArmorerCoreStorage } from "./storage.js";

export interface ProcessTaskResult {
  task: ArmorerTask;
  response: CoreResponse;
  processed: boolean;
}

export interface TaskProcessorOptions {
  security?: TaskSecurityConfig;
  guard?: GuardInspectOptions & {
    enabled?: boolean;
    blockRemoteInput?: boolean;
    remoteSources?: string[];
  };
}

export class ArmorerTaskProcessor {
  private readonly securityConfig: TaskSecurityConfig;
  private readonly guardConfig?: TaskProcessorOptions["guard"];

  constructor(
    private readonly storage = new ArmorerCoreStorage(),
    options: TaskSecurityConfig | TaskProcessorOptions = {}
  ) {
    if ("security" in options || "guard" in options) {
      this.securityConfig = options.security ?? loadTaskSecurityConfig(storage.paths.configDir);
      this.guardConfig = options.guard ?? loadDefaultGuardConfig();
    } else {
      this.securityConfig = Object.keys(options).length ? (options as TaskSecurityConfig) : loadTaskSecurityConfig(storage.paths.configDir);
      this.guardConfig = loadDefaultGuardConfig();
    }
  }

  async processNextInboxTask(): Promise<ProcessTaskResult | null> {
    const tasks = await this.storage.listInboxTasks();
    if (!tasks.length) return null;
    return this.processTask(tasks[0].task);
  }

  async processAllInboxTasks(limit = 20): Promise<ProcessTaskResult[]> {
    const results: ProcessTaskResult[] = [];
    for (let i = 0; i < limit; i += 1) {
      const result = await this.processNextInboxTask();
      if (!result) break;
      results.push(result);
    }
    return results;
  }

  async processTask(task: ArmorerTask): Promise<ProcessTaskResult> {
    await this.storage.writeStatus(task.id, "Processing with TypeScript Core migration shim");
    const security = verifyTaskSignature(task, this.securityConfig);
    if (!security.ok) {
      const response = { message: "Request rejected by security policy (signature verification failed).", status: "rejected" };
      const outbox = await this.storage.writeOutbox(task.id, response);
      await this.storage.removeInboxTask(task.id);
      return { task, response: normalizeOutboxResponse(outbox), processed: true };
    }
    const inputGuard = await this.inspectInput(task);
    if (inputGuard) {
      const outbox = await this.storage.writeOutbox(task.id, inputGuard);
      await this.storage.removeInboxTask(task.id);
      return { task, response: normalizeOutboxResponse(outbox), processed: true };
    }
    const routed = await this.routeTask(task);
    const response = await this.inspectOutput(task, routed);
    const outbox = await this.storage.writeOutbox(task.id, response);
    await this.storage.removeInboxTask(task.id);
    return {
      task,
      response: normalizeOutboxResponse(outbox),
      processed: true
    };
  }

  private async inspectInput(task: ArmorerTask): Promise<CoreResponse | null> {
    if (!this.guardConfig?.enabled) return null;
    try {
      const inspection = await inspectWithExternalArmorerGuard(task.prompt, {
        ...this.guardConfig,
        context: {
          source: task.source,
          metadata: task.metadata,
          direction: "input"
        }
      });
      const remoteSources = new Set(this.guardConfig.remoteSources ?? ["telegram", "signal", "api"]);
      const shouldBlock = (this.guardConfig.blockRemoteInput ?? true) && remoteSources.has(String(task.source).toLowerCase());
      if (inspection.suspicious && shouldBlock) {
        return {
          message: "Request rejected by security policy (guard inspection failed).",
          status: "rejected",
          data: {
            reasons: toJsonValue(inspection.reasons),
            confidence: inspection.confidence
          }
        };
      }
      if (inspection.sanitized_text && inspection.sanitized_text !== task.prompt) {
        task.prompt = inspection.sanitized_text;
      }
    } catch (error) {
      return {
        message: "Request rejected by security policy (guard unavailable).",
        status: "rejected"
      };
    }
    return null;
  }

  private async inspectOutput(task: ArmorerTask, response: CoreResponse): Promise<CoreResponse> {
    if (!this.guardConfig?.enabled) return response;
    try {
      const inspection = await inspectWithExternalArmorerGuard(response.message, {
        ...this.guardConfig,
        context: {
          source: task.source,
          metadata: task.metadata,
          direction: "output"
        }
      });
      return {
        ...response,
        message: inspection.sanitized_text || response.message
      };
    } catch {
      return {
        message: "Request rejected by security policy (guard unavailable).",
        status: "rejected"
      };
    }
  }

  private async routeTask(task: ArmorerTask): Promise<CoreResponse> {
    const response = await routeDeterministicCorePrompt(task.prompt, this.storage, {
      unsupportedResponse: unsupportedDeterministicPromptResponse()
    });
    return response ?? unsupportedDeterministicPromptResponse();
  }
}

function loadDefaultGuardConfig(): TaskProcessorOptions["guard"] | undefined {
  const enabled = truthy(process.env.ARMORER_TS_GUARD_ENABLED || "") || Boolean(process.env.ARMORER_GUARD_BIN);
  if (!enabled) return undefined;
  return {
    enabled: true,
    binaryPath: process.env.ARMORER_GUARD_BIN || undefined,
    blockRemoteInput: process.env.ARMORER_TS_GUARD_BLOCK_REMOTE_INPUT
      ? truthy(process.env.ARMORER_TS_GUARD_BLOCK_REMOTE_INPUT)
      : true
  };
}

function truthy(value: string): boolean {
  return ["1", "true", "on", "yes"].includes(String(value || "").trim().toLowerCase());
}
