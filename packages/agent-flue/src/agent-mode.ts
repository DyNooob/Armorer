import type { JsonObject } from "@armorer/shared";

import type { FlueHarnessTurn } from "./index.js";

export type AgentModeName = "quick" | "operator" | "research" | "deep" | "background-review";
export type AgentThinkingLevel = "low" | "medium" | "high";

export interface AgentMode {
  mode: AgentModeName;
  thinkingLevel: AgentThinkingLevel;
  role: string;
  toolset: AgentModeName;
  reason: string;
}

export function selectAgentMode(turn: FlueHarnessTurn, override?: Partial<AgentMode>): AgentMode {
  const metadata = turn.session.metadata || {};
  const requested = String(metadata.agentMode || metadata.agent_mode || "").trim().toLowerCase();
  const base = requested ? fromRequestedMode(requested) : inferMode(turn.prompt, metadata);
  return { ...base, ...override };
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
  if (value === "research") return { mode: "research", thinkingLevel: "medium", role: "researcher", toolset: "research", reason: "metadata requested research mode" };
  if (value === "operator") return { mode: "operator", thinkingLevel: "medium", role: "operator", toolset: "operator", reason: "metadata requested operator mode" };
  return { mode: "quick", thinkingLevel: "low", role: "quick-answer", toolset: "quick", reason: "metadata requested quick mode" };
}

function inferMode(prompt: string, metadata: JsonObject): AgentMode {
  const text = String(prompt || "").toLowerCase();
  const metadataType = String(metadata.type || "").toLowerCase();
  if (metadataType.includes("install") || /\b(install|uninstall|run|stop|configure|setup|set up|pair|credential|vault|provider|model|telegram|gmail|notion|channel|guard|mcp|observability|self[- ]?diagnos|self[- ]?repair)\b/.test(text)) {
    return { mode: "operator", thinkingLevel: "medium", role: "operator", toolset: "operator", reason: "request touches Armorer operations or configuration" };
  }
  if (/\b(implement|fix|debug|repair|migrate|refactor|proposal|plan|analyze|research|diff|investigate|review|test|validate|e2e|uat|logs?|trace|postmortem)\b/.test(text)) {
    const deep = /\b(implement|fix|repair|migrate|refactor|deep|full|complete|end to end|e2e|uat|production)\b/.test(text) || text.length > 900;
    return deep
      ? { mode: "deep", thinkingLevel: "high", role: "deep-operator", toolset: "deep", reason: "request is multi-step, risky, or implementation-oriented" }
      : { mode: "research", thinkingLevel: "medium", role: "researcher", toolset: "research", reason: "request needs investigation or synthesis" };
  }
  if (/\b(status|jobs?|agents?|list|show|what|which|capabilities|health|ready|running)\b/.test(text) || text.length < 280) {
    return { mode: "quick", thinkingLevel: "low", role: "quick-answer", toolset: "quick", reason: "request is simple enough for a narrow low-thinking agent turn" };
  }
  return { mode: "operator", thinkingLevel: "medium", role: "operator", toolset: "operator", reason: "defaulting to normal Armorer operator mode" };
}
