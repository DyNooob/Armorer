import type { AgentIntent, AgentIntentMode, AgentIntentName, JsonObject } from "@armorer/shared";

import type { FlueHarnessTurn } from "./index.js";

export type AgentModeName = "quick" | "operator" | "diagnostic" | "research" | "deep" | "background-review";
export type AgentThinkingLevel = "low" | "medium" | "high";

export interface AgentMode {
  mode: AgentModeName;
  thinkingLevel: AgentThinkingLevel;
  role: string;
  toolset: AgentModeName;
  reason: string;
  intent?: AgentIntent;
}

export function selectAgentMode(turn: FlueHarnessTurn, override?: Partial<AgentMode>): AgentMode {
  const metadata = turn.session.metadata || {};
  const requested = String(metadata.agentMode || metadata.agent_mode || "").trim().toLowerCase();
  const base = requested ? fromRequestedMode(requested) : modeFromIntent(routeAgentIntent(turn.prompt, metadata));
  return { ...base, ...override };
}

export function routeAgentIntent(prompt: string, metadata: JsonObject = {}): AgentIntent {
  const text = normalizeText(prompt);
  const tokens = new Set(text.split(" ").filter(Boolean));
  const metadataType = normalizeText(String(metadata.type || ""));
  const target = routeTarget(tokens, text, metadata);
  const explicitMode = normalizeText(String(metadata.agentMode || metadata.agent_mode || ""));
  if (explicitMode) return intentFromMode(explicitMode, "metadata requested agent mode", target);

  const metadataIntent = intentNameFromText(metadataType);
  if (metadataIntent) return intentSpec(metadataIntent, target, `metadata type '${metadataType}' requested ${metadataIntent}`);

  for (const rule of INTENT_RULES) {
    if (rule.matches(tokens, text)) return intentSpec(rule.intent, target, rule.reason);
  }
  if (text.length < 280) return intentSpec("chat", target, "short conversational turn");
  return intentSpec("unknown", target, "no structured intent matched");
}

export function toolNamesForAgentMode(mode: AgentModeName): Set<string> {
  const readOnly = [
    "armorer_core_status",
    "armorer_jobs_list",
    "armorer_jobs_get",
    "armorer_job_diagnose_context",
    "armorer_self_diagnose",
    "armorer_agents_list",
    "armorer_agents_get",
    "armorer_supported_agents",
    "armorer_settings_get",
    "armorer_guard_status",
    "armorer_container_runtime_status",
    "armorer_vault_summary",
    "armorer_vault_runtime",
    "armorer_vault_connections",
    "armorer_channels_summary",
    "armorer_channel_runtime_status",
    "armorer_runtime_events",
    "armorer_observability_summary",
    "armorer_agent_setup_summary",
    "armorer_agent_setup_workflow",
    "armorer_app_runtime_log",
    "armorer_agent_browser_status",
    "armorer_memory_search",
    "armorer_skill_load"
  ];
  const lifecycle = [
    "armorer_install_agent",
    "armorer_run_agent",
    "armorer_stop_agent",
    "armorer_uninstall_agent",
    "armorer_job_wait",
    "armorer_self_repair",
    "armorer_settings_update",
    "armorer_guard_ensure",
    "armorer_vault_ensure",
    "armorer_model_provider_models",
    "armorer_model_verify",
    "armorer_vault_write_secret",
    "armorer_vault_save_model_credential",
    "armorer_vault_delete_model_credential",
    "armorer_vault_upsert_custom_secret",
    "armorer_vault_delete_custom_secret",
    "armorer_vault_connection_test",
    "armorer_vault_connection_grant",
    "armorer_channels_update",
    "armorer_telegram_start_pairing",
    "armorer_telegram_sync",
    "armorer_telegram_unpair",
    "armorer_telegram_setup_sync",
    "armorer_telegram_shortcuts_sync",
    "armorer_observability_sync",
    "armorer_apply_openclaw_setup",
    "armorer_openclaw_save_secret",
    "armorer_openclaw_provider_auth_status",
    "armorer_openclaw_provider_auth_action",
    "armorer_apply_nanoclaw_setup",
    "armorer_nanoclaw_provider_addon",
    "armorer_nanoclaw_telegram_pair",
    "armorer_agent_browser_run",
    "armorer_agent_browser_auth_sync",
    "armorer_rebuild_native_deps"
  ];
  const connectedApps = [
    "armorer_gmail_search",
    "armorer_gmail_read",
    "armorer_gmail_send",
    "armorer_notion_search",
    "armorer_notion_read",
    "armorer_notion_update"
  ];
  const planning = ["armorer_todo_list", "armorer_todo_update"];
  const learning = ["armorer_learning_propose_memory", "armorer_learning_propose_skill"];

  if (mode === "quick") return new Set(readOnly);
  if (mode === "operator") return new Set([...readOnly, ...lifecycle, ...connectedApps, ...planning]);
  if (mode === "diagnostic") return new Set([...readOnly, ...lifecycle, ...planning]);
  if (mode === "research") return new Set([...readOnly, ...connectedApps, ...planning]);
  if (mode === "deep") return new Set([...readOnly, ...lifecycle, ...connectedApps, ...planning]);
  if (mode === "background-review") return new Set(["armorer_memory_search", "armorer_skill_load", ...learning]);
  return new Set(readOnly);
}

function fromRequestedMode(value: string): AgentMode {
  if (value === "background-review" || value === "background_review") {
    return { mode: "background-review", thinkingLevel: "low", role: "background-review", toolset: "background-review", reason: "metadata requested background review mode" };
  }
  if (value === "deep") return { mode: "deep", thinkingLevel: "high", role: "deep-operator", toolset: "deep", reason: "metadata requested deep mode" };
  if (value === "diagnostic") return { mode: "diagnostic", thinkingLevel: "medium", role: "diagnoser", toolset: "diagnostic", reason: "metadata requested diagnostic mode" };
  if (value === "research") return { mode: "research", thinkingLevel: "medium", role: "researcher", toolset: "research", reason: "metadata requested research mode" };
  if (value === "operator") return { mode: "operator", thinkingLevel: "medium", role: "operator", toolset: "operator", reason: "metadata requested operator mode" };
  return { mode: "quick", thinkingLevel: "low", role: "quick-answer", toolset: "quick", reason: "metadata requested quick mode" };
}

function modeFromIntent(intent: AgentIntent): AgentMode {
  if (intent.mode === "background-review") return { mode: "background-review", thinkingLevel: "low", role: "background-review", toolset: "background-review", reason: intent.reason, intent };
  if (intent.mode === "deep") return { mode: "deep", thinkingLevel: "high", role: "deep-operator", toolset: "deep", reason: intent.reason, intent };
  if (intent.mode === "diagnostic") return { mode: "diagnostic", thinkingLevel: "medium", role: "diagnoser", toolset: "diagnostic", reason: intent.reason, intent };
  if (intent.mode === "operator") return { mode: "operator", thinkingLevel: "medium", role: "operator", toolset: "operator", reason: intent.reason, intent };
  return { mode: "quick", thinkingLevel: "low", role: "quick-answer", toolset: "quick", reason: intent.reason, intent };
}

type IntentRule = {
  intent: AgentIntentName;
  reason: string;
  matches: (tokens: Set<string>, text: string) => boolean;
};

const INTENT_RULES: IntentRule[] = [
  { intent: "install", reason: "request starts or removes an Armorer-managed app", matches: (tokens) => hasAny(tokens, ["install", "uninstall"]) },
  { intent: "repair", reason: "request asks Armorer to repair or self-heal a failure", matches: (tokens) => hasAny(tokens, ["repair", "fix", "selfrepair", "selfdiagnose"]) },
  { intent: "implement", reason: "request asks for implementation, migration, refactor, or end-to-end validation", matches: (tokens, text) => hasAny(tokens, ["implement", "migrate", "refactor", "e2e", "uat", "test", "validate", "production"]) || text.includes("end to end") },
  { intent: "diagnose", reason: "request asks for logs, failure analysis, or stuck-job diagnosis", matches: (tokens) => hasAny(tokens, ["diagnose", "debug", "logs", "log", "stuck", "failed", "failure", "trace", "traces", "postmortem", "investigate"]) },
  { intent: "setup", reason: "request configures setup, credentials, models, providers, or vault", matches: (tokens, text) => hasAny(tokens, ["setup", "configure", "credential", "credentials", "vault", "provider", "model"]) || text.includes("set up") },
  { intent: "configure_channel", reason: "request configures a messaging or connected-app channel", matches: (tokens) => hasAny(tokens, ["telegram", "gmail", "notion", "channel", "pair", "pairing"]) },
  { intent: "run", reason: "request starts or stops an installed app", matches: (tokens) => hasAny(tokens, ["run", "start", "stop", "restart"]) },
  { intent: "verify", reason: "request asks for verification or health state", matches: (tokens) => hasAny(tokens, ["verify", "health", "ready", "running", "status", "jobs", "list", "show"]) },
  { intent: "status", reason: "request asks a short factual status question", matches: (tokens) => hasAny(tokens, ["what", "which", "capabilities", "agents"]) }
];

function intentSpec(intent: AgentIntentName, target: JsonObject, reason: string): AgentIntent {
  const mode = modeForIntent(intent);
  return {
    intent,
    target,
    mode,
    reasoning_effort: mode === "deep" ? "high" : mode === "quick" ? "low" : "medium",
    allowed_tool_profile: mode,
    requires_user_input: false,
    expected_duration: durationForIntent(intent),
    reason
  };
}

function intentFromMode(value: string, reason: string, target: JsonObject): AgentIntent {
  const mode = value === "deep" || value === "diagnostic" || value === "operator" || value === "background-review" ? value : "quick";
  const intent = mode === "deep" ? "implement" : mode === "diagnostic" ? "diagnose" : mode === "operator" ? "setup" : "chat";
  return {
    intent,
    target,
    mode,
    reasoning_effort: mode === "deep" ? "high" : mode === "quick" ? "low" : "medium",
    allowed_tool_profile: mode,
    requires_user_input: false,
    expected_duration: mode === "quick" ? "instant" : "long",
    reason
  };
}

function intentNameFromText(text: string): AgentIntentName | null {
  if (!text) return null;
  for (const intent of ["install", "setup", "run", "diagnose", "repair", "configure_channel", "verify", "implement"] as const) {
    if (text.includes(intent)) return intent;
  }
  return null;
}

function modeForIntent(intent: AgentIntentName): AgentIntentMode {
  if (intent === "chat" || intent === "status" || intent === "verify") return "quick";
  if (intent === "diagnose" || intent === "repair") return "diagnostic";
  if (intent === "implement") return "deep";
  return "operator";
}

function durationForIntent(intent: AgentIntentName) {
  if (intent === "chat" || intent === "status" || intent === "verify") return "instant";
  if (intent === "install" || intent === "setup" || intent === "run" || intent === "repair" || intent === "implement") return "long";
  return "short";
}

function routeTarget(tokens: Set<string>, text: string, metadata: JsonObject): JsonObject {
  const target: JsonObject = {};
  const metadataAgent = String(metadata.agent || metadata.alias || metadata.target || "").trim();
  if (metadataAgent) target.agent = metadataAgent;
  for (const agent of ["nanoclaw", "openclaw", "guard", "armorer"]) {
    if (tokens.has(agent) || text.includes(agent)) target.agent = agent;
  }
  for (const channel of ["telegram", "gmail", "notion"]) {
    if (tokens.has(channel)) target.channel = channel;
  }
  return target;
}

function hasAny(tokens: Set<string>, values: string[]): boolean {
  return values.some((value) => tokens.has(value));
}

function normalizeText(value: string): string {
  let out = "";
  let previousSpace = true;
  for (const char of String(value || "").toLowerCase()) {
    const code = char.charCodeAt(0);
    const keep = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    if (keep) {
      out += char;
      previousSpace = false;
      continue;
    }
    if (!previousSpace) out += " ";
    previousSpace = true;
  }
  return out.trim();
}
