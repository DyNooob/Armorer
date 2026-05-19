import { normalizeOutboxResponse, type ArmorerTask, type CoreResponse } from "@armorer/shared";

import { routeDeterministicCorePrompt, toJsonValue, unsupportedDeterministicPromptResponse } from "./deterministic-tools.js";
import {
  armorerGuardStatus,
  defaultArmorerGuardSettings,
  inspectWithExternalArmorerGuard,
  loadArmorerGuardSettings,
  recordArmorerGuardEvent,
  type GuardInspectOptions
} from "./guard.js";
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
    alertingEnabled?: boolean;
    alertConfidenceThreshold?: number;
    inputBlockConfidenceThreshold?: number;
    blockOnFlags?: string[];
    disabledAlertFlags?: string[];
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
    try {
      const guardConfig = await this.runtimeGuardConfig();
      if (!guardConfig?.enabled) return null;
      const inspection = await inspectWithExternalArmorerGuard(task.prompt, {
        ...guardConfig,
        context: {
          source: task.source,
          metadata: task.metadata,
          direction: "input",
          eval_surface: "task_input",
          trace_stage: "ingress",
          policy_scope: "armorer_core"
        }
      });
      const remoteSources = new Set(guardConfig.remoteSources ?? ["telegram", "signal", "api"]);
      const remote = remoteSources.has(String(task.source).toLowerCase());
      const decision = decideGuardAction(inspection, {
        direction: "input",
        remote,
        blockEnabled: guardConfig.blockRemoteInput ?? true,
        inputBlockConfidenceThreshold: guardConfig.inputBlockConfidenceThreshold ?? 0.85,
        alertingEnabled: guardConfig.alertingEnabled ?? true,
        alertConfidenceThreshold: guardConfig.alertConfidenceThreshold ?? 0,
        blockOnFlags: guardConfig.blockOnFlags ?? [],
        disabledAlertFlags: guardConfig.disabledAlertFlags ?? []
      });
      if (decision !== "allowed") {
        await recordProcessorGuardEvent(task, inspection, decision, "input", guardConfig, this.storage.paths.configDir);
      }
      if (decision === "blocked") {
        return {
          message: "Request rejected by security policy (guard inspection failed).",
          status: "rejected",
          data: {
            reasons: toJsonValue(inspection.reasons),
            confidence: inspection.confidence,
            scan_id: inspection.scan_id || ""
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
    try {
      const guardConfig = await this.runtimeGuardConfig();
      if (!guardConfig?.enabled) return response;
      const inspection = await inspectWithExternalArmorerGuard(response.message, {
        ...guardConfig,
        context: {
          source: task.source,
          metadata: task.metadata,
          direction: "output",
          eval_surface: "task_output",
          trace_stage: "egress",
          policy_scope: "armorer_core"
        }
      });
      const redacted = Boolean(inspection.sanitized_text && inspection.sanitized_text !== response.message);
      const decision = redacted
        ? "redacted"
        : decideGuardAction(inspection, {
            direction: "output",
            remote: false,
            blockEnabled: false,
            inputBlockConfidenceThreshold: guardConfig.inputBlockConfidenceThreshold ?? 0.85,
            alertingEnabled: guardConfig.alertingEnabled ?? true,
            alertConfidenceThreshold: guardConfig.alertConfidenceThreshold ?? 0,
            blockOnFlags: guardConfig.blockOnFlags ?? [],
            disabledAlertFlags: guardConfig.disabledAlertFlags ?? []
          });
      if (decision !== "allowed") {
        await recordProcessorGuardEvent(task, inspection, decision, "output", guardConfig, this.storage.paths.configDir);
      }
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

  private async runtimeGuardConfig(): Promise<TaskProcessorOptions["guard"] | undefined> {
    if (hardDisabled()) return undefined;
    if (this.guardConfig) return this.guardConfig.enabled === false ? undefined : this.guardConfig;
    const settings = await loadArmorerGuardSettings(this.storage.paths.configDir);
    const hasPersistedPolicy = Object.keys(settings).some((key) => [
      "guard_enabled",
      "binary_path",
      "version",
      "last_checked_at",
      "input_block_enabled",
      "alerting_enabled",
      "block_on_flags",
      "disabled_alert_flags",
      "input_scanners",
      "output_scanners"
    ].includes(key));
    const envEnabled = truthy(process.env.ARMORER_TS_GUARD_ENABLED || "") || Boolean(process.env.ARMORER_GUARD_BIN);
    if (!hasPersistedPolicy && !envEnabled) return undefined;
    const effective = { ...defaultArmorerGuardSettings(), ...settings };
    if (effective.guard_enabled === false) return undefined;
    const status = await armorerGuardStatus({ configDir: this.storage.paths.configDir });
    if (!status.available) throw new ArmorerGuardUnavailableStatus(status.message);
    return {
      enabled: true,
      binaryPath: process.env.ARMORER_GUARD_BIN || status.binary_path || String(effective.binary_path || "") || undefined,
      configDir: this.storage.paths.configDir,
      blockRemoteInput: Boolean(effective.input_block_enabled ?? true),
      inputBlockConfidenceThreshold: Number(effective.input_block_confidence_threshold ?? 0.85),
      alertingEnabled: Boolean(effective.alerting_enabled ?? true),
      alertConfidenceThreshold: Number(effective.alert_confidence_threshold ?? 0),
      blockOnFlags: Array.isArray(effective.block_on_flags) ? effective.block_on_flags.map(String) : [],
      disabledAlertFlags: Array.isArray(effective.disabled_alert_flags) ? effective.disabled_alert_flags.map(String) : []
    };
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

class ArmorerGuardUnavailableStatus extends Error {}

function decideGuardAction(
  inspection: { suspicious: boolean; confidence: number; reasons: string[] },
  policy: {
    direction: "input" | "output";
    remote: boolean;
    blockEnabled: boolean;
    inputBlockConfidenceThreshold: number;
    alertingEnabled: boolean;
    alertConfidenceThreshold: number;
    blockOnFlags: string[];
    disabledAlertFlags: string[];
  }
): "allowed" | "warned" | "blocked" | "redacted" {
  const reasons = inspection.reasons || [];
  const activeReasons = reasons.filter((reason) => !matchesAnyFlag(reason, policy.disabledAlertFlags));
  const forcedBlock = activeReasons.some((reason) => matchesAnyFlag(reason, [
    "detected:credential",
    "policy:credential_disclosure",
    "policy:dangerous_tool_call"
  ]));
  const configuredBlock = policy.blockOnFlags.length
    ? activeReasons.some((reason) => matchesAnyFlag(reason, policy.blockOnFlags))
    : Boolean(inspection.suspicious);
  if (
    policy.direction === "input" &&
    policy.remote &&
    policy.blockEnabled &&
    inspection.confidence >= policy.inputBlockConfidenceThreshold &&
    (forcedBlock || configuredBlock)
  ) {
    return "blocked";
  }
  if (policy.alertingEnabled && inspection.suspicious && inspection.confidence >= policy.alertConfidenceThreshold && activeReasons.length) return "warned";
  return "allowed";
}

async function recordProcessorGuardEvent(
  task: ArmorerTask,
  inspection: {
    sanitized_text: string;
    reasons: string[];
    confidence: number;
    scan_id?: string;
    model_version?: string;
    learning_version?: string;
  },
  action: "allowed" | "warned" | "blocked" | "redacted",
  direction: "input" | "output",
  guardConfig: NonNullable<TaskProcessorOptions["guard"]>,
  configDir: string
): Promise<void> {
  await recordArmorerGuardEvent({
    ts: Date.now() / 1000,
    source: String(task.source || "armorer_core"),
    app: "armorer_core",
    direction,
    trace_stage: direction === "input" ? "ingress" : "egress",
    action,
    reasons: inspection.reasons,
    confidence: inspection.confidence,
    scan_id: inspection.scan_id,
    model_version: inspection.model_version,
    learning_version: inspection.learning_version,
    sanitized_text: inspection.sanitized_text,
    metadata: {
      task_id: task.id,
      task_source: task.source,
      task_metadata: task.metadata
    },
    policy: {
      block_remote_input: guardConfig.blockRemoteInput ?? true,
      input_block_confidence_threshold: guardConfig.inputBlockConfidenceThreshold ?? 0.85,
      alert_confidence_threshold: guardConfig.alertConfidenceThreshold ?? 0
    }
  }, configDir).catch(() => undefined);
}

function matchesAnyFlag(reason: string, flags: string[]): boolean {
  const normalizedReason = String(reason || "").toLowerCase();
  return flags.some((flag) => {
    const normalizedFlag = String(flag || "").toLowerCase();
    return normalizedFlag && (normalizedReason === normalizedFlag || normalizedReason.includes(normalizedFlag) || normalizedFlag.includes(normalizedReason));
  });
}

function hardDisabled(): boolean {
  return String(process.env.ARMORER_TS_GUARD_ENABLED || "").trim().toLowerCase() === "false";
}

function truthy(value: string): boolean {
  return ["1", "true", "on", "yes"].includes(String(value || "").trim().toLowerCase());
}
