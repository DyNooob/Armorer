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

export interface AnswerAgentQuestionAction {
  type: "answer_agent_question";
  run_id: string;
  question_id: string;
  message?: string;
  choices?: Array<string | { title: string; value?: string; description?: string }>;
}

export interface ApproveAgentActionAction {
  type: "approve_agent_action";
  run_id: string;
  approval_id: string;
  approval_binding?: string;
  tool_name?: string;
  scope?: string;
  message?: string;
  choices?: Array<string | { title: string; value?: string; description?: string }>;
}

export interface OpenAgentDebugAction {
  type: "open_agent_debug";
  run_id: string;
  message?: string;
}

export interface ConfirmVaultSecretWriteAction {
  type: "confirm_vault_secret_write";
  target_type: "manager_model" | "installed_agent" | "custom" | string;
  pending_secret_id?: string;
  agent_alias?: string;
  provider?: string;
  model?: string;
  env_key?: string;
  custom_key?: string;
  service?: string;
  message?: string;
  choices?: Array<string | { title: string; value?: string; description?: string }>;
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
  | AnswerAgentQuestionAction
  | ApproveAgentActionAction
  | OpenAgentDebugAction
  | ConfirmVaultSecretWriteAction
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
  | "waiting_permission"
  | "monitoring_job"
  | "repairing"
  | "verifying"
  | "waiting_input"
  | "waiting_for_user"
  | "completed"
  | "failed"
  | "needs_attention"
  | "cancelled"
  | string;

export const TERMINAL_AGENT_RUN_STATUSES: readonly AgentRunStatus[] = [
  "completed",
  "failed",
  "cancelled",
  "waiting_input",
  "waiting_for_user",
  "waiting_permission",
  "needs_attention"
];

export function isTerminalAgentRunStatus(status: unknown): boolean {
  return TERMINAL_AGENT_RUN_STATUSES.includes(String(status || "").toLowerCase());
}

export type AgentRunEventCategory =
  | "activity"
  | "assistant_text"
  | "thinking"
  | "tool"
  | "tool_start"
  | "tool_result"
  | "tool_failed"
  | "terminal_command"
  | "terminal_result"
  | "browser_activity"
  | "browser_result"
  | "browser_verification"
  | "permission"
  | "question"
  | "job"
  | "job_linked"
  | "job_progress"
  | "diagnosis"
  | "repair"
  | "repair_evidence"
  | "repair_attempt"
  | "verification"
  | "status_change"
  | "final"
  | "debug"
  | string;

export type AgentIntentName =
  | "chat"
  | "status"
  | "install"
  | "setup"
  | "run"
  | "diagnose"
  | "repair"
  | "configure_channel"
  | "verify"
  | "implement"
  | "unknown";

export type AgentIntentMode = "quick" | "operator" | "diagnostic" | "deep" | "background-review";
export type AgentIntentReasoningEffort = "low" | "medium" | "high";
export type AgentExpectedDuration = "instant" | "short" | "long" | "waiting_user";

export interface AgentIntent {
  intent: AgentIntentName;
  target?: JsonObject;
  mode: AgentIntentMode;
  reasoning_effort: AgentIntentReasoningEffort;
  allowed_tool_profile: AgentIntentMode;
  requires_user_input: boolean;
  expected_duration: AgentExpectedDuration;
  reason: string;
}

export interface AgentPolicyDecision {
  action: "allow" | "ask" | "deny";
  reason: string;
  scope: string;
  approval_id?: string;
  approval_binding?: string;
  risk_class?: string;
}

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
