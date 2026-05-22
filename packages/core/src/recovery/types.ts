import type { JobRecord } from "@armorer/shared";

import type { ArmorerCoreStorage } from "../storage.js";

export type JsonRecord = Record<string, unknown>;

export type FailureClass =
  | "native_module_node_mismatch"
  | "subagent_socket_unreachable"
  | "provider_addon_dependency_failed"
  | string;

export type RecoveryPhase =
  | "detected"
  | "classified"
  | "rescue"
  | "acting"
  | "verifying"
  | "succeeded"
  | "failed"
  | "skipped"
  | "escalated";

export interface FailureSignal {
  runId: string;
  subagent: string;
  alias?: string;
  source?: string;
  message?: string;
  stderr?: string;
  stdout?: string;
  recentOutput?: string[];
  exitCode?: number | null;
  errno?: string;
  syscall?: string;
  cwd?: string;
  installPath?: string;
  jobId?: string;
  jobType?: string;
  guardReasons?: string[];
  metadata?: JsonRecord;
  ts?: number;
}

export interface RecoveryEvent {
  id: string;
  run_id: string;
  ts: number;
  phase: RecoveryPhase;
  status: "observed" | "running" | "success" | "failed" | "skipped" | "escalated";
  subagent: string;
  alias: string;
  failure_class?: FailureClass;
  strategy_id?: string;
  message: string;
  details?: JsonRecord;
}

export interface RescueProposal {
  classification: FailureClass;
  confidence: number;
  strategy_id: string;
  arguments: JsonRecord;
  rationale_redacted: string;
  proposal_id?: string;
  provider?: string;
  model?: string;
}

export interface RecoveryStrategyResult {
  ok: boolean;
  message: string;
  data?: JsonRecord;
}

export interface RecoveryContext {
  storage: ArmorerCoreStorage;
  configDir: string;
  signal: FailureSignal;
  failureClass: FailureClass;
  dryRun: boolean;
  proposal?: RescueProposal;
  emit(event: Omit<RecoveryEvent, "id" | "run_id" | "ts" | "subagent" | "alias">): Promise<RecoveryEvent>;
}

export interface RecoveryStrategy {
  id: string;
  failureClass: FailureClass;
  maxAttempts: number;
  cooldownMs?: number;
  subagents?: string[];
  repair(context: RecoveryContext): Promise<RecoveryStrategyResult>;
}

export interface RecoveryResult {
  recovered: boolean;
  rethrow: boolean;
  reason?: string;
  failureClass?: FailureClass;
  strategyId?: string;
  events: RecoveryEvent[];
  rescue?: RescueProposal;
}

export interface RecoveryOrchestrator {
  interceptFailure(signal: FailureSignal): Promise<RecoveryResult>;
  events(runId: string): RecoveryEvent[];
  subscribe(runId: string, listener: (event: RecoveryEvent) => void): () => void;
}

export interface RecoveryOrchestratorOptions {
  storage?: ArmorerCoreStorage;
  configDir?: string;
  strategies?: RecoveryStrategy[];
}

export type RecoverySignalSource = unknown;
