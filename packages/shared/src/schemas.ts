export const ARMORER_CONTRACT_VERSION = 1;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export type TaskSource = "cli" | "ui" | "telegram" | "signal" | "api" | string;

export interface ArmorerTask {
  id: string;
  prompt: string;
  source: TaskSource;
  timestamp: number;
  metadata: JsonObject;
  signature?: string;
}

export interface TrackJobAction {
  type: "track_job";
  job_id: string;
  message?: string;
}

export interface TrackAgentRunAction {
  type: "track_agent_run";
  run_id: string;
  message?: string;
}

export interface SelectAction {
  type: "select";
  prompt?: string;
  choices: Array<string | { title: string; value?: string; description?: string }>;
}

export interface TextInputAction {
  type: "text_input";
  prompt?: string;
  sensitive?: boolean;
}

export interface ConfirmAction {
  type: "confirm";
  prompt?: string;
  message?: string;
}

export interface SecretInputAction {
  type: "secret_input";
  prompt?: string;
  message?: string;
  sensitive: true;
}

export interface SetupReviewAction {
  type: "setup_review";
  prompt?: string;
  message?: string;
  summary?: string;
  items?: Array<{ label?: string; value?: string; status?: string }>;
}

export interface InteractiveCommandAction {
  type: "interactive_command";
  command: string;
  cwd?: string;
  sensitive?: boolean;
}

export type UiAction =
  | TrackJobAction
  | TrackAgentRunAction
  | SelectAction
  | TextInputAction
  | ConfirmAction
  | SecretInputAction
  | SetupReviewAction
  | InteractiveCommandAction
  | JsonObject;

export interface CoreResponse {
  message: string;
  ui_action?: UiAction;
  status?: string;
  data?: JsonValue;
}

export interface OutboxEnvelope {
  id: string;
  response: string | CoreResponse;
  timestamp: number;
}

export type JobStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "stale" | string;

export type AgentRunStatus =
  | "queued"
  | "running"
  | "monitoring_job"
  | "repairing"
  | "waiting_input"
  | "waiting_for_user"
  | "completed"
  | "failed"
  | "cancelled"
  | string;

export const TERMINAL_AGENT_RUN_STATUSES: readonly AgentRunStatus[] = [
  "completed",
  "failed",
  "cancelled",
  "waiting_input",
  "waiting_for_user"
];

export function isTerminalAgentRunStatus(status: unknown): boolean {
  return TERMINAL_AGENT_RUN_STATUSES.includes(String(status || "").toLowerCase());
}

export type AgentRunEventCategory =
  | "assistant_text"
  | "thinking"
  | "tool_start"
  | "tool_result"
  | "job_linked"
  | "job_progress"
  | "diagnosis"
  | "repair_attempt"
  | "verification"
  | "status_change"
  | "final"
  | string;

export interface AgentRunRecord {
  run_id: string;
  surface: string;
  session_id: string;
  prompt: string;
  status: AgentRunStatus;
  message: string;
  final_message?: string;
  repair_attempts: number;
  metadata?: JsonObject;
  created_at: number;
  updated_at: number;
  completed_at?: number | null;
}

export interface AgentRunEvent {
  id: number;
  run_id: string;
  category: AgentRunEventCategory;
  message: string;
  payload?: JsonValue;
  created_at: number;
}

export interface AgentRunJobLink {
  run_id: string;
  job_id: string;
  job_type?: string;
  agent?: string;
  status?: string;
  created_at: number;
  updated_at: number;
}

export interface JobRecord {
  job_id: string;
  type: string;
  status: JobStatus;
  phase: string;
  message: string;
  command?: string;
  cwd?: string;
  started_at: number;
  updated_at?: number;
  heartbeat_at?: number;
  recent_output: string[];
  worker_pid?: number | null;
  returncode?: number | null;
  result?: JsonValue;
  observability_parent?: {
    parent_trace_id?: string;
    parent_span_id?: string;
    initiator?: string;
    initiator_session_id?: string;
  };
}

export type VaultProvider = "legacy" | "armorer" | string;

export interface AppRegistryEntry {
  name: string;
  install_path: string;
  agent_id?: string;
  installed_at?: number | null;
  install_type?: string;
  version?: string;
  description?: string;
  run_preference?: string | null;
  run_options_cache?: JsonObject[] | null;
  config_files?: Record<string, string>;
  injected_keys?: string[];
  injected_skills?: string[];
  capabilities?: string[];
  monitor_targets?: string[];
  monitoring_mode?: "file" | "otel" | "hybrid" | string;
  run_commands?: JsonObject[];
  app_config_state?: JsonObject;
  managed_files?: string[];
  channels_enabled?: string[];
  skills_enabled?: string[];
  schema_version?: number;
  vault_provider?: VaultProvider;
  credential_refs?: Record<string, string>;
  armorer_vault?: JsonObject;
  guard?: JsonObject;
}

export type AppRegistryFile = Record<string, AppRegistryEntry>;

export interface TrainingTracePointer {
  raw_path: string;
  trajectory_export: string;
  sft_export: string;
}
