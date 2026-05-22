import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { JobRecord, JsonValue } from "@armorer/shared";

import { sanitizeJsonForDisplay, sanitizeTextForDisplay } from "../redaction.js";
import { ArmorerCoreStorage, resolveArmorerConfigDir, writeJsonAtomic } from "../storage.js";
import { classifyFailure, isGuardPolicySignal } from "./classifier.js";
import { listRecoveryEvents, recordRecoveryEvent } from "./event-log.js";
import { requestRescueProposal } from "./rescue-provider.js";
import { BUILT_IN_STRATEGIES } from "./strategies/index.js";
import type {
  FailureSignal,
  RecoveryEvent,
  RecoveryOrchestrator,
  RecoveryOrchestratorOptions,
  RecoveryResult,
  RecoveryStrategy,
  RecoveryStrategyResult,
  RecoverySignalSource,
  RescueProposal
} from "./types.js";

const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_OPEN_MS = 30 * 60 * 1000;

const orchestrators = new Map<string, RecoveryOrchestratorImpl>();

type Listener = (event: RecoveryEvent) => void;

interface CircuitRecord {
  failures: number[];
  open_until?: number;
}

type CircuitState = Record<string, CircuitRecord>;

export function getRecoveryOrchestrator(options: RecoveryOrchestratorOptions = {}): RecoveryOrchestrator {
  const configDir = resolveArmorerConfigDir(options.configDir || options.storage?.paths.configDir);
  const key = configDir;
  const existing = orchestrators.get(key);
  if (existing) return existing;
  const next = new RecoveryOrchestratorImpl({
    storage: options.storage || new ArmorerCoreStorage({ configDir }),
    configDir,
    strategies: options.strategies
  });
  orchestrators.set(key, next);
  return next;
}

export async function runWithRecovery<T>(
  orchestrator: RecoveryOrchestrator,
  runId: string,
  subagent: string,
  operation: () => Promise<T>,
  signalDefaults: Partial<FailureSignal> = {}
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const signal = failureSignalFromSource(error, {
      ...signalDefaults,
      runId,
      subagent,
      alias: signalDefaults.alias || subagent,
      source: signalDefaults.source || "operation"
    });
    const result = await orchestrator.interceptFailure(signal);
    if (!result.recovered) throw error;
    return operation();
  }
}

export function failureSignalFromSource(source: RecoverySignalSource, defaults: Partial<FailureSignal> = {}): FailureSignal {
  const runId = String(defaults.runId || `recovery-${Date.now().toString(36)}`);
  const subagent = String(defaults.subagent || "unknown");
  if (isFailureSignal(source)) {
    return {
      ...source,
      ...defaults,
      runId: source.runId || runId,
      subagent: source.subagent || subagent,
      alias: source.alias || defaults.alias || source.subagent || subagent,
      ts: source.ts || Date.now() / 1000
    };
  }
  if (isJobRecord(source)) {
    const result = source.result && typeof source.result === "object" && !Array.isArray(source.result) ? source.result as Record<string, unknown> : {};
    return {
      runId,
      subagent,
      alias: defaults.alias || subagent,
      source: defaults.source || "job",
      message: source.message,
      recentOutput: source.recent_output || [],
      exitCode: source.returncode ?? null,
      cwd: source.cwd,
      jobId: source.job_id,
      jobType: source.type,
      metadata: jsonRecord({ ...(defaults.metadata || {}), result }),
      ts: Date.now() / 1000
    };
  }
  const message = source instanceof Error ? source.message : String(source || "");
  const metadata = source instanceof Error ? errorMetadata(source) : {};
  return {
    runId,
    subagent,
    alias: defaults.alias || subagent,
    source: defaults.source || "error",
    message: defaults.message || message,
    stderr: defaults.stderr,
    stdout: defaults.stdout,
    recentOutput: defaults.recentOutput || [],
    exitCode: defaults.exitCode,
    errno: defaults.errno || stringProperty(source, "code"),
    syscall: defaults.syscall || stringProperty(source, "syscall"),
    cwd: defaults.cwd,
    installPath: defaults.installPath,
    jobId: defaults.jobId,
    jobType: defaults.jobType,
    guardReasons: defaults.guardReasons,
    metadata: jsonRecord({ ...metadata, ...(defaults.metadata || {}) }),
    ts: Date.now() / 1000
  };
}

export function recoveryEnabled(value = process.env.ARMORER_RECOVERY_ENABLED): boolean {
  return !["0", "false", "off", "no"].includes(String(value ?? "1").trim().toLowerCase());
}

class RecoveryOrchestratorImpl implements RecoveryOrchestrator {
  private readonly storage: ArmorerCoreStorage;
  private readonly configDir: string;
  private readonly strategies: RecoveryStrategy[];
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly memoryEvents = new Map<string, RecoveryEvent[]>();

  constructor(options: Required<Pick<RecoveryOrchestratorOptions, "storage" | "configDir">> & Pick<RecoveryOrchestratorOptions, "strategies">) {
    this.storage = options.storage;
    this.configDir = options.configDir;
    this.strategies = options.strategies || BUILT_IN_STRATEGIES;
  }

  async interceptFailure(input: FailureSignal): Promise<RecoveryResult> {
    const signal = normalizeSignal(input);
    if (!recoveryEnabled()) {
      return { recovered: false, rethrow: true, reason: "disabled", events: [] };
    }
    const scopedEvents: RecoveryEvent[] = [];
    const emit = async (event: Omit<RecoveryEvent, "id" | "run_id" | "ts" | "subagent" | "alias">) => {
      const row = await this.emit(signal, event);
      scopedEvents.push(row);
      return row;
    };
    await emit({
      phase: "detected",
      status: "observed",
      message: `Detected ${signal.subagent} failure.`,
      details: redactedSignalDetails(signal)
    });
    if (isGuardPolicySignal(signal)) {
      await emit({
        phase: "skipped",
        status: "skipped",
        message: "Recovery skipped because Guard policy reasons take precedence.",
        details: { reasons: signal.guardReasons || [] }
      });
      return { recovered: false, rethrow: true, reason: "guard_policy", events: scopedEvents };
    }

    let failureClass = classifyFailure(signal);
    let rescue: RescueProposal | undefined;
    let strategy: RecoveryStrategy | undefined;
    if (failureClass) {
      await emit({ phase: "classified", status: "observed", failure_class: failureClass, message: `Classified failure as ${failureClass}.` });
      strategy = this.strategyForClass(failureClass, signal.subagent);
      if (!strategy) {
        await emit({
          phase: "rescue",
          status: "running",
          failure_class: failureClass,
          message: `No deterministic strategy supports ${failureClass} for ${signal.subagent}; asking rescue provider for a registered alternative.`
        });
        rescue = await this.askRescue(signal, [], emit);
        if (rescue) {
          failureClass = rescue.classification;
          strategy = this.strategyById(rescue.strategy_id, signal.subagent);
        }
      }
    } else {
      rescue = await this.askRescue(signal, [], emit);
      if (rescue) {
        failureClass = rescue.classification;
        strategy = this.strategyById(rescue.strategy_id, signal.subagent);
      }
    }
    if (!failureClass || !strategy) {
      await emit({
        phase: "escalated",
        status: "escalated",
        failure_class: failureClass || undefined,
        strategy_id: rescue?.strategy_id,
        message: strategy ? "No failure class was available." : "No registered recovery strategy matched this failure."
      });
      return { recovered: false, rethrow: true, reason: "no_strategy", failureClass: failureClass || undefined, strategyId: rescue?.strategy_id, events: scopedEvents, rescue };
    }

    const open = await this.openCircuit(strategy.id, signal.subagent);
    if (open) {
      await emit({
        phase: "escalated",
        status: "escalated",
        failure_class: failureClass,
        strategy_id: strategy.id,
        message: `Circuit breaker is open for ${strategy.id}; asking rescue provider for an alternative.`,
        details: { open_until: open.open_until }
      });
      const alternative = await this.askRescue(signal, [strategy.id], emit);
      if (!alternative) return { recovered: false, rethrow: true, reason: "circuit_open", failureClass, strategyId: strategy.id, events: scopedEvents };
      const proposed = this.strategyById(alternative.strategy_id, signal.subagent);
      if (!proposed || proposed.id === strategy.id) {
        await emit({
          phase: "escalated",
          status: "escalated",
          failure_class: alternative.classification,
          strategy_id: alternative.strategy_id,
          message: "Rescue provider did not propose a usable alternative strategy.",
          details: { reason: proposed ? "same_strategy_open" : "unknown_strategy" }
        });
        return { recovered: false, rethrow: true, reason: proposed ? "circuit_open" : "unknown_strategy", failureClass, strategyId: alternative.strategy_id, events: scopedEvents, rescue: alternative };
      }
      rescue = alternative;
      failureClass = alternative.classification;
      strategy = proposed;
    }
    const cooldownUntil = await this.cooldownUntil(strategy.id, signal.subagent, strategy.cooldownMs || 0);
    if (cooldownUntil) {
      await emit({
        phase: "skipped",
        status: "skipped",
        failure_class: failureClass,
        strategy_id: strategy.id,
        message: `Recovery strategy ${strategy.id} is cooling down after a recent failed attempt.`,
        details: { cooldown_until: cooldownUntil }
      });
      return { recovered: false, rethrow: true, reason: "cooldown", failureClass, strategyId: strategy.id, events: scopedEvents, rescue };
    }

    const dryRun = recoveryDryRun();
    for (let attempt = 1; attempt <= Math.max(1, strategy.maxAttempts); attempt++) {
      await emit({
        phase: "acting",
        status: dryRun ? "skipped" : "running",
        failure_class: failureClass,
        strategy_id: strategy.id,
        message: `${dryRun ? "Dry run for" : "Running"} recovery strategy ${strategy.id} (attempt ${attempt}/${strategy.maxAttempts}).`,
        details: { attempt, dry_run: dryRun }
      });
      const result = await strategy.repair({
        storage: this.storage,
        configDir: this.configDir,
        signal,
        failureClass,
        dryRun,
        proposal: rescue,
        emit
      }).catch((error): RecoveryStrategyResult => ({
        ok: false,
        message: error instanceof Error ? error.message : String(error)
      }));
      if (result.ok) {
        await this.clearCircuit(strategy.id, signal.subagent);
        await emit({
          phase: "succeeded",
          status: "success",
          failure_class: failureClass,
          strategy_id: strategy.id,
          message: result.message,
          details: result.data || {}
        });
        return { recovered: true, rethrow: false, failureClass, strategyId: strategy.id, events: scopedEvents, rescue };
      }
      await this.recordCircuitFailure(strategy.id, signal.subagent);
      await emit({
        phase: "failed",
        status: "failed",
        failure_class: failureClass,
        strategy_id: strategy.id,
        message: result.message,
        details: result.data || { attempt }
      });
    }
    return { recovered: false, rethrow: true, reason: "strategy_failed", failureClass, strategyId: strategy.id, events: scopedEvents, rescue };
  }

  events(runId: string): RecoveryEvent[] {
    const inMemory = this.memoryEvents.get(runId) || [];
    return [...inMemory].sort((a, b) => Number(a.ts || 0) - Number(b.ts || 0));
  }

  subscribe(runId: string, listener: Listener): () => void {
    const key = String(runId || "").trim();
    const listeners = this.listeners.get(key) || new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(key);
    };
  }

  private async emit(signal: FailureSignal, event: Omit<RecoveryEvent, "id" | "run_id" | "ts" | "subagent" | "alias">): Promise<RecoveryEvent> {
    const row = await recordRecoveryEvent({
      ...event,
      run_id: signal.runId,
      subagent: signal.subagent,
      alias: signal.alias || signal.subagent
    }, this.configDir);
    const current = this.memoryEvents.get(signal.runId) || [];
    this.memoryEvents.set(signal.runId, [...current, row].slice(-200));
    for (const listener of this.listeners.get(signal.runId) || []) {
      try {
        listener(row);
      } catch {
        // Ignore disconnected listeners.
      }
    }
    return row;
  }

  private strategyForClass(failureClass: string, subagent: string): RecoveryStrategy | undefined {
    return this.strategies.find((strategy) => strategy.failureClass === failureClass && strategySupports(strategy, subagent));
  }

  private strategyById(strategyId: string, subagent: string): RecoveryStrategy | undefined {
    return this.strategies.find((strategy) => strategy.id === strategyId && strategySupports(strategy, subagent));
  }

  private async askRescue(
    signal: FailureSignal,
    blockedStrategyIds: string[],
    emit: (event: Omit<RecoveryEvent, "id" | "run_id" | "ts" | "subagent" | "alias">) => Promise<RecoveryEvent>
  ): Promise<RescueProposal | undefined> {
    await emit({
      phase: "rescue",
      status: "running",
      message: "Escalating unknown failure signature to isolated rescue provider.",
      details: { registered_strategy_ids: this.strategies.map((strategy) => strategy.id), blocked_strategy_ids: blockedStrategyIds }
    });
    const proposal = await requestRescueProposal({
      configDir: this.configDir,
      signal,
      strategyIds: this.strategies.map((strategy) => strategy.id),
      blockedStrategyIds
    }).catch(async (error) => {
      await emit({
        phase: "escalated",
        status: "escalated",
        message: `Rescue provider unavailable: ${error instanceof Error ? error.message : String(error)}`
      });
      return null;
    });
    if (!proposal) {
      await emit({
        phase: "escalated",
        status: "escalated",
        message: "No rescue proposal was available for this failure."
      });
      return undefined;
    }
    if (!this.strategies.some((strategy) => strategy.id === proposal.strategy_id)) {
      await emit({
        phase: "escalated",
        status: "escalated",
        failure_class: proposal.classification,
        strategy_id: proposal.strategy_id,
        message: "Rescue provider proposed an unknown strategy.",
        details: { reason: "unknown_strategy", provider: proposal.provider, model: proposal.model, proposal_id: proposal.proposal_id }
      });
      return undefined;
    }
    await emit({
      phase: "rescue",
      status: "observed",
      failure_class: proposal.classification,
      strategy_id: proposal.strategy_id,
      message: "Rescue provider proposed a registered recovery strategy.",
      details: {
        confidence: proposal.confidence,
        rationale_redacted: proposal.rationale_redacted,
        provider: proposal.provider,
        model: proposal.model,
        proposal_id: proposal.proposal_id
      }
    });
    return proposal;
  }

  private async openCircuit(strategyId: string, subagent: string): Promise<CircuitRecord | null> {
    const state = await this.loadCircuit();
    const key = circuitKey(strategyId, subagent);
    const record = state[key];
    const now = Date.now();
    if (record?.open_until && record.open_until > now) return record;
    if (record?.open_until && record.open_until <= now) {
      delete state[key];
      await this.saveCircuit(state);
    }
    return null;
  }

  private async recordCircuitFailure(strategyId: string, subagent: string): Promise<void> {
    const state = await this.loadCircuit();
    const key = circuitKey(strategyId, subagent);
    const now = Date.now();
    const record = state[key] || { failures: [] };
    const failures = [...record.failures, now].filter((ts) => now - ts <= DEFAULT_WINDOW_MS);
    state[key] = {
      failures,
      open_until: failures.length >= 3 ? now + DEFAULT_OPEN_MS : record.open_until
    };
    await this.saveCircuit(state);
  }

  private async cooldownUntil(strategyId: string, subagent: string, cooldownMs: number): Promise<number | null> {
    if (!cooldownMs) return null;
    const state = await this.loadCircuit();
    const failures = state[circuitKey(strategyId, subagent)]?.failures || [];
    const last = failures[failures.length - 1] || 0;
    if (!last) return null;
    const until = last + cooldownMs;
    return until > Date.now() ? until : null;
  }

  private async clearCircuit(strategyId: string, subagent: string): Promise<void> {
    const state = await this.loadCircuit();
    delete state[circuitKey(strategyId, subagent)];
    await this.saveCircuit(state);
  }

  private async loadCircuit(): Promise<CircuitState> {
    const path = circuitPath(this.configDir);
    if (!existsSync(path)) return {};
    try {
      const parsed = JSON.parse(await readFile(path, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as CircuitState : {};
    } catch {
      return {};
    }
  }

  private async saveCircuit(state: CircuitState): Promise<void> {
    await writeJsonAtomic(circuitPath(this.configDir), state);
  }
}

export async function recoveryEventsForRun(runId: string, configDir?: string): Promise<RecoveryEvent[]> {
  return listRecoveryEvents({ configDir, runId, limit: 200 }).then((events) => events.reverse());
}

function normalizeSignal(input: FailureSignal): FailureSignal {
  const subagent = String(input.subagent || input.alias || "unknown").trim() || "unknown";
  return {
    ...input,
    runId: String(input.runId || `recovery-${Date.now().toString(36)}`).trim(),
    subagent,
    alias: String(input.alias || subagent).trim() || subagent,
    message: sanitizeTextForDisplay(input.message || ""),
    stderr: sanitizeTextForDisplay(input.stderr || ""),
    stdout: sanitizeTextForDisplay(input.stdout || ""),
    recentOutput: (input.recentOutput || []).map((line) => sanitizeTextForDisplay(line).slice(-1000)).slice(-80),
    metadata: jsonRecord(input.metadata || {}),
    ts: input.ts || Date.now() / 1000
  };
}

function redactedSignalDetails(signal: FailureSignal): Record<string, unknown> {
  return jsonRecord({
    source: signal.source,
    message: signal.message,
    stderr: signal.stderr,
    recent_output: signal.recentOutput,
    exit_code: signal.exitCode,
    errno: signal.errno,
    syscall: signal.syscall,
    job_id: signal.jobId,
    job_type: signal.jobType,
    cwd: signal.cwd,
    install_path: signal.installPath,
    metadata: signal.metadata
  });
}

function strategySupports(strategy: RecoveryStrategy, subagent: string): boolean {
  return !strategy.subagents?.length || strategy.subagents.includes(String(subagent || "").toLowerCase());
}

function recoveryDryRun(): boolean {
  return ["1", "true", "yes", "on"].includes(String(process.env.ARMORER_RECOVERY_DRY_RUN || "").trim().toLowerCase());
}

function circuitPath(configDir: string): string {
  return join(resolveArmorerConfigDir(configDir), "recovery_circuit.json");
}

function circuitKey(strategyId: string, subagent: string): string {
  return `${strategyId}::${String(subagent || "").toLowerCase()}`;
}

function isFailureSignal(value: unknown): value is FailureSignal {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && "runId" in value && "subagent" in value);
}

function isJobRecord(value: unknown): value is JobRecord {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && "job_id" in value && "recent_output" in value);
}

function errorMetadata(error: Error): Record<string, unknown> {
  return jsonRecord({
    name: error.name,
    stack: error.stack?.split(/\r?\n/).slice(0, 5).join("\n")
  });
}

function stringProperty(value: unknown, key: string): string {
  return value && typeof value === "object" && key in value ? String((value as Record<string, unknown>)[key] || "") : "";
}

function jsonRecord(value: unknown): Record<string, unknown> {
  const json = JSON.parse(JSON.stringify(value ?? {})) as JsonValue;
  const sanitized = sanitizeJsonForDisplay(json);
  return sanitized && typeof sanitized === "object" && !Array.isArray(sanitized) ? sanitized as Record<string, unknown> : {};
}
