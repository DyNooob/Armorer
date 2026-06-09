"use client";

import Link from "next/link";
import { type CSSProperties, type FormEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Bot,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clipboard,
  Command,
  ExternalLink,
  History,
  KeyRound,
  LoaderCircle,
  PanelRight,
  PanelLeft,
  PanelLeftClose,
  PanelRightClose,
  Plus,
  Radio,
  Save,
  Send,
  Settings2,
  Sparkles,
  Terminal,
  TriangleAlert,
  Wand2,
  X,
} from "lucide-react";
import { isTerminalAgentRunStatus } from "@armorer/shared";
import { authorizedFetch } from "@/lib/authed-fetch";
import { CodexLoginCard } from "@/components/codex-login-card";
import { RecoveryCapsule, type RecoveryChain } from "@/components/chat/RecoveryCapsule";
import { loadInitialUiToken } from "@/lib/ui-token";

const CHAT_SESSION_KEY = "armorer.chatSessionId";
const CHAT_SURFACE_KEY = "armorer.chatSelectedSurface";
const CHAT_INSPECTOR_KEY = "armorer.chatInspectorMode";
const CHAT_LEFT_RAIL_KEY = "armorer.chatLeftRailOpen";
const CHAT_RIGHT_INSPECTOR_KEY = "armorer.chatRightInspectorOpen";
const CHAT_LEFT_RAIL_WIDTH_KEY = "armorer.chatLeftRailWidth";
const CHAT_RIGHT_INSPECTOR_WIDTH_KEY = "armorer.chatRightInspectorWidth";
const CHAT_CONTEXT_DRAWER_SEEN_KEY = "armorer.chatContextDrawerSeen";
const CHAT_CONSUMED_INTENT_PREFIX = "armorer.chatConsumedIntent";
const OPENCLAW_SESSION_KEY = "armorer.openclawSessionId";
const MANAGER_HISTORY_KEY = "armorer.managerChatHistory";
const OPENCLAW_RECENT_SESSIONS_KEY = "armorer.openclawRecentSessions";
const DEFAULT_RAIL_WIDTH = 300;
const DEFAULT_INSPECTOR_WIDTH = 340;
const MIN_RAIL_WIDTH = 236;
const MAX_RAIL_WIDTH = 440;
const MIN_INSPECTOR_WIDTH = 280;
const MAX_INSPECTOR_WIDTH = 520;

type ChatMessage = {
  role: "user" | "assistant" | "system";
  text: string;
  streamId?: string;
  kind?: "thinking" | "workstream" | "recovery";
  details?: string;
  done?: boolean;
  recoveryRunId?: string;
  recoveryChain?: RecoveryChain;
};

type UiAction = {
  type: string;
  run_id?: string;
  approval_id?: string;
  approval_binding?: string;
  tool_name?: string;
  scope?: string;
  target_type?: string;
  pending_secret_id?: string;
  agent_alias?: string;
  provider?: string;
  model?: string;
  env_key?: string;
  custom_key?: string;
  service?: string;
  message?: string;
  prompt?: string;
  options?: Array<string | { id?: string; title?: string; label?: string; value?: string; description?: string }>;
  choices?: Array<string | { id?: string; title?: string; label?: string; value?: string; description?: string }>;
  sensitive?: boolean;
  title?: string;
  summary?: string;
  review?: Record<string, unknown>;
  items?: Array<{ label?: string; value?: string; status?: string }>;
  confirmLabel?: string;
  cancelLabel?: string;
  setupAgent?: string;
  setupNextAction?: string;
  setupDraft?: Record<string, unknown>;
};

type UiActionChoice = {
  key: string;
  id?: string;
  label: string;
  value: string;
  description?: string;
};

type ChatIntent = {
  type: string;
  agent?: string;
  alias?: string;
  [key: string]: unknown;
};

type SendManagerPromptOptions = {
  displayText?: string;
  intent?: ChatIntent;
  actionResponse?: Record<string, unknown>;
  sensitiveInput?: {
    label: string;
    value: string;
  };
  appendUserMessage?: boolean;
  fromQueue?: boolean;
};

type QueuedManagerPrompt = {
  prompt: string;
  displayText: string;
  intent?: ChatIntent;
};

type ChatResponse = {
  ok: boolean;
  message: string;
  code?: string;
  ui_action?: UiAction;
  status?: string;
  data?: { run_id?: string };
  recovery_chain?: RecoveryChain;
  runtime?: {
    node?: string;
    exec_path?: string;
    managed_node?: string;
    repair?: string;
  };
};

type ActiveRunLookupPayload = {
  ok?: boolean;
  run?: {
    run_id?: string;
    status?: string;
    message?: string;
    completed_at?: number | null;
  } | null;
  active?: {
    active?: boolean;
    run_id?: string;
    started_at?: number | null;
    steering_count?: number;
  } | null;
  message?: string;
};

type RuntimeNotice = {
  message: string;
  detail: string;
};

type AgentRunEventPayload = {
  id: number;
  run_id: string;
  category: string;
  message: string;
  payload?: Record<string, unknown>;
  created_at: number;
};

type VaultRuntimePayload = {
  ok?: boolean;
  storage?: { healthy?: boolean };
  model?: { ready?: boolean };
  telegram?: { ready?: boolean };
  gateway?: { ready?: boolean; status?: string; mode?: string };
};

type FirstRunSettingsPayload = {
  ok?: boolean;
  sections?: {
    llm?: {
      provider?: string;
      provider_persisted?: boolean;
      provider_source?: string;
      model?: string;
      model_persisted?: boolean;
      model_source?: string;
      required_key?: string;
      credential_present?: boolean;
      codex_auth_present?: boolean;
      codex_auth_usable?: boolean;
      codex_auth_reason?: string;
      codex_login_home?: string;
      codex_auth_dir?: string;
      provider_model_choices?: Record<string, string[]>;
      provider_default_models?: Record<string, string>;
    };
  };
};

type LlmValidationStatus = "idle" | "validating" | "valid" | "invalid";

type LlmValidationState = {
  status: LlmValidationStatus;
  signature: string;
  message: string;
};

type LlmValidationResult = {
  ok: boolean;
  status: string;
  message: string;
};

type FirstRunCredentialPayload = {
  ok?: boolean;
  message?: string;
  collector?: {
    ok?: boolean;
    status?: string;
    endpoint?: string;
    message?: string;
  };
};

type StatusPayload = {
  ok?: boolean;
  runtime_mode?: string;
  llm?: { configured?: boolean; credential_present?: boolean; provider?: string; model?: string };
  channels?: { runtime?: { started?: boolean; live_adapters?: string[]; last_message?: string; last_error?: string } };
  installed_agents?: { count?: number };
  jobs?: { count?: number; active?: number };
};

type InstalledAgent = {
  alias: string;
  agent_id: string;
  dashboard_url?: string;
  description: string;
  run_commands?: Array<Record<string, string>>;
};

type JobPayload = {
  job_id: string;
  type?: string;
  status: string;
  phase: string;
  message: string;
  recent_output?: string[];
};

type JobsPayload = {
  ok?: boolean;
  count?: number;
  jobs?: JobPayload[];
};

type AlertItem = {
  id?: string;
  ts?: number;
  agent?: string;
  severity?: string;
  status?: string;
  flags?: string[];
  primary_flag?: string;
  input_preview?: string;
  output_preview?: string;
};

type AlertsPayload = {
  ok?: boolean;
  recent_alert_count?: number;
  latest_alert_at?: number;
  alerts?: AlertItem[];
  items?: AlertItem[];
};

type RuntimeEventPayload = {
  id?: string;
  ts?: number;
  agent_alias?: string;
  event_type?: string;
  subtype?: string;
  severity?: string;
  verdict?: string;
  path?: string;
  dst_host?: string;
  dst_ip?: string;
};

type RuntimeEventsPayload = {
  ok?: boolean;
  items?: RuntimeEventPayload[];
};

type AgentThreadState = {
  messages: ChatMessage[];
  pendingCommand: string;
  busy: boolean;
  lastJobId?: string;
  lastJob?: JobPayload | null;
};

type SavedSession = {
  id: string;
  title: string;
  updatedAt: number;
  messages: ChatMessage[];
};

type StoredChatSessionPayload = {
  id?: string;
  session_id?: string;
  title?: string;
  updated_at?: number;
  messages?: ChatMessage[];
};

type InspectorMode = "context" | "activity";

const NEXT_ACTIONS = [
  { label: "System status", prompt: "Show current system status", icon: Activity },
  { label: "Inspect agents", prompt: "List installed agents and their health", icon: Bot },
  { label: "Review alerts", prompt: "What alerts need attention right now?", icon: Radio },
  { label: "Setup guidance", prompt: "How should I configure Armorer safely?", icon: Settings2 },
];

const IDLE_PROMPTS = [
  "Check system status",
  "Inspect installed agents",
  "Review current alerts and jobs",
  "Help me finish setup",
];

const emptyLlmValidation: LlmValidationState = { status: "idle", signature: "", message: "" };

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

async function safeJsonResponse<T>(res: Response, fallbackMessage: string): Promise<T> {
  const text = await res.text();
  if (!text.trim()) return { ok: false, message: fallbackMessage } as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return { ok: false, message: fallbackMessage } as T;
  }
}

function sqliteRuntimeNotice(payload: ChatResponse | null | undefined): RuntimeNotice | null {
  if (payload?.code !== "sqlite_native_binding_unavailable") return null;
  const node = payload.runtime?.node ? `Node ${payload.runtime.node}` : "the current Node runtime";
  const managed = payload.runtime?.managed_node ? `Managed Node: ${payload.runtime.managed_node}.` : "";
  const repair = payload.runtime?.repair || "Restart Armorer through pnpm dev so the managed native-dependency preflight can run.";
  return {
    message: "Armorer host SQLite runtime needs repair.",
    detail: `${payload.message} Runtime: ${node}. ${managed} ${repair}`.replace(/\s+/g, " ").trim(),
  };
}

function codexSessionRuntimeNotice(message: string): RuntimeNotice | null {
  const text = String(message || "").trim();
  if (!/invalid_encrypted_content|encrypted content could not be decrypted or parsed/i.test(text)) return null;
  return {
    message: "Armorer reset Codex session state.",
    detail: "Codex rejected a stale encrypted reasoning item. Armorer clears the affected provider session and retries automatically; if this notice persists, start a fresh manager chat.",
  };
}

function providerUsesLocalAuth(provider: string): boolean {
  const normalized = String(provider || "").trim().toLowerCase();
  return !normalized
    || normalized === "openai-codex"
    || normalized === "codex"
    || normalized === "ollama"
    || normalized === "local"
    || normalized === "mock"
    || normalized === "flue"
    || normalized.startsWith("local-");
}

function requiresHostedProviderValidation(provider: string): boolean {
  return Boolean(String(provider || "").trim()) && !providerUsesLocalAuth(provider);
}

function llmValidationSignature(llm: { provider: string; model: string; custom_base_url?: string; ollama_base_url?: string; custom_api_format?: string }, apiKey: string): string {
  return JSON.stringify([
    String(llm.provider || "").trim().toLowerCase(),
    String(llm.model || "").trim(),
    String(apiKey || "").trim(),
    String(llm.custom_base_url || "").trim(),
    String(llm.ollama_base_url || "").trim(),
    String(llm.custom_api_format || "").trim().toLowerCase(),
  ]);
}

function normalizeLlmValidationResult(responseOk: boolean, payload: unknown): LlmValidationResult {
  const body = recordValue(payload) || {};
  const validation = recordValue(body.validation);
  const validationText = typeof body.validation === "string" ? body.validation : "";
  const rawStatus = String(validation?.status || body.status || validationText || "").trim().toLowerCase();
  const payloadOk = typeof body.ok === "boolean" ? body.ok : undefined;
  const validationOk = typeof validation?.ok === "boolean" ? validation.ok : undefined;
  const statusFailed = ["fail", "error", "invalid", "reject", "missing", "required", "unauthorized", "forbidden"]
    .some((term) => rawStatus.includes(term));
  const ok = responseOk && payloadOk !== false && validationOk !== false && !statusFailed;
  const message = String(validation?.message || body.message || body.detail || body.error || "").trim()
    || (ok ? "Model credential validated." : "Model credential validation failed.");
  return { ok, status: rawStatus || (ok ? "valid" : "invalid"), message };
}

async function verifyLlmCredential(body: Record<string, unknown>, token: string, onTokenChange: (token: string) => void): Promise<LlmValidationResult> {
  const res = await authorizedFetch(
    "/api/settings/verify-llm",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, live: true }),
    },
    { token, onTokenChange },
  );
  const payload = await res.json().catch(() => ({}));
  return normalizeLlmValidationResult(res.ok, payload);
}

function makeSessionId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function newAgentThread(alias: string): AgentThreadState {
  return {
    messages: [
      {
        role: "system",
        text: `${alias} uses Armorer-managed run commands here. If the agent exposes its own web UI, you can open it alongside this command thread.`,
      },
    ],
    pendingCommand: "",
    busy: false,
    lastJobId: undefined,
    lastJob: null,
  };
}

function defaultManagerMessages(): ChatMessage[] {
  return [
    {
      role: "system",
      text: "Armorer is ready for orchestration, setup, repairs, and cross-agent coordination.",
    },
  ];
}

function deriveSessionTitle(messages: ChatMessage[]): string {
  const userMessages = messages
    .filter((message) => message.role === "user" && message.text.trim())
    .map((message) => message.text.trim());
  if (!userMessages.length) return "New manager chat";

  const conversation = messages
    .filter((message) => message.role !== "system")
    .map((message) => message.text)
    .join("\n")
    .toLowerCase();

  const titleRules: Array<[RegExp, string]> = [
    [/\b(telegram|pair|pairing|pairing code|unpair|bot token|channel)\b/, "Telegram Pairing"],
    [/\b(chat title|titles?|rename|name this chat|conversation title)\b/, "Chat Titles"],
    [/\b(model|provider|credential|api key|openai|codex|gpt|anthropic|claude|base url)\b/, "Model Setup"],
    [/\b(status|health|healthy|runtime|gateway|ready|core offline|warning)\b/, "Runtime Status"],
    [/\b(install|uninstall|agent|agents|run command|dashboard)\b/, "Agent Management"],
    [/\b(vault|secret|secrets|connection|connections)\b/, "Armorer Vault"],
    [/\b(settings|setup|configure|configuration|preferences)\b/, "Armorer Setup"],
    [/\b(alert|alerts|error|failed|failure|issue|debug|logs)\b/, "Alerts Review"],
    [/\b(next steps|what'?s next|missing|done|complete|plan)\b/, "Next Steps"],
  ];
  const matched = titleRules.find(([pattern]) => pattern.test(conversation));
  if (matched) return matched[1];

  const raw = userMessages
    .find((text) => !/^(ok|yes|no|do it|continue|go ahead|thanks|thank you)[.!?\s]*$/i.test(text))
    || userMessages[0];
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[[^\]]+\]\(([^)]+)\)/g, "$1")
    .replace(/^#+\s*/gm, "")
    .replace(/^\s*(please|can you|could you|would you|ok so|ok|so|hey)\b[:,]?\s*/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.?!:,;]+$/g, "");
  if (!cleaned) return "Manager Chat";

  const clipped = cleaned.length > 56 ? `${cleaned.slice(0, 53).trim()}...` : cleaned;
  return clipped.charAt(0).toUpperCase() + clipped.slice(1);
}

function sortManagerSessionsByActivity(sessions: SavedSession[]): SavedSession[] {
  return sessions
    .map((session, index) => ({ session, index }))
    .sort((left, right) => {
      const activityDiff = Number(right.session.updatedAt || 0) - Number(left.session.updatedAt || 0);
      return activityDiff || left.index - right.index;
    })
    .map(({ session }) => session);
}

function relativeTimeLabel(timestamp: number): string {
  const diff = Math.max(0, Date.now() - timestamp);
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function commandSummary(command: string): string {
  return command.trim() ? command.trim() : "default run";
}

function statusTone(ok?: boolean, warn?: boolean): string {
  if (ok) return "text-emerald-200";
  if (warn) return "text-amber-200";
  return "text-zinc-500";
}

function dotClass(ok?: boolean, warn?: boolean): string {
  if (ok) return "bg-emerald-400 shadow-[0_0_18px_rgba(52,211,153,0.55)]";
  if (warn) return "bg-amber-400 shadow-[0_0_18px_rgba(251,191,36,0.35)]";
  return "bg-zinc-600";
}

function extractThinkingSegments(text: string): { thinking: string[]; reply: string } {
  const source = String(text || "");
  const thinking: string[] = [];
  const thinkPattern = /<think>([\s\S]*?)<\/think>/gi;
  let reply = source.replace(thinkPattern, (_, segment: string) => {
    const trimmed = String(segment || "").trim();
    if (trimmed) thinking.push(trimmed);
    return "";
  });
  reply = reply.replace(/\n{3,}/g, "\n\n").trim();
  return { thinking, reply };
}

function surfaceButtonClass(active: boolean) {
  return `group flex min-w-11 items-center justify-center gap-3 rounded-xl p-2 text-left transition sm:min-w-[13rem] sm:justify-start sm:rounded-2xl sm:px-3 sm:py-3 lg:min-w-0 ${
    active
      ? "bg-zinc-100 text-zinc-950 shadow-[0_18px_45px_rgba(255,255,255,0.06)]"
      : "text-zinc-400 hover:bg-zinc-900/80 hover:text-zinc-100"
  }`;
}

function composerShellClass() {
  return "rounded-2xl border border-zinc-800 bg-zinc-950/95 px-3 py-2 shadow-[0_14px_42px_rgba(0,0,0,0.30)] transition focus-within:border-emerald-500/45 sm:px-3.5 sm:py-2.5";
}

function cockpitGridColumns(railOpen: boolean, inspectorOpen: boolean, railWidth: number, inspectorWidth: number) {
  return `${railOpen ? `${railWidth}px` : "0px"} minmax(0,1fr) ${inspectorOpen ? `${inspectorWidth}px` : "0px"}`;
}

function clampNumber(value: number, min: number, max: number) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function normalizeActionType(action: UiAction | null): string {
  const raw = String(action?.type || "").toLowerCase();
  if (raw === "text_input" && action?.sensitive) return "secret_input";
  if (raw === "text") return action?.sensitive ? "secret_input" : "text_input";
  return raw;
}

function isPendingUiAction(action: UiAction | null | undefined): action is UiAction {
  const type = normalizeActionType(action || null);
  return ["text_input", "secret_input", "select", "choice", "confirm", "setup_review", "answer_agent_question", "approve_agent_action", "confirm_vault_secret_write"].includes(type);
}

function actionMessage(action: UiAction | null): string {
  return String(action?.message || action?.prompt || "Provide input");
}

function choiceKey(label: string, value: string, index: number): string {
  const source = `${label}\u0000${value}`;
  let hash = 0;
  for (let i = 0; i < source.length; i += 1) {
    hash = ((hash << 5) - hash + source.charCodeAt(i)) | 0;
  }
  return `choice-${index}-${Math.abs(hash).toString(36)}`;
}

function actionChoices(action: UiAction | null): UiActionChoice[] {
  const options = action?.options?.length ? action.options : action?.choices || [];
  const seen = new Set<string>();
  const choices: UiActionChoice[] = [];

  options.forEach((entry, index) => {
    const label = typeof entry === "string"
      ? entry.trim()
      : String(entry.title || entry.label || entry.value || "").trim();
    const value = typeof entry === "string"
      ? entry.trim()
      : String(entry.value || entry.label || entry.title || "").trim();
    const description = typeof entry === "string" ? "" : String(entry.description || "").trim();
    const id = typeof entry === "string" ? "" : String(entry.id || "").trim();
    if (!label || !value) return;

    const dedupeKey = `${label}\u0000${value}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    choices.push({
      key: id || choiceKey(label, value, index),
      ...(id ? { id } : {}),
      label,
      value,
      ...(description ? { description } : {}),
    });
  });

  return choices;
}

function uiActionFromPermissionEvent(event: AgentRunEventPayload): UiAction | null {
  if (event.category !== "permission") return null;
  const payload = event.payload || {};
  const action = String(payload.action || "").trim();
  if (action !== "ask") return null;
  const runId = String(event.run_id || payload.run_id || "").trim();
  const approvalId = String(payload.approval_id || "").trim();
  const approvalBinding = String(payload.approval_binding || "").trim();
  const toolName = String(payload.tool_name || payload.toolName || "").trim();
  const message = String(payload.reason || event.message || "Armorer needs approval before continuing.").trim();
  if (!runId || (!approvalId && !toolName)) return null;
  return {
    type: "approve_agent_action",
    run_id: runId,
    approval_id: approvalId,
    approval_binding: approvalBinding,
    tool_name: toolName,
    scope: String(payload.scope || "").trim(),
    message,
    choices: [
      { title: "Approve once", value: "once", description: "Allow this action one time." },
      { title: "Approve for run", value: "run", description: "Allow this same action during this run." },
      { title: "Deny", value: "deny", description: "Do not run this action." },
    ],
  };
}

function redactedHistory(messages: ChatMessage[]) {
  return messages
    .filter((message) => message.role !== "system" && message.text.trim())
    .slice(-10)
    .map((message) => ({
      role: message.role,
      text: message.text.replace(/\[secret provided\][\s\S]*/gi, "[secret provided]"),
    }));
}

function agentRunProgressLine(event: AgentRunEventPayload): string {
  const category = String(event.category || "");
  const message = String(event.message || "").trim();
  const payload = event.payload && typeof event.payload === "object" ? event.payload : {};
  const result = payload.result && typeof payload.result === "object" ? payload.result as Record<string, unknown> : {};
  const toolJson = toolResultJson(result);
  const toolName = String(payload.toolName || payload.tool_name || "").trim();
  const jobId = String(payload.job_id || result.job_id || toolJson.job_id || "").trim();
  const jobType = String(payload.job_type || result.job_type || result.type || toolJson.job_type || toolJson.type || "").trim();
  const agent = String(payload.agent || result.agent || toolJson.agent || "").trim();
  const status = String(payload.status || result.status || toolJson.status || "").trim().toLowerCase();
  const isError = Boolean(payload.isError || result.error || result.ok === false || toolJson.ok === false || ["failed", "stale", "cancelled"].includes(status));

  if (category === "activity") return message || "Armorer is working.";
  if (category === "permission") {
    const action = String(payload.action || result.action || "").trim();
    if (action === "ask") return message || "Armorer needs approval before continuing.";
    if (action === "deny") return message || "Armorer blocked an unsafe action.";
    return "";
  }
  if (category === "question") return message || "Armorer needs input before continuing.";
  if (category === "tool") return message || (toolName ? `${humanToolName(toolName)} finished.` : "Finished a tool step.");
  if (category === "terminal_command") return message || "Running terminal command.";
  if (category === "terminal_result") return message || (isError ? "Terminal command needs attention." : "Terminal command finished.");
  if (category === "repair_evidence") return message || "Found new repair evidence.";
  if (category === "tool_failed") return message || (toolName ? `${humanToolName(toolName)} needs attention.` : "A tool step needs attention.");
  if (category === "job") return message || "Job status changed.";
  if (category === "repair") return message || "Trying the smallest safe repair.";
  if (category === "transport_error") return message || "Flue transport failed.";
  if (category === "debug") return "";
  if (category === "tool_start") return toolStartLine(toolName);
  if (category === "tool_result") {
    if (toolName === "armorer_job_wait" && ["failed", "stale", "cancelled"].includes(status)) return `Job needs attention: ${status}${jobId ? ` (${jobId})` : ""}.`;
    if (toolName === "armorer_job_wait" && ["completed", "done"].includes(status)) return `Job completed${jobId ? `: ${jobId}` : ""}.`;
    if (toolName === "armorer_job_wait" && isError) return "Still checking job progress.";
    if (isError) return `${humanToolName(toolName)} needs attention.`;
    if (jobId) return `Started ${humanJobType(jobType)}${agent ? ` for ${agent}` : ""}; tracking job ${jobId}.`;
    return "";
  }
  if (category === "job_linked") return `Tracking job ${jobId || message.replace(/^Tracking job\s*/i, "").replace(/\.$/, "")}.`;
  if (category === "job_progress") {
    const readable = message.replace(/_/g, " ").replace(/\s+/g, " ").trim();
    if (!readable) return "";
    if (/\bcompleted\b/i.test(readable)) return `Job completed: ${readable}.`;
    if (/\bfailed\b|\bstale\b|\bcancelled\b/i.test(readable)) return `Job needs attention: ${readable}.`;
    return `Still working: ${readable}.`;
  }
  if (category === "repair_attempt") return message || "Trying the smallest safe repair.";
  if (category === "verification") return message || "Verifying the result.";
  if (category === "diagnosis") return firstSentence(message) || "Diagnosed the failure and chose the next repair step.";
  if (category === "status_change") {
    if (["queued", "running"].includes(status)) return "";
    if (/monitoring linked armorer jobs/i.test(message)) return "Watching the Armorer job until it finishes.";
    if (/starting flue session/i.test(message)) return "Starting the Armorer Agent run.";
    if (/repair attempt/i.test(message)) return message;
    if (status === "waiting_permission") return message || "Armorer needs approval before continuing.";
    if (status === "needs_attention") return message || "Armorer needs new evidence or user input before continuing.";
    if (status === "verifying") return message || "Verifying the requested outcome.";
    return "";
  }
  return "";
}

function toolResultJson(result: Record<string, unknown>): Record<string, unknown> {
  const content = Array.isArray(result.content) ? result.content : [];
  const first = content.find((entry) => entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).text === "string") as Record<string, unknown> | undefined;
  const text = String(first?.text || "").trim();
  if (!text || (!text.startsWith("{") && !text.startsWith("["))) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function agentRunDiagnosticDetail(event: AgentRunEventPayload): string {
  const message = String(event.message || "").trim();
  const payload = event.payload && typeof event.payload === "object" ? event.payload : {};
  const json = JSON.stringify(payload, null, 2);
  const body = json.length > 6000 ? `${json.slice(0, 6000)}\n... truncated` : json;
  if (!body || body === "{}") return message;
  return `${message || "Diagnostic event"}\n\n\`\`\`json\n${body}\n\`\`\``;
}

function agentRunThinkingLine(event: AgentRunEventPayload): string {
  const payload = event.payload && typeof event.payload === "object" ? event.payload : {};
  const type = String(payload.type || "").trim();
  if (type === "thinking_start") return "Analyzing the request and choosing the next step.";
  if (type === "thinking_end") return "";
  if (type === "thinking_delta") return "";
  return "Thinking through the next step.";
}

function toolStartLine(toolName: string): string {
  const known: Record<string, string> = {
    armorer_core_status: "Checking Armorer Core status.",
    armorer_jobs_list: "Checking current Armorer jobs.",
    armorer_jobs_get: "Reading the job details.",
    armorer_job_wait: "Waiting for the job to finish.",
    armorer_job_diagnose_context: "Collecting diagnostic context.",
    armorer_agents_list: "Checking installed agents.",
    armorer_agents_get: "Reading the installed agent details.",
    armorer_supported_agents: "Checking supported apps.",
    armorer_install_agent: "Starting an install job.",
    armorer_run_agent: "Starting the app through Armorer.",
    armorer_stop_agent: "Stopping the app through Armorer.",
    armorer_uninstall_agent: "Starting an uninstall job.",
    armorer_settings_get: "Checking Armorer settings.",
    armorer_settings_update: "Updating Armorer settings.",
    armorer_model_provider_models: "Checking available model choices.",
    armorer_model_verify: "Verifying the model provider.",
    armorer_vault_summary: "Checking Armorer Vault readiness.",
    armorer_agent_setup_summary: "Checking agent setup state.",
    armorer_apply_nanoclaw_setup: "Applying NanoClaw setup.",
    armorer_nanoclaw_provider_addon: "Checking NanoClaw provider setup.",
    armorer_nanoclaw_telegram_pair: "Starting NanoClaw Telegram pairing.",
    armorer_apply_openclaw_setup: "Applying OpenClaw setup.",
  };
  return known[toolName] || `Running ${humanToolName(toolName)}.`;
}

function humanToolName(toolName: string): string {
  return String(toolName || "Armorer tool")
    .replace(/^armorer_/, "")
    .replace(/_/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function humanJobType(jobType: string): string {
  const normalized = String(jobType || "job").replace(/_/g, " ").trim();
  return normalized || "job";
}

function firstSentence(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const match = clean.match(/^(.{1,220}?[.!?])\s/);
  return match ? match[1] : clean.slice(0, 220);
}

function installIntentPrompt(agent: string, alias: string) {
  return [
    `Install and set up ${agent} as ${alias}.`,
    "This request came from the Discover page's Install with Armorer action.",
    "The initial click authorizes starting the install job for this selected agent.",
    "Interview me for missing setup choices using setup summary facts as context.",
    "After the install job completes, inspect setup for the installed alias and continue the setup interview if setup is required.",
    "Do not stop at installation complete when the installed app still needs setup.",
    "If setup already appears complete, show the detected provider, model, channels, credential readiness, and runtime state, then ask whether to keep it or reconfigure provider/model/channels before claiming the install flow is fully done.",
    "Choose the next setup question yourself from the structured setup summary instead of following a hardcoded route.",
    "Before applying setup or starting the agent, show a final review summary and ask for confirmation. Only apply setup after explicit user confirmation.",
    "After any long-running job, read the tracked job status before claiming progress.",
  ].join("\n");
}

export function AgentHome() {
  const [token, setToken] = useState("");
  const [sessionId, setSessionId] = useState("");
  const [selectedSurface, setSelectedSurfaceState] = useState("manager");
  const [inspectorMode, setInspectorModeState] = useState<InspectorMode>("context");
  const [railOpen, setRailOpenState] = useState(false);
  const [inspectorOpen, setInspectorOpenState] = useState(false);
  const [railWidth, setRailWidth] = useState(DEFAULT_RAIL_WIDTH);
  const [inspectorWidth, setInspectorWidth] = useState(DEFAULT_INSPECTOR_WIDTH);
  const [contextDrawerSeen, setContextDrawerSeen] = useState(false);

  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [vaultRuntime, setVaultRuntime] = useState<VaultRuntimePayload | null>(null);
  const [jobsPayload, setJobsPayload] = useState<JobsPayload | null>(null);
  const [alertsPayloadState, setAlertsPayloadState] = useState<AlertsPayload | null>(null);
  const [runtimeEventsPayloadState, setRuntimeEventsPayloadState] = useState<RuntimeEventsPayload | null>(null);
  const [installedAgents, setInstalledAgents] = useState<InstalledAgent[]>([]);
  const [firstRunSettings, setFirstRunSettings] = useState<FirstRunSettingsPayload | null>(null);
  const [firstRunLlm, setFirstRunLlm] = useState({ provider: "", model: "", custom_base_url: "", ollama_base_url: "", custom_api_format: "openai" });
  const [firstRunCredential, setFirstRunCredential] = useState("");
  const [firstRunValidation, setFirstRunValidation] = useState<LlmValidationState>(emptyLlmValidation);
  const [firstRunBusy, setFirstRunBusy] = useState(false);
  const [firstRunError, setFirstRunError] = useState("");
  const [firstRunMessage, setFirstRunMessage] = useState("");
  const [firstRunCodexLoginJobId, setFirstRunCodexLoginJobId] = useState("");

  const [managerMessages, setManagerMessages] = useState<ChatMessage[]>(defaultManagerMessages);
  const [managerSessions, setManagerSessions] = useState<SavedSession[]>([]);
  const [managerPrompt, setManagerPrompt] = useState("");
  const [managerBusySessionIds, setManagerBusySessionIds] = useState<string[]>([]);
  const [managerActiveRunIds, setManagerActiveRunIds] = useState<Record<string, string>>({});
  const [managerSteeringDrafts, setManagerSteeringDrafts] = useState<Record<string, string>>({});
  const [managerRunControlBusy, setManagerRunControlBusy] = useState<Record<string, "interrupt" | "steer">>({});
  const [managerQueuedPrompts, setManagerQueuedPrompts] = useState<Record<string, QueuedManagerPrompt[]>>({});
  const [managerPendingActions, setManagerPendingActions] = useState<Record<string, UiAction>>({});
  const [runtimeNotice, setRuntimeNotice] = useState<RuntimeNotice | null>(null);
  const [newMessagesBelow, setNewMessagesBelow] = useState(false);

  const [openclawSessionId, setOpenclawSessionId] = useState("armorer-ui-chat");
  const [openclawMessages, setOpenclawMessages] = useState<ChatMessage[]>([
    { role: "system", text: "OpenClaw is the advanced gateway chat surface. Use Armorer Manager for normal orchestration and setup." },
  ]);
  const [openclawRecentSessions, setOpenclawRecentSessions] = useState<string[]>([]);
  const [openclawPrompt, setOpenclawPrompt] = useState("");
  const [openclawBusy, setOpenclawBusy] = useState(false);
  const [openclawError, setOpenclawError] = useState("");

  const [agentThreads, setAgentThreads] = useState<Record<string, AgentThreadState>>({});
  const feedRef = useRef<HTMLDivElement | null>(null);
  const activeRunWatchers = useRef<Map<string, () => void>>(new Map());
  const sessionIdRef = useRef("");
  const managerMessagesRef = useRef<ChatMessage[]>(defaultManagerMessages());
  const managerSessionsRef = useRef<SavedSession[]>([]);
  const managerSessionSaveTimers = useRef<Record<string, number>>({});
  const runtimeNoticeTimer = useRef<number | null>(null);
  const feedNearBottomRef = useRef(true);
  const forceNextScrollRef = useRef(true);

  useEffect(() => {
    return () => {
      if (runtimeNoticeTimer.current) window.clearTimeout(runtimeNoticeTimer.current);
      for (const stop of activeRunWatchers.current.values()) stop();
      activeRunWatchers.current.clear();
    };
  }, []);

  const selectedAgent = useMemo(() => {
    if (!selectedSurface.startsWith("agent:")) return null;
    const alias = selectedSurface.slice("agent:".length);
    return installedAgents.find((agent) => agent.alias === alias) || null;
  }, [installedAgents, selectedSurface]);

  const selectedThread = selectedAgent ? agentThreads[selectedAgent.alias] : null;
  const isOpenClawSurface = selectedSurface === "openclaw" || selectedSurface.toLowerCase() === "agent:openclaw" || String(selectedAgent?.agent_id || "").toLowerCase() === "openclaw";
  const activeJobs = (jobsPayload?.jobs || []).filter((job) => ["queued", "running"].includes(String(job.status || "").toLowerCase()));
  const attentionJobs = (jobsPayload?.jobs || []).filter((job) => ["failed", "stale", "cancelled", "needs_attention"].includes(String(job.status || "").toLowerCase()));
  const pendingAction = sessionId ? managerPendingActions[sessionId] || null : null;
  const actionLabel = normalizeActionType(pendingAction);
  const actionOptions = actionChoices(pendingAction);
  const actionPrompt = actionMessage(pendingAction);
  const managerActiveRunId = sessionId ? managerActiveRunIds[sessionId] || "" : "";
  const managerRunBusyKind = managerActiveRunId ? managerRunControlBusy[managerActiveRunId] || "" : "";
  const managerQueuedPromptCount = sessionId ? managerQueuedPrompts[sessionId]?.length || 0 : 0;
  const runtimeReadinessKnown = vaultRuntime !== null;
  const setupRequired = vaultRuntime?.model?.ready === false;
  const showSetupBanner = vaultRuntime?.model?.ready === false;

  const surfaces = useMemo(() => [
    { key: "manager", label: "Armorer", subtitle: "Manager", kind: "manager" },
    ...installedAgents
      .filter((agent) => String(agent.agent_id || "").toLowerCase() !== "openclaw")
      .map((agent) => ({
        key: `agent:${agent.alias}`,
        label: agent.alias,
        subtitle: agent.dashboard_url ? "UI + commands" : "Commands",
        kind: "agent",
      })),
  ], [installedAgents]);

  const visibleManagerHistory = sortManagerSessionsByActivity(managerSessions.filter((entry) => entry.messages?.length));
  const alertItems = useMemo(() => {
    const raw = alertsPayloadState?.items || alertsPayloadState?.alerts || [];
    return Array.isArray(raw) ? raw : [];
  }, [alertsPayloadState]);
  const runtimeEvents = useMemo(() => {
    const raw = runtimeEventsPayloadState?.items || [];
    return Array.isArray(raw) ? raw : [];
  }, [runtimeEventsPayloadState]);
  const managerBusy = Boolean(sessionId && managerBusySessionIds.includes(sessionId));
  const managerHasConversation = managerMessages.some((message) => message.role !== "system" && message.text.trim());
  const isManagerIdle = selectedSurface === "manager" && !managerHasConversation && !pendingAction && !managerBusy;
  const firstRunProviderChoices = Object.keys(firstRunSettings?.sections?.llm?.provider_model_choices || {});
  const firstRunModelChoices = firstRunSettings?.sections?.llm?.provider_model_choices?.[firstRunLlm.provider] || [];
  const firstRunValidationRequired = requiresHostedProviderValidation(firstRunLlm.provider);
  const firstRunValidationSignature = llmValidationSignature(firstRunLlm, firstRunCredential);
  const currentFirstRunValidation = firstRunValidation.signature === firstRunValidationSignature ? firstRunValidation : emptyLlmValidation;

  const setRailOpen = (value: boolean | ((current: boolean) => boolean)) => {
    setRailOpenState((current) => {
      const next = typeof value === "function" ? value(current) : value;
      try {
        localStorage.setItem(CHAT_LEFT_RAIL_KEY, next ? "true" : "false");
      } catch {}
      return next;
    });
  };

  const setInspectorOpen = (value: boolean | ((current: boolean) => boolean)) => {
    setInspectorOpenState((current) => {
      const next = typeof value === "function" ? value(current) : value;
      try {
        localStorage.setItem(CHAT_RIGHT_INSPECTOR_KEY, next ? "true" : "false");
      } catch {}
      return next;
    });
  };

  const setRailPanelWidth = (value: number) => {
    const next = clampNumber(value, MIN_RAIL_WIDTH, MAX_RAIL_WIDTH);
    setRailWidth(next);
    try {
      localStorage.setItem(CHAT_LEFT_RAIL_WIDTH_KEY, String(Math.round(next)));
    } catch {}
  };

  const setInspectorPanelWidth = (value: number) => {
    const next = clampNumber(value, MIN_INSPECTOR_WIDTH, MAX_INSPECTOR_WIDTH);
    setInspectorWidth(next);
    try {
      localStorage.setItem(CHAT_RIGHT_INSPECTOR_WIDTH_KEY, String(Math.round(next)));
    } catch {}
  };

  const startPanelResize = (side: "left" | "right", clientX: number) => {
    const startX = clientX;
    const startWidth = side === "left" ? railWidth : inspectorWidth;
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onMove = (event: MouseEvent) => {
      const delta = event.clientX - startX;
      if (side === "left") {
        setRailPanelWidth(startWidth + delta);
      } else {
        setInspectorPanelWidth(startWidth - delta);
      }
    };
    const onUp = () => {
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const setSelectedSurface = (value: string) => {
    setSelectedSurfaceState(value);
    try {
      localStorage.setItem(CHAT_SURFACE_KEY, value);
    } catch {}
  };

  const setManagerSessionBusy = (targetSessionId: string, busy: boolean) => {
    const target = targetSessionId.trim();
    if (!target) return;
    setManagerBusySessionIds((current) => {
      if (busy) return current.includes(target) ? current : [...current, target];
      return current.filter((id) => id !== target);
    });
  };

  const setManagerSessionActiveRun = (targetSessionId: string, runId: string | null) => {
    const target = targetSessionId.trim();
    if (!target) return;
    setManagerActiveRunIds((current) => {
      if (runId) return { ...current, [target]: runId };
      const next = { ...current };
      delete next[target];
      return next;
    });
    if (!runId) {
      setManagerSteeringDrafts((current) => {
        const next = { ...current };
        delete next[target];
        return next;
      });
    }
  };

  const queueManagerPrompt = (targetSessionId: string, item: QueuedManagerPrompt) => {
    const target = targetSessionId.trim();
    if (!target) return;
    setManagerQueuedPrompts((current) => ({
      ...current,
      [target]: [...(current[target] || []), item].slice(-8),
    }));
    forceNextScrollRef.current = true;
    updateManagerSessionMessages(target, (messages) => [
      ...messages,
      { role: "user", text: item.displayText },
      { role: "system", text: "Queued for after the active Armorer run." },
    ], { forceScroll: true });
  };

  const setManagerSessionAction = (targetSessionId: string, action: UiAction | null) => {
    const target = targetSessionId.trim();
    if (!target) return;
    setManagerPendingActions((current) => {
      if (action) return { ...current, [target]: action };
      const next = { ...current };
      delete next[target];
      return next;
    });
  };

  const showRuntimeNotice = (notice: RuntimeNotice) => {
    setRuntimeNotice(notice);
    if (runtimeNoticeTimer.current) window.clearTimeout(runtimeNoticeTimer.current);
    runtimeNoticeTimer.current = window.setTimeout(() => {
      runtimeNoticeTimer.current = null;
      setRuntimeNotice(null);
    }, 15000);
  };

  const persistManagerSession = (session: SavedSession) => {
    const sessionKey = session.id;
    const existing = managerSessionSaveTimers.current[sessionKey];
    if (existing) window.clearTimeout(existing);
    managerSessionSaveTimers.current[sessionKey] = window.setTimeout(() => {
      delete managerSessionSaveTimers.current[sessionKey];
      void authorizedFetch("/api/chat/history", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          surface: "manager",
          sessionId: session.id,
          title: session.title,
          messages: session.messages,
        }),
      }, { token, onTokenChange: setToken }).catch(() => {
      });
    }, 700);
  };

  const updateManagerSessionMessages = (
    targetSessionId: string,
    updater: (messages: ChatMessage[]) => ChatMessage[],
    options: { persist?: boolean; forceScroll?: boolean } = {},
  ) => {
    const target = targetSessionId.trim();
    if (!target) return;
    const active = sessionIdRef.current === target;
    const existing = managerSessionsRef.current.find((entry) => entry.id === target);
    const baseMessages = active ? managerMessagesRef.current : existing?.messages || defaultManagerMessages();
    const nextMessages = updater(baseMessages);
    const nextSession: SavedSession = {
      id: target,
      title: deriveSessionTitle(nextMessages),
      updatedAt: Date.now(),
      messages: nextMessages,
    };
    const nextSessions = sortManagerSessionsByActivity([
      nextSession,
      ...managerSessionsRef.current.filter((entry) => entry.id !== target),
    ]).slice(0, 12);
    managerSessionsRef.current = nextSessions;
    setManagerSessions(nextSessions);
    try {
      localStorage.setItem(MANAGER_HISTORY_KEY, JSON.stringify(nextSessions));
    } catch {}
    if (active) {
      managerMessagesRef.current = nextMessages;
      setManagerMessages(nextMessages);
      if (options.forceScroll) forceNextScrollRef.current = true;
    }
    if (options.persist !== false) persistManagerSession(nextSession);
  };

  const setInspectorMode = (value: InspectorMode) => {
    setInspectorModeState(value);
    try {
      localStorage.setItem(CHAT_INSPECTOR_KEY, value);
    } catch {}
  };

  const openOperatorContext = () => {
    setSelectedSurface("manager");
    setInspectorMode("context");
    if (typeof window === "undefined" || window.innerWidth >= 1024) {
      setRailOpen(true);
      setInspectorOpen(true);
    } else {
      setInspectorOpen(true);
      setContextDrawerSeen(true);
      try {
        localStorage.setItem(CHAT_CONTEXT_DRAWER_SEEN_KEY, "true");
      } catch {}
    }
  };

  const loadOperationalContext = async (authToken?: string) => {
    const tokenForRequest = authToken ?? token;
    const [statusResult, runtimeResult, jobsResult, agentsResult, alertsResult, runtimeEventsResult] = await Promise.allSettled([
      authorizedFetch("/api/status", { cache: "no-store" }, { token: tokenForRequest, onTokenChange: setToken }).then((response) => response.json()),
      authorizedFetch("/api/vault/runtime", { cache: "no-store" }, { token: tokenForRequest, onTokenChange: setToken }).then((response) => response.json()),
      authorizedFetch("/api/jobs", { cache: "no-store" }, { token: tokenForRequest, onTokenChange: setToken }).then((response) => response.json()),
      authorizedFetch("/api/agents/installed", { cache: "no-store" }, { token: tokenForRequest, onTokenChange: setToken }).then((response) => response.json()),
      authorizedFetch("/api/alerts?sort=criticality&limit=8", { cache: "no-store" }, { token: tokenForRequest, onTokenChange: setToken }).then((response) => response.json()),
      authorizedFetch("/api/runtime-events?limit=8", { cache: "no-store" }, { token: tokenForRequest, onTokenChange: setToken }).then((response) => response.json()),
    ]);
    if (statusResult.status === "fulfilled") setStatus(statusResult.value);
    if (runtimeResult.status === "fulfilled") setVaultRuntime(runtimeResult.value);
    if (jobsResult.status === "fulfilled") setJobsPayload(jobsResult.value);
    if (agentsResult.status === "fulfilled") setInstalledAgents(agentsResult.value.agents || []);
    if (alertsResult.status === "fulfilled") setAlertsPayloadState(alertsResult.value);
    if (runtimeEventsResult.status === "fulfilled") setRuntimeEventsPayloadState(runtimeEventsResult.value);
  };

  const loadFirstRunSettings = async (authToken?: string) => {
    const tokenForRequest = authToken ?? token;
    const res = await authorizedFetch("/api/settings", { cache: "no-store" }, { token: tokenForRequest, onTokenChange: setToken });
    const payload = (await res.json()) as FirstRunSettingsPayload;
    setFirstRunSettings(payload);
    const llm = payload.sections?.llm || {};
    const providerChoices = Object.keys(llm.provider_model_choices || {});
    const savedProvider = String(llm.provider || "").trim();
    const providerPersisted = typeof llm.provider_persisted === "boolean" ? llm.provider_persisted : Boolean(savedProvider);
    const provider = savedProvider && savedProvider !== "unconfigured" && providerPersisted
      ? savedProvider
      : providerChoices.includes("openai")
        ? "openai"
        : providerChoices[0] || "";
    const savedModel = typeof llm.model_persisted === "boolean" ? (llm.model_persisted ? llm.model : "") : llm.model;
    const model = String(savedModel || llm.provider_default_models?.[provider] || llm.provider_model_choices?.[provider]?.[0] || "").trim();
    setFirstRunLlm((current) => current.provider
      ? current
      : {
          provider,
          model,
          custom_base_url: "",
          ollama_base_url: "",
          custom_api_format: "openai",
        });
  };

  const firstRunCredentialPayload = (): Record<string, unknown> => ({
    provider: firstRunLlm.provider,
    model: firstRunLlm.model,
    api_key: firstRunCredential,
    custom_base_url: firstRunLlm.custom_base_url,
    ollama_base_url: firstRunLlm.ollama_base_url,
    custom_api_format: firstRunLlm.custom_api_format,
  });

  const validateFirstRunModel = async () => {
    if (firstRunBusy || !firstRunValidationRequired) return;
    const signature = firstRunValidationSignature;
    setFirstRunBusy(true);
    setFirstRunError("");
    setFirstRunMessage("");
    setFirstRunValidation({ status: "validating", signature, message: "Validating hosted provider key..." });
    try {
      const validation = await verifyLlmCredential(firstRunCredentialPayload(), token, setToken);
      if (!validation.ok) {
        setFirstRunValidation({ status: "invalid", signature, message: validation.message });
        setFirstRunError(`Validation failed: ${validation.message}`);
        return;
      }
      setFirstRunValidation({ status: "valid", signature, message: validation.message || "Hosted provider key validated." });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not validate model credential.";
      setFirstRunValidation({ status: "invalid", signature, message });
      setFirstRunError(message);
    } finally {
      setFirstRunBusy(false);
    }
  };

  const saveFirstRunModel = async (event: FormEvent) => {
    event.preventDefault();
    if (firstRunBusy) return;
    if (firstRunValidationRequired && currentFirstRunValidation.status !== "valid") {
      setFirstRunError("Validate the hosted provider key before saving and entering Armorer.");
      setFirstRunMessage("");
      return;
    }
    setFirstRunBusy(true);
    setFirstRunError("");
    setFirstRunMessage("");
    try {
      const res = await authorizedFetch("/api/vault/model-credentials", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(firstRunCredentialPayload()),
      }, { token, onTokenChange: setToken });
      const payload = (await res.json()) as FirstRunCredentialPayload;
      if (!res.ok || payload.ok === false) throw new Error(payload.message || "Could not save model credential.");
      setFirstRunCredential("");
      setFirstRunValidation(emptyLlmValidation);
      const collectorMessage = payload.collector?.ok
        ? ` Collector is online${payload.collector.endpoint ? ` at ${payload.collector.endpoint}` : ""}.`
        : payload.collector?.message
          ? ` Collector needs attention: ${payload.collector.message}`
          : "";
      setFirstRunMessage(`Armorer setup is ready.${collectorMessage} Opening the agent workspace.`);
      await loadFirstRunSettings();
      await loadOperationalContext();
    } catch (error) {
      setFirstRunError(error instanceof Error ? error.message : "Could not save model credential.");
    } finally {
      setFirstRunBusy(false);
    }
  };

  const startFirstRunCodexLogin = async () => {
    if (firstRunBusy) return;
    setFirstRunBusy(true);
    setFirstRunError("");
    setFirstRunMessage("");
    try {
      const res = await authorizedFetch("/api/settings/codex-login/start", { method: "POST" }, { token, onTokenChange: setToken });
      const payload = await res.json();
      if (!res.ok || payload.ok === false || !payload.job_id) throw new Error(payload.message || "Could not start Codex login.");
      setFirstRunCodexLoginJobId(String(payload.job_id));
      localStorage.setItem("armorer.activeJobId", String(payload.job_id));
      setFirstRunMessage(payload.message || "Codex login started. Open the job output for the device code.");
    } catch (error) {
      setFirstRunError(error instanceof Error ? error.message : "Could not start Codex login.");
    } finally {
      setFirstRunBusy(false);
    }
  };

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  useEffect(() => {
    managerMessagesRef.current = managerMessages;
  }, [managerMessages]);

  useEffect(() => {
    managerSessionsRef.current = managerSessions;
  }, [managerSessions]);

  useEffect(() => {
    return () => {
      for (const timer of Object.values(managerSessionSaveTimers.current)) {
        window.clearTimeout(timer);
      }
    };
  }, []);

  useEffect(() => {
    void loadInitialUiToken().then((value) => {
      setToken(value);
      void loadOperationalContext(value);
    });
    try {
      const rememberedSurface = localStorage.getItem(CHAT_SURFACE_KEY);
      if (rememberedSurface) {
        setSelectedSurfaceState(rememberedSurface === "openclaw" || rememberedSurface.toLowerCase() === "agent:openclaw" ? "manager" : rememberedSurface);
      }

      const rememberedInspector = localStorage.getItem(CHAT_INSPECTOR_KEY);
      if (rememberedInspector === "context" || rememberedInspector === "activity") {
        setInspectorModeState(rememberedInspector);
      } else if (rememberedInspector === "jobs" || rememberedInspector === "history") {
        setInspectorModeState("activity");
      }

      setRailOpenState(localStorage.getItem(CHAT_LEFT_RAIL_KEY) === "true");
      setInspectorOpenState(localStorage.getItem(CHAT_RIGHT_INSPECTOR_KEY) === "true");
      setRailWidth(clampNumber(Number(localStorage.getItem(CHAT_LEFT_RAIL_WIDTH_KEY) || DEFAULT_RAIL_WIDTH), MIN_RAIL_WIDTH, MAX_RAIL_WIDTH));
      setInspectorWidth(clampNumber(Number(localStorage.getItem(CHAT_RIGHT_INSPECTOR_WIDTH_KEY) || DEFAULT_INSPECTOR_WIDTH), MIN_INSPECTOR_WIDTH, MAX_INSPECTOR_WIDTH));
      setContextDrawerSeen(localStorage.getItem(CHAT_CONTEXT_DRAWER_SEEN_KEY) === "true");

      const remembered = localStorage.getItem(CHAT_SESSION_KEY) || makeSessionId();
      setSessionId(remembered);
      localStorage.setItem(CHAT_SESSION_KEY, remembered);

      const rawManagerSessions = JSON.parse(localStorage.getItem(MANAGER_HISTORY_KEY) || "[]");
      const storedManagerSessions = sortManagerSessionsByActivity(Array.isArray(rawManagerSessions)
        ? (rawManagerSessions as SavedSession[]).map((entry) => ({
            ...entry,
            title: String(entry.title || deriveSessionTitle(entry.messages || [])),
            updatedAt: Number(entry.updatedAt || 0),
            messages: Array.isArray(entry.messages) ? entry.messages : [],
          }))
        : []);
      managerSessionsRef.current = storedManagerSessions;
      setManagerSessions(storedManagerSessions);
      localStorage.setItem(MANAGER_HISTORY_KEY, JSON.stringify(storedManagerSessions));
      const matchingManagerSession = storedManagerSessions.find((entry) => entry.id === remembered);
      setManagerMessages(matchingManagerSession?.messages?.length ? matchingManagerSession.messages : defaultManagerMessages());
      authorizedFetch(`/api/chat/history?surface=manager&sessionId=${encodeURIComponent(remembered)}`, { cache: "no-store" }, { token, onTokenChange: setToken })
        .then((response) => response.json())
        .then((data) => {
          const serverSessions = sortManagerSessionsByActivity(Array.isArray(data?.sessions)
            ? (data.sessions as StoredChatSessionPayload[]).map((entry) => ({
                id: String(entry.id || entry.session_id || ""),
                title: String(entry.title || deriveSessionTitle(entry.messages || [])),
                updatedAt: Number(entry.updated_at || Date.now() / 1000) * 1000,
                messages: Array.isArray(entry.messages) ? entry.messages : [],
              })).filter((entry) => entry.id)
            : []);
          managerSessionsRef.current = serverSessions;
          setManagerSessions(serverSessions);
          try {
            localStorage.setItem(MANAGER_HISTORY_KEY, JSON.stringify(serverSessions));
          } catch {}
          if (!serverSessions.some((entry) => entry.id === remembered)) {
            setManagerMessages(defaultManagerMessages());
          }
          if (Array.isArray(data?.messages) && data.messages.length) {
            setManagerMessages(data.messages as ChatMessage[]);
          }
        })
        .catch(() => {
        });

      const rememberedOpenClaw = localStorage.getItem(OPENCLAW_SESSION_KEY) || "armorer-ui-chat";
      setOpenclawSessionId(rememberedOpenClaw);
      const rawOpenClawSessions = JSON.parse(localStorage.getItem(OPENCLAW_RECENT_SESSIONS_KEY) || "[]");
      const storedOpenClawSessions = Array.isArray(rawOpenClawSessions)
        ? rawOpenClawSessions.map((value) => String(value || "").trim()).filter(Boolean)
        : [];
      const nextRecentSessions = [
        rememberedOpenClaw,
        ...storedOpenClawSessions.filter((value) => value !== rememberedOpenClaw),
      ].slice(0, 10);
      setOpenclawRecentSessions(nextRecentSessions);
      localStorage.setItem(OPENCLAW_RECENT_SESSIONS_KEY, JSON.stringify(nextRecentSessions));
    } catch {
      setSessionId(makeSessionId());
    }
  }, []);

  useEffect(() => {
    if (!token.trim()) return;
    const interval = window.setInterval(() => void loadOperationalContext(), 12000);
    return () => window.clearInterval(interval);
  }, [token]);

  useEffect(() => {
    if (!setupRequired || firstRunSettings) return;
    void loadFirstRunSettings();
  }, [firstRunSettings, setupRequired, token]);

  useEffect(() => {
    try {
      localStorage.setItem(OPENCLAW_SESSION_KEY, openclawSessionId);
      const nextRecentSessions = [
        openclawSessionId,
        ...openclawRecentSessions.filter((value) => value !== openclawSessionId),
      ].filter(Boolean).slice(0, 10);
      setOpenclawRecentSessions(nextRecentSessions);
      localStorage.setItem(OPENCLAW_RECENT_SESSIONS_KEY, JSON.stringify(nextRecentSessions));
    } catch {}
  }, [openclawSessionId]);

  useEffect(() => {
    setAgentThreads((prev) => {
      const next = { ...prev };
      for (const agent of installedAgents) {
        if (!next[agent.alias]) next[agent.alias] = newAgentThread(agent.alias);
      }
      return next;
    });
  }, [installedAgents]);

  useEffect(() => {
    if (!installedAgents.length) return;
    let cancelled = false;
    for (const agent of installedAgents) {
      const alias = agent.alias;
      authorizedFetch(`/api/chat/history?surface=${encodeURIComponent(`agent:${alias}`)}&sessionId=${encodeURIComponent(alias)}`, { cache: "no-store" }, { token, onTokenChange: setToken })
        .then((response) => response.json())
        .then((data) => {
          if (cancelled || !Array.isArray(data?.messages) || !data.messages.length) return;
          setAgentThreads((prev) => ({
            ...prev,
            [alias]: {
              ...(prev[alias] || newAgentThread(alias)),
              messages: data.messages as ChatMessage[],
            },
          }));
        })
        .catch(() => {
          // Agent command history is best-effort; keep the in-memory thread on failures.
        });
    }
    return () => {
      cancelled = true;
    };
  }, [installedAgents, token]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      for (const [alias, thread] of Object.entries(agentThreads)) {
        if (!thread.messages?.length) continue;
        void authorizedFetch("/api/chat/history", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            surface: `agent:${alias}`,
            sessionId: alias,
            title: `${alias} command thread`,
            messages: thread.messages,
          }),
        }, { token, onTokenChange: setToken }).catch(() => {
          // Do not interrupt the command UI if persistence is unavailable.
        });
      }
    }, 500);
    return () => window.clearTimeout(timer);
  }, [agentThreads]);

  const feedIsNearBottom = (node: HTMLDivElement) => node.scrollHeight - node.scrollTop - node.clientHeight < 96;

  const scrollFeedToLatest = (behavior: ScrollBehavior = "smooth") => {
    const node = feedRef.current;
    if (!node) return;
    node.scrollTo({ top: node.scrollHeight, behavior });
    feedNearBottomRef.current = true;
    forceNextScrollRef.current = false;
    setNewMessagesBelow(false);
  };

  const handleFeedScroll = () => {
    const node = feedRef.current;
    if (!node) return;
    const nearBottom = feedIsNearBottom(node);
    feedNearBottomRef.current = nearBottom;
    if (nearBottom) setNewMessagesBelow(false);
  };

  useEffect(() => {
    const node = feedRef.current;
    if (!node) return;
    if (isManagerIdle) {
      node.scrollTo({ top: 0, behavior: "auto" });
      setNewMessagesBelow(false);
      feedNearBottomRef.current = true;
      forceNextScrollRef.current = false;
      return;
    }
    if (forceNextScrollRef.current || feedNearBottomRef.current) {
      window.requestAnimationFrame(() => scrollFeedToLatest(forceNextScrollRef.current ? "auto" : "smooth"));
      return;
    }
    setNewMessagesBelow(true);
  }, [selectedSurface, sessionId, managerMessages, pendingAction, managerBusy, openclawMessages, openclawBusy, agentThreads, isManagerIdle]);

  useEffect(() => {
    const jobsToWatch = Object.entries(agentThreads)
      .map(([alias, state]) => ({ alias, jobId: state.lastJobId, status: state.lastJob?.status }))
      .filter((entry) => entry.jobId && !["completed", "failed"].includes(String(entry.status || "").toLowerCase()));

    if (!jobsToWatch.length) return;
    let cancelled = false;
    const pollMs = Number(localStorage.getItem("armorer.pollMs") || "1500");

    const poll = async () => {
      for (const entry of jobsToWatch) {
        try {
          const res = await authorizedFetch(`/api/jobs/${encodeURIComponent(String(entry.jobId))}`, undefined, { token, onTokenChange: setToken });
          if (!res.ok) continue;
          const payload = (await res.json()) as JobPayload;
          if (cancelled) return;
          setAgentThreads((prev) => {
            const current = prev[entry.alias];
            if (!current) return prev;
            const previousStatus = String(current.lastJob?.status || "").toLowerCase();
            const nextStatus = String(payload.status || "").toLowerCase();
            const shouldAppend = previousStatus !== nextStatus && ["completed", "failed"].includes(nextStatus);
            return {
              ...prev,
              [entry.alias]: {
                ...current,
                busy: !["completed", "failed"].includes(nextStatus),
                lastJob: payload,
                messages: shouldAppend
                  ? [
                      ...current.messages,
                      {
                        role: nextStatus === "completed" ? "assistant" : "system",
                        text: payload.recent_output?.slice(-8).join("\n") || payload.message || `Job ${nextStatus}.`,
                      },
                    ]
                  : current.messages,
              },
            };
          });
        } catch {}
      }
      if (!cancelled) window.setTimeout(poll, Number.isFinite(pollMs) && pollMs >= 500 ? pollMs : 1500);
    };

    void poll();
    return () => {
      cancelled = true;
    };
  }, [agentThreads]);

  useEffect(() => {
    if (!token.trim() || !isOpenClawSurface) return;
    let cancelled = false;
    authorizedFetch(`/api/openclaw/chat/history?sessionId=${encodeURIComponent(openclawSessionId)}`, undefined, {
      token,
      onTokenChange: setToken,
    })
      .then((r) => r.json())
      .then((data) => {
        if (cancelled) return;
        const history = Array.isArray(data?.messages) ? (data.messages as ChatMessage[]) : [];
        setOpenclawMessages(
          history.length
            ? history
            : [{ role: "system", text: "No OpenClaw transcript exists for this session yet. Send a message to start one." }],
        );
        setOpenclawError("");
      })
      .catch((error) => {
        if (cancelled) return;
        setOpenclawError(error instanceof Error ? error.message : "Could not load OpenClaw history.");
      });
    return () => {
      cancelled = true;
    };
  }, [isOpenClawSurface, openclawSessionId, token]);

  const updateAgentThread = (alias: string, updater: (current: AgentThreadState) => AgentThreadState) => {
    setAgentThreads((prev) => ({
      ...prev,
      [alias]: updater(prev[alias] || newAgentThread(alias)),
    }));
  };

  const revealContextAfterUserMessage = () => {
    if (typeof window === "undefined") return;
    if (window.innerWidth >= 1024) {
      setRailOpen(true);
      setInspectorOpen(true);
      return;
    }
    if (!contextDrawerSeen) {
      setInspectorMode("context");
      setInspectorOpen(true);
      setContextDrawerSeen(true);
      try {
        localStorage.setItem(CHAT_CONTEXT_DRAWER_SEEN_KEY, "true");
      } catch {}
    }
  };

  const watchManagerRun = (runId: string, originSessionId: string) => {
    const id = runId.trim();
    const targetSessionId = originSessionId.trim();
    if (!id || !targetSessionId || activeRunWatchers.current.has(id)) return;
    setManagerSessionBusy(targetSessionId, true);
    setManagerSessionActiveRun(targetSessionId, id);
    let lastEventId = 0;
    let assistantBuffer = "";
    let assistantTextSoFar = "";
    let flushTimer: number | null = null;
    let workstreamDetails: string[] = [];
    let lastProgressLine = "";
    let pollTimer: number | null = null;
    let eventSource: EventSource | null = null;
    let stopped = false;
    const assistantStreamId = `agent-run:${id}:assistant`;
    const workstreamStreamId = `agent-run:${id}:workstream`;

    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (flushTimer) { window.clearTimeout(flushTimer); flushTimer = null; }
      if (pollTimer) { window.clearTimeout(pollTimer); pollTimer = null; }
      if (eventSource) { eventSource.close(); eventSource = null; }
      activeRunWatchers.current.delete(id);
    };
    const finish = () => {
      flushBuffers();
      stop();
      setManagerSessionBusy(targetSessionId, false);
      setManagerSessionActiveRun(targetSessionId, null);
      updateManagerSessionMessages(targetSessionId, (messages) => messages.map((message) => (
        message.kind === "workstream" && !message.done
          ? { ...message, done: true }
          : message
      )), { persist: false });
      void loadOperationalContext();
    };
    activeRunWatchers.current.set(id, stop);

    const appendProgress = (text: string, detail?: string) => {
      const clean = text.replace(/\s+/g, " ").trim();
      if (!clean || clean === lastProgressLine) return;
      lastProgressLine = clean;
      updateWorkstream(clean, false, detail);
    };
    const updateAssistantStream = (text: string) => {
      const clean = text.trim();
      if (!clean) return;
      updateManagerSessionMessages(targetSessionId, (messages) => {
        const index = messages.findIndex((message) => message.streamId === assistantStreamId);
        if (index === -1) return [...messages, { role: "assistant", text: clean, streamId: assistantStreamId }];
        const next = [...messages];
        next[index] = { ...next[index], text: clean };
        return next;
      });
    };
    const updateWorkstream = (line: string, done = false, detail?: string) => {
      const clean = line.replace(/\s+/g, " ").trim();
      if (!clean) return;
      const detailText = (detail || clean).trim();
      if (detailText && !workstreamDetails.includes(detailText)) workstreamDetails = [...workstreamDetails, detailText].slice(-12);
      const details = workstreamDetails.join("\n");
      updateManagerSessionMessages(targetSessionId, (messages) => {
        const index = messages.findIndex((message) => message.streamId === workstreamStreamId);
        const message: ChatMessage = { role: "system", kind: "workstream", text: clean, details, streamId: workstreamStreamId, done };
        if (index === -1) return [...messages, message];
        const next = [...messages];
        next[index] = { ...message, done: done || next[index].done };
        return next;
      });
    };
    const flushBuffers = () => {
      if (flushTimer) window.clearTimeout(flushTimer);
      flushTimer = null;
      const assistantText = assistantBuffer;
      assistantBuffer = "";
      if (assistantText) {
        assistantTextSoFar = `${assistantTextSoFar}${assistantText}`;
        updateAssistantStream(assistantTextSoFar);
      }
    };
    const scheduleFlush = () => {
      if (flushTimer) return;
      flushTimer = window.setTimeout(flushBuffers, 450);
    };
    const handleEvent = (event: AgentRunEventPayload) => {
      lastEventId = Math.max(lastEventId, Number(event.id || 0));
      const category = String(event.category || "");
      const rawMessage = String(event.message || "");
      const message = rawMessage.trim();
      if (category === "assistant_text") {
        assistantBuffer += rawMessage;
        scheduleFlush();
        return;
      }
      if (!message && !["tool_start", "tool_result"].includes(category)) return;
      if (category === "thinking") {
        updateWorkstream(agentRunThinkingLine(event));
        scheduleFlush();
        return;
      }
      flushBuffers();
      const progress = agentRunProgressLine(event);
      if (category === "transport_error" || category === "debug") {
        if (progress) appendProgress(progress, agentRunDiagnosticDetail(event));
        return;
      }
      const permissionAction = uiActionFromPermissionEvent(event);
      if (permissionAction) {
        setManagerSessionAction(targetSessionId, permissionAction);
        updateWorkstream("Waiting for approval.", true);
      }
      if (category === "final") {
        const runtimeNotice = codexSessionRuntimeNotice(message);
        if (runtimeNotice) {
          showRuntimeNotice(runtimeNotice);
          updateManagerSessionMessages(targetSessionId, (messages) => [...messages, { role: "system", text: runtimeNotice.detail }], { persist: false });
          window.setTimeout(finish, 0);
          return;
        }
        const status = String(event.payload?.status || "").toLowerCase();
        updateWorkstream(status === "waiting_permission" ? "Waiting for approval." : "Finished.", true);
        if (!assistantTextSoFar.trim() || message.length > assistantTextSoFar.trim().length) {
          assistantTextSoFar = message;
          updateAssistantStream(message);
        }
        window.setTimeout(finish, 0);
      } else if (category === "tool_result") {
        if (progress) appendProgress(progress);
      } else if (progress) {
        appendProgress(progress);
      }
    };

    const pollFallback = async () => {
      if (stopped) return;
      try {
        const res = await authorizedFetch(`/api/agent-runs/${encodeURIComponent(id)}/events?after=${lastEventId}`, { cache: "no-store" }, { token, onTokenChange: setToken });
        const payload = await res.json();
        if (stopped) return;
        if (Array.isArray(payload?.events)) payload.events.forEach(handleEvent);
        if (payload?.terminal || payload?.completed_at || isTerminalAgentRunStatus(String(payload?.status || ""))) {
          finish();
          return;
        }
      } catch {
        if (stopped) return;
      }
      pollTimer = window.setTimeout(pollFallback, 1500);
    };

    try {
      eventSource = new EventSource(`/api/agent-runs/${encodeURIComponent(id)}/stream`);
      eventSource.addEventListener("event", (raw) => {
        try {
          handleEvent(JSON.parse((raw as MessageEvent).data) as AgentRunEventPayload);
        } catch {}
      });
      eventSource.addEventListener("done", finish);
      eventSource.addEventListener("error", () => {
        if (eventSource) { eventSource.close(); eventSource = null; }
        if (!stopped) void pollFallback();
      });
    } catch {
      void pollFallback();
    }
  };

  const reattachManagerRun = async (targetSessionId: string) => {
    const target = targetSessionId.trim();
    if (!target) return;
    try {
      const res = await authorizedFetch(`/api/active-agent-run?surface=manager&sessionId=${encodeURIComponent(target)}`, { cache: "no-store" }, { token, onTokenChange: setToken });
      const payload = await safeJsonResponse<ActiveRunLookupPayload>(res, "Could not inspect active Armorer run.");
      const runId = String(payload?.run?.run_id || payload?.active?.run_id || "").trim();
      const status = String(payload?.run?.status || "").toLowerCase();
      const isLive = Boolean(runId && payload?.active?.active && !payload?.run?.completed_at && !isTerminalAgentRunStatus(status));
      if (!isLive) {
        setManagerSessionBusy(target, false);
        if (!runId || managerActiveRunIds[target] === runId) setManagerSessionActiveRun(target, null);
        return;
      }
      if (activeRunWatchers.current.has(runId)) return;
      setManagerSessionBusy(target, true);
      setManagerSessionActiveRun(target, runId);
      updateManagerSessionMessages(target, (messages) => {
        const text = `Reconnected to active run ${shortRunId(runId)}.`;
        return messages.some((message) => message.role === "system" && message.text === text)
          ? messages
          : [...messages, { role: "system", text }];
      }, { persist: false });
      watchManagerRun(runId, target);
    } catch {
      // Active-run recovery is best-effort; normal chat history still loads.
    }
  };

  useEffect(() => {
    if (!sessionId || selectedSurface !== "manager") return;
    void reattachManagerRun(sessionId);
  }, [sessionId, selectedSurface, token]);

  const sendManagerPrompt = async (nextPrompt: string, options: SendManagerPromptOptions = {}) => {
    const trimmed = nextPrompt.trim();
    if (!trimmed) return;
    const originSessionId = sessionIdRef.current || sessionId;
    if (!originSessionId) return;
    const displayText = String(options.displayText || trimmed).trim();
    if (managerBusy && !options.fromQueue) {
      if (options.sensitiveInput) {
        updateManagerSessionMessages(originSessionId, (messages) => [
          ...messages,
          { role: "system", text: "Armorer is still working. Submit the requested sensitive value after the current run finishes." },
        ], { persist: false });
        return;
      }
      queueManagerPrompt(originSessionId, { prompt: trimmed, displayText, intent: options.intent });
      setManagerPrompt("");
      revealContextAfterUserMessage();
      return;
    }
    if (managerBusy) return;
    const history = originSessionId === sessionIdRef.current
      ? managerMessagesRef.current
      : managerSessionsRef.current.find((entry) => entry.id === originSessionId)?.messages || [];
    const recoveryRunId = typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `recovery-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

    setManagerSessionBusy(originSessionId, true);
    forceNextScrollRef.current = true;
    if (options.appendUserMessage !== false) {
      updateManagerSessionMessages(originSessionId, (messages) => [
        ...messages,
        { role: "user", text: displayText },
        { role: "system", kind: "recovery", text: "", recoveryRunId, streamId: `recovery:${recoveryRunId}` },
      ], { forceScroll: true });
    }
    setManagerPrompt("");
    revealContextAfterUserMessage();

    try {
      const res = await authorizedFetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: trimmed,
          displayText,
          surface: "manager",
          sessionId: originSessionId,
          runId: recoveryRunId,
          history: redactedHistory(history),
          ...(options.intent ? { intent: options.intent } : {}),
          ...(options.actionResponse ? { actionResponse: options.actionResponse } : {}),
          ...(options.sensitiveInput ? { sensitiveInput: options.sensitiveInput } : {}),
        }),
      }, { token, onTokenChange: setToken });
      const data = await safeJsonResponse<ChatResponse>(res, res.ok ? "Armorer returned an empty response." : "Armorer API request failed without a JSON response.");
      const runtimeFailure = sqliteRuntimeNotice(data);
      if (!res.ok && runtimeFailure) {
        showRuntimeNotice(runtimeFailure);
        setManagerSessionBusy(originSessionId, false);
        return;
      }
      if (!res.ok) {
        updateManagerSessionMessages(originSessionId, (messages) => [...messages, { role: "system", text: data?.message || "Chat request failed." }]);
        setManagerSessionBusy(originSessionId, false);
        return;
      }
      const runId = String(data?.ui_action?.run_id || data?.data?.run_id || "").trim();
      if (data?.recovery_chain?.triggered) {
        updateManagerSessionMessages(originSessionId, (messages) => {
          const index = messages.findIndex((message) => message.streamId === `recovery:${recoveryRunId}`);
          if (index === -1) return [...messages, { role: "system", kind: "recovery", text: "", recoveryRunId, recoveryChain: data.recovery_chain }];
          const next = [...messages];
          next[index] = { ...next[index], recoveryChain: data.recovery_chain };
          return next;
        }, { persist: false });
      }
      if (runId) {
        setManagerSessionAction(originSessionId, null);
        watchManagerRun(runId, originSessionId);
        return;
      }
      const reply = data?.message || (res.ok ? "No response." : "Chat request failed.");
      updateManagerSessionMessages(originSessionId, (messages) => [...messages, { role: "assistant", text: reply }]);
      setManagerSessionAction(originSessionId, isPendingUiAction(data?.ui_action) ? data.ui_action : null);
      setManagerSessionBusy(originSessionId, false);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Chat request failed.";
      updateManagerSessionMessages(originSessionId, (messages) => [...messages, { role: "system", text: detail }]);
      setManagerSessionBusy(originSessionId, false);
    }
  };

  const interruptManagerRun = async (targetSessionId: string, runId: string) => {
    const target = targetSessionId.trim();
    const id = runId.trim();
    if (!target || !id || managerRunControlBusy[id]) return;
    const reason = "Interrupted from Armorer UI.";
    setManagerRunControlBusy((current) => ({ ...current, [id]: "interrupt" }));
    try {
      const res = await authorizedFetch(`/api/agent-runs/${encodeURIComponent(id)}/interrupt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason }),
      }, { token, onTokenChange: setToken });
      const data = await safeJsonResponse<{ ok?: boolean; message?: string }>(res, "Interrupt request failed.");
      activeRunWatchers.current.get(id)?.();
      setManagerSessionBusy(target, false);
      setManagerSessionActiveRun(target, null);
      updateManagerSessionMessages(target, (messages) => [
        ...messages,
        { role: "system", text: data?.message || reason },
      ]);
      void loadOperationalContext();
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Interrupt request failed.";
      updateManagerSessionMessages(target, (messages) => [...messages, { role: "system", text: detail }], { persist: false });
    } finally {
      setManagerRunControlBusy((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
    }
  };

  const steerManagerRun = async (
    targetSessionId: string,
    runId: string,
    guidanceOverride?: string,
    options: { appendUserMessage?: boolean } = {},
  ) => {
    const target = targetSessionId.trim();
    const id = runId.trim();
    const guidance = String(guidanceOverride ?? managerSteeringDrafts[target] ?? "").trim();
    if (!target || !id || !guidance || managerRunControlBusy[id]) return;
    setManagerRunControlBusy((current) => ({ ...current, [id]: "steer" }));
    try {
      const res = await authorizedFetch(`/api/agent-runs/${encodeURIComponent(id)}/steer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ guidance }),
      }, { token, onTokenChange: setToken });
      const data = await safeJsonResponse<{ ok?: boolean; message?: string }>(res, "Steering request failed.");
      if (!res.ok || data?.ok === false) throw new Error(data?.message || "Steering request failed.");
      setManagerSteeringDrafts((current) => ({ ...current, [target]: "" }));
      if (guidanceOverride !== undefined) setManagerPrompt("");
      forceNextScrollRef.current = true;
      updateManagerSessionMessages(target, (messages) => {
        const nextMessages = options.appendUserMessage === false
          ? messages
          : [...messages, { role: "user" as const, text: guidance }];
        return [
          ...nextMessages,
          { role: "system", text: data?.message || "Steering guidance was recorded." },
        ];
      }, { persist: false, forceScroll: true });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Steering request failed.";
      updateManagerSessionMessages(target, (messages) => [...messages, { role: "system", text: detail }], { persist: false });
    } finally {
      setManagerRunControlBusy((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
    }
  };

  const submitPendingActionChoice = async (action: UiAction, choice: UiActionChoice) => {
    const target = sessionIdRef.current || sessionId;
    if (!target) return;
    const actionType = normalizeActionType(action);
    const displayText = `${actionType === "approve_agent_action" ? "Permission" : "UI selection"}: ${choice.label}`;
    setManagerSessionAction(target, null);
    if (actionType === "approve_agent_action") {
      const runId = String(action.run_id || managerActiveRunIds[target] || "").trim();
      if (!runId) {
        updateManagerSessionMessages(target, (messages) => [...messages, { role: "system", text: "Armorer could not find the run that requested approval." }], { persist: false });
        return;
      }
      try {
        const decision = choice.value === "deny" ? "deny" : "approve";
        const res = await authorizedFetch(`/api/agent-runs/${encodeURIComponent(runId)}/approve`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            approval_id: action.approval_id || "",
            approval_binding: action.approval_binding || "",
            tool_name: action.tool_name || "",
            scope: choice.value === "run" ? "run" : "once",
            decision,
          }),
        }, { token, onTokenChange: setToken });
        const data = await safeJsonResponse<{ ok?: boolean; message?: string }>(res, "Approval request failed.");
        if (!res.ok || data?.ok === false) throw new Error(data?.message || "Approval request failed.");
        updateManagerSessionMessages(target, (messages) => [
          ...messages,
          { role: "user", text: displayText },
          { role: "system", text: data?.message || "Permission response recorded." },
        ], { persist: false, forceScroll: true });
        if (decision === "approve") {
          void sendManagerPrompt("Structured permission approval continuation.", {
            displayText: "Continuing after permission approval.",
            intent: { type: "ui_action_response" },
            actionResponse: {
              type: action.type,
              decision,
              run_id: runId,
              approval_id: action.approval_id || "",
              approval_binding: action.approval_binding || "",
              tool_name: action.tool_name || "",
              scope: choice.value === "run" ? "run" : "once",
              choice_id: choice.id || choice.key,
              choice_value: choice.value,
              choice_label: choice.label,
            },
            appendUserMessage: false,
          });
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : "Approval request failed.";
        updateManagerSessionMessages(target, (messages) => [...messages, { role: "system", text: detail }], { persist: false });
      }
      return;
    }
    void sendManagerPrompt("Structured UI action response.", {
      displayText,
      intent: { type: "ui_action_response" },
      actionResponse: {
        type: action.type,
        choice_id: choice.id || choice.key,
        choice_value: choice.value,
        choice_label: choice.label,
      },
    });
  };

  const submitPendingConfirmation = (action: UiAction, accepted: boolean) => {
    const target = sessionIdRef.current || sessionId;
    if (!target) return;
    setManagerSessionAction(target, null);
    void sendManagerPrompt("Structured UI action response.", {
      displayText: `UI confirmation: ${accepted ? "yes" : "no"}`,
      intent: { type: "ui_action_response" },
      actionResponse: {
        type: action.type,
        accepted,
        choice_id: accepted ? actionChoices(action)[0]?.id || actionChoices(action)[0]?.key || "confirm" : actionChoices(action)[1]?.id || actionChoices(action)[1]?.key || "cancel",
        choice_value: accepted ? "confirm" : "cancel",
      },
    });
  };

  useEffect(() => {
    if (!sessionId || selectedSurface !== "manager" || managerBusy) return;
    const queue = managerQueuedPrompts[sessionId] || [];
    const next = queue[0];
    if (!next) return;
    setManagerQueuedPrompts((current) => {
      const remaining = (current[sessionId] || []).slice(1);
      const updated = { ...current };
      if (remaining.length) updated[sessionId] = remaining;
      else delete updated[sessionId];
      return updated;
    });
    void sendManagerPrompt(next.prompt, {
      displayText: next.displayText,
      intent: next.intent,
      appendUserMessage: false,
      fromQueue: true,
    });
  }, [managerBusy, managerQueuedPrompts, selectedSurface, sessionId]);

  useEffect(() => {
    if (!sessionId || managerBusy) return;
    if (vaultRuntime?.model?.ready !== true) return;
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("intent") !== "install-agent") return;
    const agent = String(params.get("agent") || "").trim();
    if (!agent) return;
    const alias = String(params.get("alias") || agent).trim() || agent;
    const installSession = String(params.get("installSession") || `${agent}:${alias}`).trim();
    const consumedKey = `${CHAT_CONSUMED_INTENT_PREFIX}.${installSession}`;
    try {
      if (localStorage.getItem(consumedKey)) return;
      localStorage.setItem(consumedKey, "true");
    } catch {
      // In private storage contexts we still consume it once for this render.
    }
    openOperatorContext();
    void sendManagerPrompt(installIntentPrompt(agent, alias), {
      displayText: `Install and set up ${agent} as ${alias} with Armorer.`,
      intent: { type: "install_agent", agent, alias },
    });
  }, [managerBusy, sessionId, vaultRuntime?.model?.ready]);

  const sendOpenClawPrompt = async (nextPrompt: string) => {
    const trimmed = nextPrompt.trim();
    if (!trimmed || openclawBusy) return;
    setOpenclawBusy(true);
    setOpenclawError("");
    setOpenclawMessages((prev) => [...prev, { role: "user", text: trimmed }]);
    setOpenclawPrompt("");
    revealContextAfterUserMessage();
    try {
      const res = await authorizedFetch("/api/openclaw/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: trimmed, sessionId: openclawSessionId }),
      }, { token, onTokenChange: setToken });
      const data = await res.json();
      if (!res.ok) {
        const detail = data?.detail || data?.message || "OpenClaw chat failed.";
        setOpenclawError(detail);
        setOpenclawMessages((prev) => [...prev, { role: "system", text: detail }]);
        return;
      }
      const history = Array.isArray(data?.history) ? (data.history as ChatMessage[]) : [];
      if (history.length) {
        setOpenclawMessages(history);
      } else {
        const reply = String(data?.message || "").trim() || "No reply.";
        setOpenclawMessages((prev) => [...prev, { role: "assistant", text: reply }]);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : "OpenClaw chat failed.";
      setOpenclawError(detail);
      setOpenclawMessages((prev) => [...prev, { role: "system", text: detail }]);
    } finally {
      setOpenclawBusy(false);
    }
  };

  const sendAgentCommand = async (agent: InstalledAgent, command?: string) => {
    const nextCommand = String(command || "").trim();
    const current = agentThreads[agent.alias] || newAgentThread(agent.alias);
    if (current.busy) return;
    const isNanoClawAgent = String(agent.agent_id || "").toLowerCase() === "nanoclaw";
    const commandPayload = isNanoClawAgent && nextCommand
      ? { mode: "foreground", command: ["corepack", "pnpm", "run", "chat", nextCommand] }
      : { mode: "background" };

    updateAgentThread(agent.alias, (thread) => ({
      ...thread,
      busy: true,
      pendingCommand: "",
      messages: [...thread.messages, { role: "user", text: nextCommand ? nextCommand : "Run default command" }],
    }));
    revealContextAfterUserMessage();

    try {
      const res = await authorizedFetch("/api/actions/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent: agent.alias,
          ...commandPayload,
        }),
      }, { token, onTokenChange: setToken });
      const data = await res.json();
      if (!res.ok) {
        updateAgentThread(agent.alias, (thread) => ({
          ...thread,
          busy: false,
          messages: [...thread.messages, { role: "system", text: data?.detail || data?.message || `Could not run ${commandSummary(nextCommand)}.` }],
        }));
        return;
      }
      const jobId = String(data?.job_id || "");
      if (jobId) {
        try {
          localStorage.setItem("armorer.activeJobId", jobId);
        } catch {
          // Ignore storage errors.
        }
      }
      updateAgentThread(agent.alias, (thread) => ({
        ...thread,
        lastJobId: jobId || thread.lastJobId,
        lastJob: jobId
          ? {
              job_id: jobId,
              status: "running",
              phase: "queued",
              message: data?.message || `Started ${commandSummary(nextCommand)}.`,
            }
          : thread.lastJob,
        messages: [
          ...thread.messages,
          {
            role: "assistant",
            text: jobId
              ? `Started ${commandSummary(nextCommand)}. Tracking job ${jobId.slice(0, 8)}.`
              : data?.message || `Requested ${commandSummary(nextCommand)}.`,
          },
        ],
      }));
      void loadOperationalContext();
    } catch (error) {
      const detail = error instanceof Error ? error.message : `Could not run ${commandSummary(nextCommand)}.`;
      updateAgentThread(agent.alias, (thread) => ({
        ...thread,
        busy: false,
        messages: [...thread.messages, { role: "system", text: detail }],
      }));
    }
  };

  const switchManagerSession = (nextSessionId: string) => {
    const found = managerSessions.find((entry) => entry.id === nextSessionId);
    forceNextScrollRef.current = true;
    setNewMessagesBelow(false);
    setSessionId(nextSessionId);
    setManagerMessages(found?.messages?.length ? found.messages : defaultManagerMessages());
    setManagerPrompt("");
    try {
      localStorage.setItem(CHAT_SESSION_KEY, nextSessionId);
    } catch {
      // Ignore storage errors.
    }
  };

  const renameManagerSession = async (targetSessionId: string) => {
    const found = managerSessions.find((entry) => entry.id === targetSessionId);
    const nextTitle = window.prompt("Rename chat", found?.title || "");
    if (!nextTitle?.trim()) return;
    try {
      const res = await authorizedFetch("/api/chat/history", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ surface: "manager", sessionId: targetSessionId, title: nextTitle.trim() }),
      }, { token, onTokenChange: setToken });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.message || "Rename failed.");
      setManagerSessions((current) => {
        const next = sortManagerSessionsByActivity(current.map((entry) => entry.id === targetSessionId ? { ...entry, title: nextTitle.trim() } : entry));
        managerSessionsRef.current = next;
        try {
          localStorage.setItem(MANAGER_HISTORY_KEY, JSON.stringify(next));
        } catch {
          // Ignore local cache errors.
        }
        return next;
      });
    } catch (error) {
      setManagerMessages((current) => [
        ...current,
        { role: "system", text: error instanceof Error ? error.message : "Could not rename chat." },
      ]);
    }
  };

  const deleteManagerSession = async (targetSessionId: string) => {
    const found = managerSessions.find((entry) => entry.id === targetSessionId);
    if (!window.confirm(`Delete "${found?.title || "this chat"}"? This removes it from Armorer chat history.`)) return;
    try {
      const res = await authorizedFetch(`/api/chat/history?surface=manager&sessionId=${encodeURIComponent(targetSessionId)}`, {
        method: "DELETE",
      }, { token, onTokenChange: setToken });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.message || "Delete failed.");
      const nextSessions = sortManagerSessionsByActivity(managerSessions.filter((entry) => entry.id !== targetSessionId));
      setManagerSessionAction(targetSessionId, null);
      managerSessionsRef.current = nextSessions;
      setManagerSessions(nextSessions);
      try {
        localStorage.setItem(MANAGER_HISTORY_KEY, JSON.stringify(nextSessions));
      } catch {
        // Ignore local cache errors.
      }
      if (sessionId === targetSessionId) {
        const next = nextSessions[0];
        if (next) {
          setSessionId(next.id);
          setManagerMessages(next.messages?.length ? next.messages : defaultManagerMessages());
          localStorage.setItem(CHAT_SESSION_KEY, next.id);
        } else {
          startFresh();
        }
      }
    } catch (error) {
      setManagerMessages((current) => [
        ...current,
        { role: "system", text: error instanceof Error ? error.message : "Could not delete chat." },
      ]);
    }
  };

  const startFresh = () => {
    const next = makeSessionId();
    forceNextScrollRef.current = true;
    setNewMessagesBelow(false);
    setSessionId(next);
    setManagerMessages([{ role: "system", text: "Started a new manager session. Previous history remains available in the left history rail." }]);
    setManagerPrompt("");
    try {
      localStorage.setItem(CHAT_SESSION_KEY, next);
    } catch {
      // Ignore storage errors.
    }
  };

  const startFreshOpenClawSession = () => {
    setOpenclawSessionId(`openclaw-${makeSessionId()}`);
    setOpenclawMessages([{ role: "system", text: "Started a new OpenClaw chat. The previous transcript remains available in recent sessions." }]);
    setOpenclawError("");
    setOpenclawPrompt("");
  };

  const askAboutJob = (job: JobPayload) => {
    setSelectedSurface("manager");
    setInspectorMode("activity");
    setInspectorOpen(true);
    void sendManagerPrompt([
      `Analyze job ${job.job_id}: status, phase, message, recent output.`,
      `Status: ${job.status || "unknown"}`,
      `Phase: ${job.phase || "unknown"}`,
      `Type: ${job.type || "task"}`,
      `Message: ${job.message || "none"}`,
      job.recent_output?.length ? `Recent output:\n${job.recent_output.slice(-12).join("\n")}` : "Recent output: none",
      "Recommend the next action.",
    ].join("\n"));
  };

  const askAboutAlert = (alert: AlertItem) => {
    setSelectedSurface("manager");
    setInspectorMode("activity");
    setInspectorOpen(true);
    void sendManagerPrompt([
      `Analyze alert ${alert.id || alert.primary_flag || "latest"}: severity, affected agent, evidence, and recommended next action.`,
      `Agent: ${alert.agent || "unknown"}`,
      `Severity: ${alert.severity || "unknown"}`,
      `Status: ${alert.status || "unknown"}`,
      `Flags: ${(alert.flags || [alert.primary_flag]).filter(Boolean).join(", ") || "none"}`,
      alert.input_preview ? `Input preview: ${alert.input_preview}` : "",
      alert.output_preview ? `Output preview: ${alert.output_preview}` : "",
    ].filter(Boolean).join("\n"));
  };

  const askAboutRuntimeEvent = (event: RuntimeEventPayload) => {
    setSelectedSurface("manager");
    setInspectorMode("activity");
    setInspectorOpen(true);
    void sendManagerPrompt([
      `Analyze runtime event ${event.id || "latest"}: explain what happened, whether action is needed, and what to inspect next.`,
      `Agent: ${event.agent_alias || "unknown"}`,
      `Type: ${event.event_type || "event"}`,
      `Subtype: ${event.subtype || "unknown"}`,
      `Severity: ${event.severity || "unknown"}`,
      `Verdict: ${event.verdict || "unknown"}`,
      event.path ? `Path: ${event.path}` : "",
      event.dst_host || event.dst_ip ? `Destination: ${event.dst_host || event.dst_ip}` : "",
    ].filter(Boolean).join("\n"));
  };

  const currentTitle = selectedSurface === "manager"
    ? "Armorer Manager"
    : isOpenClawSurface
      ? "OpenClaw"
      : selectedAgent?.alias || "Agent";
  const currentSubtitle = selectedSurface === "manager"
    ? "Central orchestration thread"
    : isOpenClawSurface
      ? "Advanced gateway thread"
      : selectedAgent
        ? "Managed command thread"
        : "Select a surface";
  const currentBusy = selectedSurface === "manager" ? managerBusy : isOpenClawSurface ? openclawBusy : Boolean(selectedThread?.busy);
  const cockpitStyle = {
    "--armorer-cockpit-columns": cockpitGridColumns(railOpen, inspectorOpen, railWidth, inspectorWidth),
  } as CSSProperties;

  const stateStrip = [
    { label: "Model", value: status?.llm?.provider || "unconfigured", ok: Boolean(status?.llm?.credential_present || vaultRuntime?.model?.ready) },
    { label: "Gateway", value: vaultRuntime?.gateway?.status || "unknown", ok: Boolean(vaultRuntime?.gateway?.ready) },
    { label: "Channel", value: status?.channels?.runtime?.live_adapters?.join(", ") || "none", ok: Boolean(status?.channels?.runtime?.started) },
    { label: "Jobs", value: attentionJobs.length ? `${attentionJobs.length} attention` : `${activeJobs.length} active`, ok: activeJobs.length === 0 && attentionJobs.length === 0, warn: activeJobs.length > 0 || attentionJobs.length > 0 },
    { label: "Action", value: pendingAction ? "waiting" : "clear", ok: !pendingAction, warn: Boolean(pendingAction) },
  ];

  let centerContent: ReactNode;
  if (selectedSurface === "manager") {
    centerContent = (
      <>
        <AgentWorkstream
          feedRef={feedRef}
          idle={isManagerIdle}
          showNewMessagesBelow={newMessagesBelow}
          onScroll={handleFeedScroll}
          onScrollToLatest={() => scrollFeedToLatest("auto")}
        >
          {isManagerIdle ? (
            <IdleAgentIntro />
          ) : (
            <>
              {runtimeNotice ? <RuntimeNoticeBanner notice={runtimeNotice} onClose={() => setRuntimeNotice(null)} /> : null}
              {showSetupBanner ? <SetupBanner /> : null}
              {managerMessages.map((message, index) => (
                <MessageEvent key={`manager-${message.role}-${index}`} message={message} speaker={message.role === "user" ? "You" : message.role === "assistant" ? "Armorer" : "System"} forceDoneWorkstream={!managerBusy} />
              ))}
            </>
          )}
          {pendingAction ? (
            <PendingActionPanel
              action={pendingAction}
              actionLabel={actionLabel}
              actionPrompt={actionPrompt}
              actionOptions={actionOptions}
              onSelect={(choice) => {
                void submitPendingActionChoice(pendingAction, choice);
              }}
              onConfirm={(accepted) => {
                submitPendingConfirmation(pendingAction, accepted);
              }}
              onSecretSubmit={(value) => {
                setManagerSessionAction(sessionIdRef.current || sessionId, null);
                void sendManagerPrompt(`Sensitive value provided for: ${actionPrompt}`, {
                  displayText: `${actionPrompt}\n[secret provided]`,
                  intent: { type: "ui_action_response" },
                  actionResponse: {
                    type: pendingAction.type,
                    sensitive_label: actionPrompt,
                  },
                  sensitiveInput: { label: actionPrompt, value },
                });
              }}
            />
          ) : null}
          {managerBusy ? <TypingEvent speaker="Armorer" /> : null}
        </AgentWorkstream>
        {managerActiveRunId ? (
          <ActiveRunStatusStrip
            runId={managerActiveRunId}
            queuedCount={managerQueuedPromptCount}
          />
        ) : null}
        <Composer
          value={managerPrompt}
          onChange={setManagerPrompt}
          onSubmit={() => void sendManagerPrompt(managerPrompt)}
          busy={managerBusy}
          activeRunId={managerActiveRunId}
          busyKind={managerRunBusyKind}
          queuedCount={managerQueuedPromptCount}
          onStop={() => void interruptManagerRun(sessionIdRef.current || sessionId, managerActiveRunId)}
          onSteerNow={() => void steerManagerRun(sessionIdRef.current || sessionId, managerActiveRunId, managerPrompt, { appendUserMessage: true })}
          queueWhileBusy
          disabled={!managerPrompt.trim()}
          placeholder={actionLabel === "text_input" ? "Type the value Armorer requested..." : "Ask Armorer to inspect, configure, repair, or coordinate..."}
          submitLabel={actionLabel === "text_input" ? "Submit" : "Send"}
          preface={actionLabel === "text_input" ? `Armorer is waiting for input: ${actionPrompt}` : ""}
          compact={isManagerIdle}
          suggestions={isManagerIdle ? IDLE_PROMPTS : []}
          onSuggestion={(prompt) => void sendManagerPrompt(prompt)}
        />
      </>
    );
  } else if (isOpenClawSurface) {
    centerContent = (
      <>
        <AgentWorkstream
          feedRef={feedRef}
          showNewMessagesBelow={newMessagesBelow}
          onScroll={handleFeedScroll}
          onScrollToLatest={() => scrollFeedToLatest("auto")}
        >
          {openclawError ? <Notice tone="danger">{openclawError}</Notice> : null}
          {openclawMessages.map((message, index) => (
            <MessageEvent key={`openclaw-${message.role}-${index}`} message={message} speaker={message.role === "user" ? "You" : message.role === "assistant" ? "OpenClaw" : "System"} />
          ))}
          {openclawBusy ? <TypingEvent speaker="OpenClaw" /> : null}
        </AgentWorkstream>
        <Composer
          value={openclawPrompt}
          onChange={setOpenclawPrompt}
          onSubmit={() => void sendOpenClawPrompt(openclawPrompt)}
          busy={openclawBusy}
          disabled={!openclawPrompt.trim()}
          placeholder="Message the OpenClaw gateway..."
          submitLabel="Send"
        />
      </>
    );
  } else if (selectedAgent && selectedThread) {
    centerContent = (
      <>
        <AgentWorkstream
          feedRef={feedRef}
          showNewMessagesBelow={newMessagesBelow}
          onScroll={handleFeedScroll}
          onScrollToLatest={() => scrollFeedToLatest("auto")}
        >
          {selectedThread.messages.map((message, index) => (
            <MessageEvent key={`${selectedAgent.alias}-${message.role}-${index}`} message={message} speaker={message.role === "user" ? "You" : message.role === "assistant" ? selectedAgent.alias : "System"} />
          ))}
          {selectedThread.lastJob ? <JobTimeline job={selectedThread.lastJob} /> : null}
          {selectedThread.busy ? <TypingEvent speaker={selectedAgent.alias} label="Running command" /> : null}
        </AgentWorkstream>
        <Composer
          value={selectedThread.pendingCommand}
          onChange={(value) => updateAgentThread(selectedAgent.alias, (thread) => ({ ...thread, pendingCommand: value }))}
          onSubmit={() => void sendAgentCommand(selectedAgent, selectedThread.pendingCommand)}
          busy={selectedThread.busy}
          disabled={!selectedThread.pendingCommand.trim()}
          placeholder={`Send a command to ${selectedAgent.alias}. Examples: status, doctor, configure.`}
          submitLabel="Run"
        />
      </>
    );
  } else {
    centerContent = <EmptySurface />;
  }

  if (!runtimeReadinessKnown) {
    return <AgentReadinessLoading />;
  }

  if (setupRequired) {
    return (
      <FirstRunSetupGate
        settings={firstRunSettings}
        llm={firstRunLlm}
        providerChoices={firstRunProviderChoices}
        modelChoices={firstRunModelChoices}
        credential={firstRunCredential}
        validation={currentFirstRunValidation}
        validationRequired={firstRunValidationRequired}
        busy={firstRunBusy}
        error={firstRunError}
        message={firstRunMessage}
        onCredentialChange={(value) => {
          setFirstRunCredential(value);
          setFirstRunValidation(emptyLlmValidation);
          setFirstRunError("");
          setFirstRunMessage("");
        }}
        onProviderChange={(provider) => {
          const model = firstRunSettings?.sections?.llm?.provider_default_models?.[provider]
            || firstRunSettings?.sections?.llm?.provider_model_choices?.[provider]?.[0]
            || "";
          setFirstRunValidation(emptyLlmValidation);
          setFirstRunError("");
          setFirstRunMessage("");
          setFirstRunLlm((current) => ({ ...current, provider, model }));
        }}
        onModelChange={(model) => {
          setFirstRunValidation(emptyLlmValidation);
          setFirstRunError("");
          setFirstRunMessage("");
          setFirstRunLlm((current) => ({ ...current, model }));
        }}
        onEndpointChange={(field, value) => {
          setFirstRunValidation(emptyLlmValidation);
          setFirstRunError("");
          setFirstRunMessage("");
          setFirstRunLlm((current) => ({ ...current, [field]: value }));
        }}
        onValidate={validateFirstRunModel}
        onSubmit={saveFirstRunModel}
        onRefresh={() => {
          void loadFirstRunSettings();
          void loadOperationalContext();
        }}
        onStartCodexLogin={startFirstRunCodexLogin}
        onCodexLoginComplete={async () => {
          setFirstRunMessage("Codex login detected. Refreshing Armorer setup state.");
          await loadFirstRunSettings();
          await loadOperationalContext();
        }}
        codexLoginJobId={firstRunCodexLoginJobId}
      />
    );
  }

  return (
    <main className="h-[calc(100svh-4rem)] overflow-hidden bg-[#070708] text-zinc-100 lg:h-auto lg:min-h-[calc(100vh-4rem)] lg:overflow-x-hidden">
      <DesktopSidebarControls
        railOpen={railOpen}
        inspectorOpen={inspectorOpen}
        onToggleRail={() => setRailOpen((value) => !value)}
        onToggleInspector={() => setInspectorOpen((value) => !value)}
      />
      <div className="grid h-full w-full min-w-0 grid-rows-[minmax(0,1fr)] px-0 py-0 transition-[grid-template-columns] duration-300 lg:h-auto lg:grid-cols-[var(--armorer-cockpit-columns)] lg:grid-rows-none" style={cockpitStyle}>
        <SurfaceRail
          open={railOpen}
          onToggle={() => setRailOpen((value) => !value)}
          onClose={() => setRailOpen(false)}
          onResizeStart={(clientX) => startPanelResize("left", clientX)}
          surfaces={surfaces}
          selectedSurface={selectedSurface}
          onSelect={(value) => {
            setSelectedSurface(value);
            if (window.innerWidth < 1024) setRailOpen(false);
          }}
          onStartFresh={() => {
            startFresh();
            if (window.innerWidth < 1024) setRailOpen(false);
          }}
          installedCount={installedAgents.length}
          managerSessions={visibleManagerHistory}
          managerBusySessionIds={managerBusySessionIds}
          sessionId={sessionId}
          onRenameManagerSession={renameManagerSession}
          onDeleteManagerSession={deleteManagerSession}
          onSelectManagerSession={(id) => {
            setSelectedSurface("manager");
            switchManagerSession(id);
            if (window.innerWidth < 1024) setRailOpen(false);
          }}
        />

        <section className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden border-y border-zinc-800/70 bg-[#0b0b0d] shadow-[0_18px_70px_rgba(0,0,0,0.26)] lg:h-[calc(100vh-4rem)] lg:min-h-[38rem] lg:border-x">
          <AgentHeader
            title={currentTitle}
            subtitle={currentSubtitle}
          />
          {centerContent}
        </section>

        <ContextInspector
          mode={inspectorMode}
          setMode={setInspectorMode}
          open={inspectorOpen}
          onToggle={() => setInspectorOpen((value) => !value)}
          onClose={() => setInspectorOpen(false)}
          onResizeStart={(clientX) => startPanelResize("right", clientX)}
          title={currentTitle}
          subtitle={currentSubtitle}
          busy={currentBusy}
          stateStrip={stateStrip}
          status={status}
          vaultRuntime={vaultRuntime}
          jobsPayload={jobsPayload}
          activeJobs={activeJobs}
          attentionJobs={attentionJobs}
          alertItems={alertItems}
          runtimeEvents={runtimeEvents}
          selectedSurface={selectedSurface}
          selectedAgent={selectedAgent}
          selectedThread={selectedThread}
          isOpenClawSurface={isOpenClawSurface}
          openclawSessionId={openclawSessionId}
          setOpenclawSessionId={setOpenclawSessionId}
          startFreshOpenClawSession={startFreshOpenClawSession}
          pendingAction={pendingAction}
          nextActions={NEXT_ACTIONS}
          sendManagerPrompt={sendManagerPrompt}
          sendAgentCommand={sendAgentCommand}
          onAskAboutJob={askAboutJob}
          onAskAboutAlert={askAboutAlert}
          onAskAboutRuntimeEvent={askAboutRuntimeEvent}
        />
      </div>
    </main>
  );
}

function AgentReadinessLoading() {
  return (
    <main className="min-h-[calc(100svh-4rem)] overflow-hidden bg-[#070708] text-zinc-100">
      <div className="relative flex min-h-[calc(100svh-4rem)] items-center justify-center px-6 py-10">
        <div className="pointer-events-none absolute inset-0 bg-[linear-gradient(rgba(52,211,153,0.045)_1px,transparent_1px),linear-gradient(90deg,rgba(52,211,153,0.045)_1px,transparent_1px)] bg-[size:38px_38px] opacity-35 [mask-image:radial-gradient(circle_at_center,black_16%,transparent_70%)]" />
        <div className="relative flex flex-col items-center text-center">
          <div className="relative h-32 w-32">
            <div className="absolute inset-0 rounded-full border border-emerald-400/20 bg-[radial-gradient(circle,rgba(16,185,129,0.10),transparent_62%)] motion-safe:animate-[spin_24s_linear_infinite] motion-reduce:animate-none" />
            <div className="absolute inset-6 rounded-full border border-zinc-800 bg-zinc-950/80 shadow-[0_0_70px_rgba(16,185,129,0.14)]" />
            <img src="/icon.svg" alt="Armorer" className="absolute left-1/2 top-1/2 h-16 w-16 -translate-x-1/2 -translate-y-1/2 rounded-2xl" />
          </div>
          <div className="mt-6 text-xs font-semibold uppercase tracking-[0.24em] text-emerald-300/80">Armorer</div>
          <p className="mt-3 text-sm text-zinc-500">Checking setup and runtime readiness...</p>
        </div>
      </div>
    </main>
  );
}

function FirstRunSetupGate({
  settings,
  llm,
  providerChoices,
  modelChoices,
  credential,
  validation,
  validationRequired,
  busy,
  error,
  message,
  onCredentialChange,
  onProviderChange,
  onModelChange,
  onEndpointChange,
  onValidate,
  onSubmit,
  onRefresh,
  onStartCodexLogin,
  onCodexLoginComplete,
  codexLoginJobId,
}: {
  settings: FirstRunSettingsPayload | null;
  llm: { provider: string; model: string; custom_base_url: string; ollama_base_url: string; custom_api_format: string };
  providerChoices: string[];
  modelChoices: string[];
  credential: string;
  validation: LlmValidationState;
  validationRequired: boolean;
  busy: boolean;
  error: string;
  message: string;
  onCredentialChange: (value: string) => void;
  onProviderChange: (value: string) => void;
  onModelChange: (value: string) => void;
  onEndpointChange: (field: "custom_base_url" | "ollama_base_url" | "custom_api_format", value: string) => void;
  onValidate: () => void;
  onSubmit: (event: FormEvent) => void;
  onRefresh: () => void;
  onStartCodexLogin: () => void;
  onCodexLoginComplete: () => void | Promise<void>;
  codexLoginJobId: string;
}) {
  const llmSettings = settings?.sections?.llm || {};
  const isCodex = llm.provider === "openai-codex";
  const credentialReady = Boolean(llmSettings.credential_present);
  const codexReady = Boolean(llmSettings.codex_auth_usable ?? llmSettings.credential_present);
  const codexAuthPresent = Boolean(llmSettings.codex_auth_present);
  const codexAuthReason = String(llmSettings.codex_auth_reason || "").trim();
  const authReady = isCodex ? codexReady : validationRequired ? validation.status === "valid" : true;
  const canValidate = Boolean(settings && llm.provider && llm.model && validationRequired && !busy);
  const canSave = Boolean(llm.provider && llm.model && authReady);
  const credentialLabel = isCodex ? "Codex auth" : validationRequired ? llmSettings.required_key || "API key" : "Local auth";

  return (
    <main className="min-h-[calc(100svh-4rem)] overflow-hidden bg-[#070708] text-zinc-100">
      <div className="relative flex min-h-[calc(100svh-4rem)] items-center justify-center px-4 py-8 sm:px-6">
        <div className="pointer-events-none absolute inset-0 bg-[linear-gradient(rgba(52,211,153,0.055)_1px,transparent_1px),linear-gradient(90deg,rgba(52,211,153,0.055)_1px,transparent_1px)] bg-[size:38px_38px] opacity-35 [mask-image:radial-gradient(circle_at_center,black_18%,transparent_72%)]" />
        <div className="pointer-events-none absolute left-1/2 top-1/2 h-[34rem] w-[34rem] -translate-x-1/2 -translate-y-1/2 rounded-full border border-emerald-400/10 bg-[radial-gradient(circle,rgba(16,185,129,0.10),transparent_62%)] motion-safe:animate-[spin_28s_linear_infinite] motion-reduce:animate-none" />

        <section className="relative z-10 grid w-full max-w-6xl gap-6 lg:grid-cols-[0.9fr_1.1fr] lg:items-center">
          <div className="text-center lg:text-left">
            <div className="mx-auto flex h-24 w-24 items-center justify-center rounded-[2rem] border border-emerald-400/20 bg-zinc-950/80 shadow-[0_0_90px_rgba(16,185,129,0.18)] lg:mx-0">
              <img src="/icon.svg" alt="Armorer" className="h-16 w-16 rounded-2xl" />
            </div>
            <div className="mt-7 inline-flex items-center gap-2 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold uppercase tracking-[0.2em] text-emerald-200">
              <Sparkles className="h-3.5 w-3.5" />
              First Run Setup
            </div>
            <h1 className="mt-5 text-4xl font-semibold tracking-tight text-white sm:text-5xl">Set up Armorer first.</h1>
            <p className="mt-4 max-w-xl text-sm leading-7 text-zinc-400 lg:text-base">
              Armorer needs a selected model and a usable credential before the agent workspace opens. Once this is ready, you will land directly in the full Armorer experience.
            </p>
            <div className="mt-6 grid gap-2 sm:grid-cols-3 lg:max-w-xl">
              <FirstRunStep label="Model selected" ready={Boolean(llm.provider && llm.model)} />
              <FirstRunStep label={validationRequired ? "Key validated" : "Auth ready"} ready={authReady} />
              <FirstRunStep label="Ready to save" ready={canSave} />
            </div>
          </div>

          <form onSubmit={onSubmit} className="rounded-[1.75rem] border border-zinc-800/80 bg-zinc-950/80 p-5 shadow-[0_24px_90px_rgba(0,0,0,0.36)] backdrop-blur sm:p-6">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <div className="flex items-center gap-2 text-sm font-semibold text-white">
                  <KeyRound className="h-4 w-4 text-emerald-300" />
                  Armorer Agent Model
                </div>
                <p className="mt-1 text-sm leading-6 text-zinc-500">Store the credential in Armorer Vault and unlock the agent cockpit.</p>
              </div>
              <button type="button" onClick={onRefresh} className="inline-flex h-9 items-center justify-center rounded-full border border-zinc-800 px-3 text-xs font-medium text-zinc-300 transition hover:border-emerald-500/35 hover:text-zinc-100">
                Refresh
              </button>
            </div>

            <div className="mt-5 grid gap-4">
              <FirstRunField label="Provider">
                <select className={firstRunInputClass()} value={llm.provider} onChange={(event) => onProviderChange(event.target.value)} disabled={!settings || busy}>
                  {providerChoices.length ? null : <option value="">Loading providers...</option>}
                  {providerChoices.map((provider) => (
                    <option key={provider} value={provider}>{provider}</option>
                  ))}
                </select>
              </FirstRunField>

              <FirstRunField label="Model">
                <select className={firstRunInputClass()} value={llm.model} onChange={(event) => onModelChange(event.target.value)} disabled={!settings || busy || !llm.provider}>
                  {modelChoices.length ? null : <option value="">Select a provider first</option>}
                  {modelChoices.map((model) => (
                    <option key={model} value={model}>{model}</option>
                  ))}
                </select>
              </FirstRunField>

              <FirstRunField label={credentialLabel}>
                <input
                  className={firstRunInputClass()}
                  type="password"
                  autoComplete="new-password"
                  value={credential}
                  onChange={(event) => onCredentialChange(event.target.value)}
                  placeholder={isCodex ? (codexReady ? "Codex auth detected" : codexAuthPresent ? "Codex auth needs refresh" : "Codex auth is not detected in this appliance") : validationRequired ? credentialReady ? "Credential already saved" : "Paste credential" : "No hosted key required"}
                  disabled={isCodex || !validationRequired || busy}
                />
              </FirstRunField>

              <details className="rounded-2xl border border-zinc-800 bg-zinc-900/35 p-4">
                <summary className="cursor-pointer text-sm font-medium text-zinc-200">Custom endpoint</summary>
                <p className="mt-2 text-sm leading-6 text-zinc-500">Use this only for a local server, proxy, or compatible model gateway.</p>
                <div className="mt-4 grid gap-3">
                  <input className={firstRunInputClass()} value={llm.ollama_base_url} onChange={(event) => onEndpointChange("ollama_base_url", event.target.value)} placeholder="Ollama base URL, for example http://localhost:11434" disabled={busy} />
                  <input className={firstRunInputClass()} value={llm.custom_base_url} onChange={(event) => onEndpointChange("custom_base_url", event.target.value)} placeholder="Custom base URL" disabled={busy} />
                  <select className={firstRunInputClass()} value={llm.custom_api_format} onChange={(event) => onEndpointChange("custom_api_format", event.target.value)} disabled={busy}>
                    <option value="openai">OpenAI-compatible</option>
                    <option value="anthropic">Anthropic-compatible</option>
                  </select>
                </div>
              </details>
            </div>

            {isCodex ? (
              <div className={`mt-4 rounded-2xl border px-4 py-3 text-sm leading-6 ${codexReady ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-100" : "border-amber-500/30 bg-amber-500/10 text-amber-100"}`}>
                {codexReady ? (
                  "Codex auth is connected. No API key is needed."
                ) : (
                  <div className="space-y-3">
                    <p>{codexAuthPresent ? codexAuthReason || "Codex auth needs to be refreshed." : "Codex needs device auth. Start it here, then use the code shown below."}</p>
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                      <button
                        type="button"
                        onClick={onStartCodexLogin}
                        disabled={busy}
                        className="inline-flex h-9 shrink-0 items-center justify-center gap-2 rounded-lg border border-amber-300/25 px-3 text-xs font-semibold text-amber-100 transition hover:bg-amber-300/10 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {busy ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <ExternalLink className="h-3.5 w-3.5" />}
                        {busy ? "Starting..." : "Start Codex login"}
                      </button>
                    </div>
                    {codexLoginJobId ? (
                      <CodexLoginCard
                        jobId={codexLoginJobId}
                        onComplete={onCodexLoginComplete}
                      />
                    ) : null}
                  </div>
                )}
              </div>
            ) : null}

            {validationRequired ? (
              <div className={`mt-4 rounded-2xl border px-4 py-3 text-sm leading-6 ${
                validation.status === "valid"
                  ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-100"
                  : validation.status === "invalid"
                    ? "border-rose-500/30 bg-rose-500/10 text-rose-100"
                    : "border-amber-500/30 bg-amber-500/10 text-amber-100"
              }`}>
                {validation.status === "valid"
                  ? validation.message || "Hosted provider key is validated for this provider and model."
                  : validation.status === "invalid"
                    ? validation.message || "Hosted provider key validation failed."
                    : validation.status === "validating"
                      ? validation.message || "Validating hosted provider key..."
                    : "Validate the hosted provider key before saving and entering Armorer."}
              </div>
            ) : null}

            {isCodex ? (
              <div className="mt-4 rounded-2xl border border-zinc-800 bg-zinc-900/35 px-4 py-3 text-sm leading-6 text-zinc-400">
                Codex is optional and uses local device auth instead of an OpenAI API key. Armorer detects new Codex login state after Refresh.
              </div>
            ) : null}

            {error ? <div className="mt-4 rounded-2xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-100">{error}</div> : null}
            {message ? <div className="mt-4 rounded-2xl border border-emerald-500/25 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-100">{message}</div> : null}

            <div className="mt-5 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <Link href="/settings?tab=setup" className="text-sm font-medium text-zinc-400 transition hover:text-zinc-100">
                Advanced setup
              </Link>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                {validationRequired ? (
                  <button
                    type="button"
                    onClick={onValidate}
                    disabled={!canValidate}
                    className="inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-zinc-700 px-5 text-sm font-semibold text-zinc-100 transition hover:border-emerald-500/50 disabled:cursor-not-allowed disabled:border-zinc-800 disabled:text-zinc-500"
                  >
                    {busy && validation.status === "validating" ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                    Validate key
                  </button>
                ) : null}
                <button
                  type="submit"
                  disabled={!canSave || busy}
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-emerald-500 px-5 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
                >
                  {busy && validation.status !== "validating" ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                  Save and Enter Armorer
                </button>
              </div>
            </div>
          </form>
        </section>
      </div>
    </main>
  );
}

function FirstRunStep({ label, ready }: { label: string; ready: boolean }) {
  return (
    <div className={`rounded-2xl border px-3 py-3 text-left ${ready ? "border-emerald-500/25 bg-emerald-500/10" : "border-zinc-800 bg-zinc-950/65"}`}>
      <div className="flex items-center gap-2 text-xs font-medium text-zinc-400">
        <span className={`h-2 w-2 rounded-full ${ready ? "bg-emerald-400" : "bg-zinc-600"}`} />
        {label}
      </div>
      <div className={`mt-1 text-sm font-semibold ${ready ? "text-emerald-100" : "text-zinc-500"}`}>{ready ? "Ready" : "Needed"}</div>
    </div>
  );
}

function FirstRunField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-2 block text-xs font-semibold uppercase tracking-[0.16em] text-zinc-500">{label}</span>
      {children}
    </label>
  );
}

function firstRunInputClass() {
  return "h-11 w-full rounded-xl border border-zinc-800 bg-zinc-950 px-3 text-sm text-zinc-100 outline-none transition placeholder:text-zinc-600 focus:border-emerald-500/60 focus:ring-2 focus:ring-emerald-500/15 disabled:cursor-not-allowed disabled:opacity-60";
}

function SurfaceRail({
  open,
  onToggle,
  onClose,
  onResizeStart,
  surfaces,
  selectedSurface,
  onSelect,
  onStartFresh,
  installedCount,
  managerSessions,
  managerBusySessionIds,
  sessionId,
  onSelectManagerSession,
  onRenameManagerSession,
  onDeleteManagerSession,
}: {
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  onResizeStart: (clientX: number) => void;
  surfaces: Array<{ key: string; label: string; subtitle: string; kind: string }>;
  selectedSurface: string;
  onSelect: (surface: string) => void;
  onStartFresh: () => void;
  installedCount: number;
  managerSessions: SavedSession[];
  managerBusySessionIds: string[];
  sessionId: string;
  onSelectManagerSession: (id: string) => void;
  onRenameManagerSession: (id: string) => void;
  onDeleteManagerSession: (id: string) => void;
}) {
  const renderSurfaceButton = (surface: { key: string; label: string; subtitle: string; kind: string }) => {
    const active = selectedSurface === surface.key;
    const Icon = surface.kind === "manager" ? Command : Bot;
    return (
      <button key={surface.key} type="button" onClick={() => onSelect(surface.key)} className={surfaceButtonClass(active)}>
        <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl ${active ? "bg-zinc-950 text-emerald-300" : "bg-zinc-900 text-zinc-400 group-hover:text-zinc-100"}`}>
          <Icon className="h-4 w-4" />
        </span>
        <span className="hidden min-w-0 sm:block">
          <span className="block truncate text-sm font-semibold">{surface.label}</span>
          <span className={`mt-0.5 block truncate text-xs ${active ? "text-zinc-600" : "text-zinc-500"}`}>{surface.subtitle}</span>
        </span>
        <span className="sr-only sm:hidden">{surface.label} {surface.subtitle}</span>
      </button>
    );
  };

  return (
    <>
      <button
        type="button"
        onClick={onToggle}
        className="fixed left-3 top-[4.75rem] z-40 inline-flex h-10 items-center gap-2 rounded-full border border-zinc-800 bg-zinc-950/95 px-3 text-xs font-semibold text-zinc-200 shadow-[0_12px_35px_rgba(0,0,0,0.35)] backdrop-blur hover:bg-zinc-900 lg:hidden"
      >
        <History className="h-4 w-4 text-emerald-300" />
        <span className="hidden sm:inline">History</span>
      </button>
      {open ? <button type="button" aria-label="Close history" onClick={onClose} className="fixed inset-0 z-30 bg-black/55 backdrop-blur-sm lg:hidden" /> : null}
      <aside className={`fixed bottom-0 left-0 top-16 z-40 w-[min(20rem,88vw)] min-w-0 border-r border-zinc-800/70 bg-[#0b0b0d] shadow-[24px_0_80px_rgba(0,0,0,0.45)] transition duration-200 lg:sticky lg:bottom-auto lg:left-auto lg:top-16 lg:z-auto lg:h-[calc(100vh-4rem)] lg:w-auto lg:translate-x-0 lg:overflow-hidden lg:shadow-none ${open ? "translate-x-0 lg:opacity-100" : "-translate-x-[calc(100%+1rem)] lg:pointer-events-none lg:opacity-0"}`}>
      <div
        role="separator"
        aria-label="Resize history sidebar"
        className="absolute right-[-4px] top-0 z-20 hidden h-full w-2 cursor-col-resize bg-transparent transition hover:bg-emerald-400/25 lg:block"
        onMouseDown={(event) => {
          event.preventDefault();
          onResizeStart(event.clientX);
        }}
      />
      <div className="scrollbar-soft flex h-full max-w-none flex-col gap-2 overflow-y-auto p-2">
        <div className="hidden px-3 pb-3 pt-2 lg:block">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2 text-xs uppercase tracking-[0.26em] text-emerald-300">
              <Sparkles className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">Agent Cockpit</span>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-950/70 text-zinc-400 transition hover:border-emerald-500/35 hover:text-zinc-100"
              aria-label="Collapse history sidebar"
              title="Collapse history"
            >
              <PanelLeftClose className="h-4 w-4" />
            </button>
          </div>
          <h1 className="mt-3 text-2xl font-semibold tracking-tight text-white">Armorer</h1>
          <p className="mt-2 text-sm leading-6 text-zinc-500">{installedCount} installed agent{installedCount === 1 ? "" : "s"} available.</p>
        </div>

        <button
          type="button"
          onClick={onStartFresh}
          className="inline-flex h-11 min-w-11 items-center justify-center gap-2 rounded-xl bg-emerald-500 px-3 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 sm:h-auto sm:min-w-[12rem] sm:rounded-2xl sm:px-4 sm:py-3 lg:min-w-0"
        >
          <Plus className="h-4 w-4" />
          <span className="hidden sm:inline">New Manager Chat</span>
          <span className="sr-only sm:hidden">New Manager Chat</span>
        </button>

        <div className="flex gap-2 lg:flex-col">
          {surfaces.map(renderSurfaceButton)}
        </div>

        <div className="hidden min-h-0 lg:block">
          <div className="mt-4 flex items-center justify-between px-3 text-[10px] font-semibold uppercase tracking-[0.22em] text-zinc-600">
            <span>History</span>
            <span>{managerSessions.length}</span>
          </div>
          <div className="scrollbar-soft mt-2 max-h-[34vh] space-y-1 overflow-y-auto pr-1">
            {managerSessions.slice(0, 10).map((entry) => {
              const entryWorking = managerBusySessionIds.includes(entry.id);
              return (
              <div
                key={entry.id}
                className={`group flex items-center gap-1 rounded-2xl pr-1 transition ${
                  entry.id === sessionId
                    ? "bg-zinc-100 text-zinc-950"
                    : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-100"
                }`}
              >
                <button
                  type="button"
                  aria-current={entry.id === sessionId ? "page" : undefined}
                  onClick={() => onSelectManagerSession(entry.id)}
                  className="min-w-0 flex-1 px-3 py-2.5 text-left"
                >
                  <span className="block truncate text-sm font-medium">{entry.title}</span>
                  <span className={`mt-1 block text-xs ${entry.id === sessionId ? "text-zinc-600" : "text-zinc-600"}`}>
                    {entryWorking ? "Working" : `${entry.messages.length} messages · ${relativeTimeLabel(entry.updatedAt)}`}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => onRenameManagerSession(entry.id)}
                  className={`shrink-0 rounded-lg px-2 py-1 text-[11px] font-medium ${entry.id === sessionId ? "text-zinc-700 hover:bg-zinc-200" : "text-zinc-500 opacity-0 hover:bg-zinc-800 hover:text-zinc-100 group-hover:opacity-100"}`}
                >
                  Rename
                </button>
                <button
                  type="button"
                  onClick={() => onDeleteManagerSession(entry.id)}
                  className={`shrink-0 rounded-lg px-2 py-1 text-[11px] font-medium ${entry.id === sessionId ? "text-rose-700 hover:bg-rose-100" : "text-zinc-500 opacity-0 hover:bg-rose-500/10 hover:text-rose-200 group-hover:opacity-100"}`}
                >
                  Delete
                </button>
              </div>
              );
            })}
            {managerSessions.length ? null : (
              <div className="rounded-2xl border border-dashed border-zinc-800 px-3 py-3 text-sm leading-6 text-zinc-600">
                Recent manager chats will appear here.
              </div>
            )}
          </div>
        </div>

        </div>
    </aside>
    </>
  );
}

function DesktopSidebarControls({
  railOpen,
  inspectorOpen,
  onToggleRail,
  onToggleInspector,
}: {
  railOpen: boolean;
  inspectorOpen: boolean;
  onToggleRail: () => void;
  onToggleInspector: () => void;
}) {
  return (
    <div className="pointer-events-none fixed left-3 right-3 top-[4.75rem] z-30 hidden justify-between lg:flex">
      <div className="pointer-events-auto">
        {!railOpen ? (
          <IconToggleButton
            label="Show history"
            onClick={onToggleRail}
            icon={<PanelLeft className="h-4 w-4" />}
          />
        ) : null}
      </div>
      <div className="pointer-events-auto">
        {!inspectorOpen ? (
          <IconToggleButton
            label="Show context"
            onClick={onToggleInspector}
            icon={<PanelRight className="h-4 w-4" />}
          />
        ) : null}
      </div>
    </div>
  );
}

function IconToggleButton({
  label,
  active = false,
  onClick,
  icon,
}: {
  label: string;
  active?: boolean;
  onClick: () => void;
  icon: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      title={label}
      className={`inline-flex h-9 items-center gap-2 rounded-lg border px-2.5 text-xs font-medium shadow-[0_10px_30px_rgba(0,0,0,0.28)] backdrop-blur transition ${
        active
          ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-100"
          : "border-zinc-800 bg-zinc-950/90 text-zinc-300 hover:border-emerald-500/35 hover:text-zinc-100"
      }`}
    >
      <span className={active ? "text-emerald-300" : "text-zinc-400"}>{icon}</span>
      <span>{label}</span>
    </button>
  );
}

function AgentHeader({
  title,
  subtitle,
}: {
  title: string;
  subtitle: string;
}) {
  return (
    <header className="sr-only">
      <h2>{title}</h2>
      <p>{subtitle}</p>
    </header>
  );
}

function AgentWorkstream({
  children,
  feedRef,
  idle = false,
  showNewMessagesBelow = false,
  onScroll,
  onScrollToLatest,
}: {
  children: ReactNode;
  feedRef: React.RefObject<HTMLDivElement | null>;
  idle?: boolean;
  showNewMessagesBelow?: boolean;
  onScroll?: () => void;
  onScrollToLatest?: () => void;
}) {
  return (
    <div className="relative min-h-0 flex-1">
      <div ref={feedRef} onScroll={onScroll} className="scrollbar-soft h-full min-h-0 overflow-y-auto px-3 py-4 sm:px-6 sm:py-6">
        <div className={`flex w-full flex-col gap-5 ${idle ? "min-h-full items-center justify-center" : ""}`}>{children}</div>
      </div>
      {showNewMessagesBelow ? (
        <button
          type="button"
          onClick={onScrollToLatest}
          className="absolute bottom-4 left-1/2 z-10 -translate-x-1/2 rounded-full border border-emerald-400/30 bg-zinc-950/95 px-4 py-2 text-xs font-semibold text-emerald-100 shadow-[0_12px_36px_rgba(0,0,0,0.38)] transition hover:border-emerald-300/60 hover:bg-zinc-900"
        >
          New messages below
        </button>
      ) : null}
    </div>
  );
}

function IdleAgentIntro() {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col items-center justify-center px-4 py-10 text-center">
      <div className="relative h-44 w-44 sm:h-56 sm:w-56">
        <div className="absolute inset-0 rounded-full border border-emerald-400/20 bg-[radial-gradient(circle,rgba(16,185,129,0.10),transparent_58%)] motion-safe:animate-[spin_22s_linear_infinite] motion-reduce:animate-none" />
        <div className="absolute inset-5 rounded-full border border-dashed border-emerald-300/20 motion-safe:animate-[spin_16s_linear_infinite_reverse] motion-reduce:animate-none" />
        <div className="absolute inset-10 rounded-full border border-zinc-700/70 bg-zinc-950/55 shadow-[0_0_80px_rgba(16,185,129,0.16)]" />
        <div className="absolute inset-0 bg-[linear-gradient(rgba(52,211,153,0.08)_1px,transparent_1px),linear-gradient(90deg,rgba(52,211,153,0.08)_1px,transparent_1px)] bg-[size:22px_22px] opacity-25 [mask-image:radial-gradient(circle,black_30%,transparent_68%)]" />
        <img src="/icon.svg" alt="Armorer" className="absolute left-1/2 top-1/2 h-24 w-24 -translate-x-1/2 -translate-y-1/2 rounded-3xl sm:h-28 sm:w-28" />
      </div>
      <div className="mt-7 text-xs font-semibold uppercase tracking-[0.28em] text-emerald-300/80">Armorer Manager</div>
      <h1 className="mt-3 text-3xl font-semibold tracking-tight text-white sm:text-5xl">Ask Armorer to operate.</h1>
      <p className="mt-4 max-w-2xl text-sm leading-7 text-zinc-400 sm:text-base">
        Install agents, inspect jobs, review alerts, fix setup, and coordinate the local control plane from one thread.
      </p>
    </div>
  );
}

type MarkdownBlock =
  | { type: "heading"; level: number; text: string }
  | { type: "paragraph"; text: string }
  | { type: "quote"; text: string }
  | { type: "code"; language: string; text: string }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "table"; headers: string[]; rows: string[][] };

function isMarkdownBoundary(line: string): boolean {
  return /^#{1,4}\s+/.test(line)
    || /^```/.test(line.trim())
    || /^>\s?/.test(line)
    || /^\s*[-*]\s+/.test(line)
    || /^\s*\d+[.)]\s+/.test(line)
    || isTableStart(line);
}

function splitTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
}

function isTableStart(line: string, nextLine = ""): boolean {
  return line.includes("|") && /^:?-{3,}:?$/.test(splitTableRow(nextLine)[0] || "") && splitTableRow(nextLine).every((cell) => /^:?-{3,}:?$/.test(cell));
}

function parseMarkdownBlocks(raw: string): MarkdownBlock[] {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] || "";
    const trimmed = line.trim();
    if (!trimmed) {
      index += 1;
      continue;
    }

    const fence = trimmed.match(/^```([\w.-]*)\s*$/);
    if (fence) {
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !/^```\s*$/.test((lines[index] || "").trim())) {
        code.push(lines[index] || "");
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({ type: "code", language: fence[1] || "", text: code.join("\n") });
      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2].trim() });
      index += 1;
      continue;
    }

    if (isTableStart(line, lines[index + 1] || "")) {
      const headers = splitTableRow(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && (lines[index] || "").includes("|") && (lines[index] || "").trim()) {
        rows.push(splitTableRow(lines[index] || ""));
        index += 1;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quote: string[] = [];
      while (index < lines.length && /^>\s?/.test(lines[index] || "")) {
        quote.push((lines[index] || "").replace(/^>\s?/, ""));
        index += 1;
      }
      blocks.push({ type: "quote", text: quote.join("\n").trim() });
      continue;
    }

    const unordered = line.match(/^\s*[-*]\s+(.+)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (unordered || ordered) {
      const items: string[] = [];
      const orderedList = Boolean(ordered);
      const pattern = orderedList ? /^\s*\d+[.)]\s+(.+)$/ : /^\s*[-*]\s+(.+)$/;
      while (index < lines.length) {
        const match = (lines[index] || "").match(pattern);
        if (!match) break;
        items.push(match[1].trim());
        index += 1;
      }
      blocks.push({ type: "list", ordered: orderedList, items });
      continue;
    }

    const paragraph: string[] = [line.trim()];
    index += 1;
    while (index < lines.length && (lines[index] || "").trim() && !isMarkdownBoundary(lines[index] || "")) {
      paragraph.push((lines[index] || "").trim());
      index += 1;
    }
    blocks.push({ type: "paragraph", text: paragraph.join("\n") });
  }

  return blocks.length ? blocks : [{ type: "paragraph", text: raw }];
}

function safeHref(url: string): string {
  const trimmed = url.trim();
  if (/^(https?:|mailto:)/i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
  return "#";
}

function renderInlineMarkdown(text: string, darkText: boolean, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(`[^`]+`|\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*|__[^_]+__|\*[^*\n]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  const pushText = (value: string, key: string) => {
    const parts = value.split("\n");
    parts.forEach((part, partIndex) => {
      if (part) nodes.push(part);
      if (partIndex < parts.length - 1) nodes.push(<br key={`${key}-br-${partIndex}`} />);
    });
  };

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) pushText(text.slice(lastIndex, match.index), `${keyPrefix}-text-${lastIndex}`);
    const token = match[0];
    const key = `${keyPrefix}-${match.index}`;
    if (token.startsWith("`")) {
      nodes.push(
        <code key={key} className={`rounded-md px-1.5 py-0.5 font-mono text-[0.92em] ${darkText ? "bg-zinc-200 text-zinc-900" : "bg-zinc-950 text-emerald-200"}`}>
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("[")) {
      const link = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (link) {
        nodes.push(
          <Link key={key} href={safeHref(link[2])} target={safeHref(link[2]).startsWith("http") ? "_blank" : undefined} className={`font-medium underline underline-offset-4 ${darkText ? "text-zinc-900" : "text-emerald-200 hover:text-emerald-100"}`}>
            {link[1]}
          </Link>,
        );
      }
    } else if (token.startsWith("**") || token.startsWith("__")) {
      nodes.push(<strong key={key} className={darkText ? "font-semibold text-zinc-950" : "font-semibold text-white"}>{token.slice(2, -2)}</strong>);
    } else {
      nodes.push(<em key={key} className={darkText ? "text-zinc-800" : "text-zinc-200"}>{token.slice(1, -1)}</em>);
    }
    lastIndex = pattern.lastIndex;
  }
  if (lastIndex < text.length) pushText(text.slice(lastIndex), `${keyPrefix}-text-end`);
  return nodes;
}

function MarkdownMessage({ text, darkText = false }: { text: string; darkText?: boolean }) {
  const blocks = parseMarkdownBlocks(text);
  return (
    <div className={`space-y-3 leading-6 ${darkText ? "text-zinc-950" : "text-zinc-200"}`}>
      {blocks.map((block, index) => {
        const key = `md-${index}`;
        if (block.type === "heading") {
          const size = block.level <= 2 ? "text-base" : "text-sm";
          return <div key={key} className={`${size} font-semibold tracking-tight ${darkText ? "text-zinc-950" : "text-white"}`}>{renderInlineMarkdown(block.text, darkText, key)}</div>;
        }
        if (block.type === "paragraph") {
          return <p key={key}>{renderInlineMarkdown(block.text, darkText, key)}</p>;
        }
        if (block.type === "quote") {
          return <blockquote key={key} className={`border-l-2 pl-4 italic ${darkText ? "border-zinc-400 text-zinc-700" : "border-emerald-500/45 text-zinc-300"}`}>{renderInlineMarkdown(block.text, darkText, key)}</blockquote>;
        }
        if (block.type === "code") {
          return (
            <pre key={key} className={`scrollbar-soft max-w-full overflow-x-auto rounded-2xl border p-4 text-xs leading-6 ${darkText ? "border-zinc-300 bg-zinc-50 text-zinc-900" : "border-zinc-800 bg-zinc-950 text-zinc-100"}`}>
              {block.language ? <div className="mb-2 text-[10px] uppercase tracking-[0.18em] text-zinc-500">{block.language}</div> : null}
              <code>{block.text}</code>
            </pre>
          );
        }
        if (block.type === "list") {
          const ListTag = block.ordered ? "ol" : "ul";
          return (
            <ListTag key={key} className={`space-y-1 pl-5 ${block.ordered ? "list-decimal" : "list-disc"}`}>
              {block.items.map((item, itemIndex) => <li key={`${key}-${itemIndex}`}>{renderInlineMarkdown(item, darkText, `${key}-${itemIndex}`)}</li>)}
            </ListTag>
          );
        }
        return (
          <div key={key} className="scrollbar-soft max-w-full overflow-x-auto rounded-2xl border border-zinc-800/70">
            <table className="w-full min-w-[22rem] text-left text-xs">
              <thead className={darkText ? "bg-zinc-100 text-zinc-700" : "bg-zinc-950 text-zinc-400"}>
                <tr>{block.headers.map((header, headerIndex) => <th key={`${key}-h-${headerIndex}`} className="border-b border-zinc-800/70 px-3 py-2 font-semibold">{renderInlineMarkdown(header, darkText, `${key}-h-${headerIndex}`)}</th>)}</tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  <tr key={`${key}-r-${rowIndex}`} className="border-t border-zinc-800/60">
                    {block.headers.map((_, cellIndex) => <td key={`${key}-r-${rowIndex}-${cellIndex}`} className="px-3 py-2 align-top">{renderInlineMarkdown(row[cellIndex] || "", darkText, `${key}-r-${rowIndex}-${cellIndex}`)}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })}
    </div>
  );
}

function MessageEvent({ message, speaker, forceDoneWorkstream = false }: { message: ChatMessage; speaker: string; forceDoneWorkstream?: boolean }) {
  if (message.kind === "recovery") return <RecoveryCapsule runId={message.recoveryRunId || ""} initialChain={message.recoveryChain} />;
  if (message.kind === "workstream") return <WorkstreamDisclosure message={forceDoneWorkstream ? { ...message, done: true } : message} />;
  if (message.kind === "thinking") return <ThinkingDisclosure message={message} />;
  if (message.role === "system") return <SystemDisclosure message={message} />;

  const { thinking, reply } = extractThinkingSegments(message.text);
  const isUser = message.role === "user";

  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div className={`${isUser ? "max-w-[86%] items-end sm:max-w-[76%]" : "max-w-full items-start"} flex flex-col gap-2`}>
        {thinking.map((segment, index) => (
          <div key={`${speaker}-thinking-${index}`} className="rounded-3xl border border-sky-500/20 bg-sky-950/20 px-5 py-4 text-sm text-sky-50">
            <div className="mb-2 flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.22em] text-sky-200/75">
              <Brain className="h-3.5 w-3.5" />
              Thinking
            </div>
            <div className="whitespace-pre-wrap leading-6">{segment}</div>
          </div>
        ))}
        <div
          className={`rounded-3xl px-4 py-3.5 text-sm shadow-[0_12px_35px_rgba(0,0,0,0.18)] sm:px-5 sm:py-4 ${
            isUser
              ? "bg-zinc-100 text-zinc-950"
              : "border border-zinc-800/70 bg-zinc-900/80 text-zinc-100"
          }`}
        >
          <div className={`mb-1.5 text-[10px] font-semibold uppercase tracking-[0.22em] ${isUser ? "text-zinc-600" : "text-zinc-500"}`}>{speaker}</div>
          <MarkdownMessage text={reply || message.text} darkText={isUser} />
        </div>
      </div>
    </div>
  );
}

function WorkstreamDisclosure({ message }: { message: ChatMessage }) {
  const [open, setOpen] = useState(false);
  const current = String(message.text || "Armorer is working.").trim();
  const details = String(message.details || current).trim();
  const done = Boolean(message.done);
  const label = done ? (/\b(waiting|approval|input)\b/i.test(current) ? "Waiting" : "Done") : "Working";

  return (
    <div className="flex justify-start">
      <div className="w-full max-w-2xl rounded-2xl border border-emerald-500/20 bg-zinc-950/70 text-sm text-zinc-300 shadow-[0_10px_30px_rgba(0,0,0,0.16)]">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          className="flex w-full items-center gap-3 px-4 py-2.5 text-left transition hover:bg-zinc-900/70"
          aria-expanded={open}
        >
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-emerald-500/25 bg-emerald-500/10 text-emerald-300">
            {done ? <CheckCircle2 className="h-3.5 w-3.5" /> : <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-xs font-semibold uppercase tracking-[0.18em] text-emerald-300/70">{label}</span>
            <span className="block truncate text-sm text-zinc-200">{current}</span>
          </span>
          <ChevronDown className={`h-4 w-4 shrink-0 text-zinc-500 transition ${open ? "rotate-180" : ""}`} />
        </button>
        {open ? (
          <div className="border-t border-zinc-800/70 px-4 py-3 text-sm leading-6 text-zinc-400">
            <MarkdownMessage text={details} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ThinkingDisclosure({ message }: { message: ChatMessage }) {
  const [open, setOpen] = useState(false);
  const details = String(message.details || "Armorer is deciding which check or tool to run next.").trim();

  return (
    <div className="flex justify-start">
      <div className="w-full max-w-2xl rounded-2xl border border-zinc-800/70 bg-zinc-950/65 text-sm text-zinc-300">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          className="flex w-full items-center gap-3 px-4 py-2.5 text-left transition hover:bg-zinc-900/70"
          aria-expanded={open}
        >
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-emerald-300">
            <Brain className="h-3.5 w-3.5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-xs font-semibold uppercase tracking-[0.18em] text-zinc-500">Thinking</span>
            <span className="block truncate text-sm text-zinc-300">Armorer is planning the next move</span>
          </span>
          <ChevronDown className={`h-4 w-4 shrink-0 text-zinc-500 transition ${open ? "rotate-180" : ""}`} />
        </button>
        {open ? (
          <div className="border-t border-zinc-800/70 px-4 py-3 text-sm leading-6 text-zinc-400">
            <MarkdownMessage text={details} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function SystemDisclosure({ message }: { message: ChatMessage }) {
  const [open, setOpen] = useState(false);
  const text = String(message.text || "").trim();
  const summary = systemSummary(text);
  const details = text || "No additional details.";

  return (
    <div className="flex justify-start">
      <div className="w-full max-w-2xl rounded-xl border border-zinc-800/60 bg-zinc-950/45 text-sm text-zinc-300 shadow-[0_10px_30px_rgba(0,0,0,0.14)]">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          className="flex w-full items-center gap-3 px-3.5 py-2 text-left transition hover:bg-zinc-900/55"
          aria-expanded={open}
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-400">
            <Activity className="h-3.5 w-3.5" />
          </span>
          <span className="min-w-0 flex-1 truncate text-sm text-zinc-400">{summary}</span>
          <span className="hidden rounded-full border border-zinc-800 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.16em] text-zinc-600 sm:inline-flex">System</span>
          <ChevronDown className={`h-4 w-4 shrink-0 text-zinc-600 transition ${open ? "rotate-180" : ""}`} />
        </button>
        {open ? (
          <div className="border-t border-zinc-800/60 px-3.5 py-3 text-sm leading-6 text-zinc-400">
            <MarkdownMessage text={details} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function systemSummary(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "System update";
  return clean.length > 96 ? `${clean.slice(0, 93)}...` : clean;
}

function PendingActionPanel({
  action,
  actionLabel,
  actionPrompt,
  actionOptions,
  onSelect,
  onConfirm,
  onSecretSubmit,
}: {
  action: UiAction;
  actionLabel: string;
  actionPrompt: string;
  actionOptions: UiActionChoice[];
  onSelect: (choice: UiActionChoice) => void;
  onConfirm: (accepted: boolean) => void;
  onSecretSubmit: (value: string) => void;
}) {
  const [secretValue, setSecretValue] = useState("");
  const isSetupReview = actionLabel === "setup_review";
  const isPermission = actionLabel === "approve_agent_action";
  const isVaultSecretWrite = actionLabel === "confirm_vault_secret_write";
  const isChoice = (actionLabel === "select" || actionLabel === "choice" || actionLabel === "answer_agent_question" || isPermission || isVaultSecretWrite) && actionOptions.length > 0;
  const isSecret = actionLabel === "secret_input";
  const reviewItems: Array<{ label?: string; value?: string; status?: string }> = Array.isArray(action.items)
    ? action.items
    : action.review
      ? Object.entries(action.review).map(([label, value]) => ({ label, value: String(value ?? "") }))
      : [];

  return (
    <div className="rounded-3xl border border-emerald-500/25 bg-emerald-500/10 p-5">
      <div className="flex items-center gap-2 text-xs uppercase tracking-[0.22em] text-emerald-200">
        <PanelRight className="h-4 w-4" />
        {isSetupReview ? "Setup review" : isPermission ? "Permission request" : "Pending action"}
      </div>
      <p className="mt-3 whitespace-pre-wrap text-sm leading-6 text-emerald-50">{actionPrompt}</p>
      {isSetupReview ? (
        <div className="mt-4 rounded-2xl border border-emerald-400/20 bg-zinc-950/45 p-4 text-sm leading-6 text-emerald-50">
          {action.summary ? <p>{action.summary}</p> : <p>Review the setup summary above. Armorer will wait for your confirmation before applying setup or starting the agent.</p>}
          {reviewItems.length ? (
            <dl className="mt-4 grid gap-2 sm:grid-cols-2">
              {reviewItems.map((item, index) => (
                <div key={`${item.label || "item"}-${index}`} className="rounded-xl border border-zinc-800 bg-black/25 px-3 py-2">
                  <dt className="text-[10px] font-semibold uppercase tracking-[0.18em] text-emerald-200/70">{item.label || "Item"}</dt>
                  <dd className="mt-1 break-words text-zinc-100">{item.status ? `${item.value || ""} (${item.status})` : item.value || "Ready"}</dd>
                </div>
              ))}
            </dl>
          ) : null}
        </div>
      ) : null}
      {isChoice ? (
        <div className="mt-4 flex flex-wrap gap-2">
          {actionOptions.map((choice) => (
            <button key={choice.key} type="button" onClick={() => onSelect(choice)} className="rounded-2xl bg-emerald-200 px-4 py-2 text-left text-xs font-semibold text-zinc-950 hover:bg-emerald-100">
              <span className="block">{choice.label}</span>
              {choice.description ? <span className="mt-1 block max-w-64 text-[11px] font-medium leading-4 text-zinc-700">{choice.description}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
      {actionLabel === "confirm" || isSetupReview ? (
        <div className="mt-4 flex flex-wrap gap-2">
          <button type="button" onClick={() => onConfirm(true)} className="rounded-full bg-emerald-200 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-100">
            {isSetupReview ? actionOptions[0]?.label || "Apply setup" : "Confirm"}
          </button>
          <button type="button" onClick={() => onConfirm(false)} className="rounded-full border border-zinc-700 px-4 py-2 text-xs font-semibold text-zinc-100 hover:bg-zinc-900">
            {isSetupReview ? actionOptions[1]?.label || "Change something" : "Not yet"}
          </button>
        </div>
      ) : null}
      {isSecret ? (
        <form
          className="mt-4 space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            const trimmed = secretValue.trim();
            if (trimmed) onSecretSubmit(trimmed);
          }}
        >
          <input
            type="password"
            value={secretValue}
            onChange={(event) => setSecretValue(event.target.value)}
            className="h-11 w-full rounded-2xl border border-emerald-400/25 bg-zinc-950/80 px-4 text-sm text-zinc-100 outline-none transition placeholder:text-zinc-500 focus:border-emerald-300/60 focus:ring-2 focus:ring-emerald-500/15"
            placeholder="Paste the requested secret"
            autoComplete="off"
          />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs leading-5 text-emerald-100/70">The value is sent to Armorer for this turn and stored in chat history as redacted.</p>
            <button disabled={!secretValue.trim()} className="rounded-full bg-emerald-200 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-50">
              Submit secret
            </button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

function TypingEvent({ speaker, label = "Thinking" }: { speaker: string; label?: string }) {
  return (
    <div className="flex justify-start">
      <div className="rounded-3xl border border-zinc-800/70 bg-zinc-900/80 px-5 py-4 text-sm text-zinc-200">
        <div className="mb-2 text-[10px] font-semibold uppercase tracking-[0.22em] text-zinc-500">{speaker}</div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-zinc-400">{label}</span>
          <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400" />
          <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400 [animation-delay:160ms]" />
          <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400 [animation-delay:320ms]" />
        </div>
      </div>
    </div>
  );
}

function ActiveRunStatusStrip({
  runId,
  queuedCount,
}: {
  runId: string;
  queuedCount: number;
}) {
  return (
    <div className="border-t border-zinc-800/70 bg-zinc-950/95 px-3 py-2 sm:px-6">
      <div className="flex min-w-0 items-center justify-between gap-3 rounded-2xl border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs text-zinc-400">
        <div className="flex min-w-0 items-center gap-2">
          <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-emerald-400" />
          <span className="truncate">Run {shortRunId(runId)} active. Enter queues a follow-up; Steer sends it now.</span>
        </div>
        {queuedCount ? <span className="shrink-0 rounded-full border border-zinc-800 px-2 py-1 text-zinc-300">{queuedCount} queued</span> : null}
      </div>
    </div>
  );
}

function shortRunId(runId: string): string {
  const clean = runId.trim();
  return clean.length > 8 ? clean.slice(0, 8) : clean || "unknown";
}

function Composer({
  value,
  onChange,
  onSubmit,
  busy,
  activeRunId = "",
  busyKind = "",
  queuedCount = 0,
  onStop,
  onSteerNow,
  queueWhileBusy = false,
  disabled,
  placeholder,
  submitLabel,
  preface = "",
  compact = false,
  suggestions = [],
  onSuggestion,
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  busy: boolean;
  activeRunId?: string;
  busyKind?: string;
  queuedCount?: number;
  onStop?: () => void;
  onSteerNow?: () => void;
  queueWhileBusy?: boolean;
  disabled: boolean;
  placeholder: string;
  submitLabel: string;
  preface?: string;
  compact?: boolean;
  suggestions?: string[];
  onSuggestion?: (prompt: string) => void;
}) {
  const activeRun = Boolean(activeRunId);
  const steerDisabled = !activeRun || !value.trim() || Boolean(busyKind);
  const stopDisabled = !activeRun || Boolean(busyKind);
  const sendDisabled = disabled || (!activeRun && busy && !queueWhileBusy);
  const hint = activeRun
    ? queuedCount
      ? `Enter queues next. ${queuedCount} already queued.`
      : "Enter queues. Steer sends now."
    : busy && queueWhileBusy
      ? "Enter queues next while Armorer finishes."
    : "Enter sends. Shift+Enter adds a new line.";
  return (
    <div className={`border-t border-zinc-800/70 bg-zinc-950/92 px-3 ${compact ? "py-2 sm:px-6" : "py-2 sm:px-6 sm:py-3"}`}>
      <div className="w-full">
        {preface ? <Notice tone="warn">{preface}</Notice> : null}
        {suggestions.length ? (
          <div className="scrollbar-soft mb-2 flex gap-2 overflow-x-auto pb-1">
            {suggestions.map((prompt) => (
              <button
                key={prompt}
                type="button"
                onClick={() => onSuggestion?.(prompt)}
                className="shrink-0 rounded-full border border-zinc-800 bg-zinc-900/70 px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-emerald-500/35 hover:text-white"
              >
                {prompt}
              </button>
            ))}
          </div>
        ) : null}
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!sendDisabled) onSubmit();
          }}
        >
          <div className={composerShellClass()}>
            <textarea
              rows={1}
              className={`max-h-32 w-full resize-none bg-transparent text-[15px] leading-6 text-zinc-100 outline-none placeholder:text-zinc-500 ${compact ? "min-h-10 sm:min-h-11" : "min-h-11 sm:min-h-12"}`}
              value={value}
              onChange={(event) => onChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  if (!sendDisabled) onSubmit();
                }
              }}
              placeholder={placeholder}
            />
            <div className="mt-2 flex items-center justify-between gap-3">
              <p className="hidden text-xs text-zinc-500 sm:block">{hint}</p>
              <div className="flex items-center gap-2">
                {activeRun ? (
                  <button
                    type="button"
                    onClick={onSteerNow}
                    disabled={steerDisabled}
                    className="inline-flex h-9 items-center gap-2 rounded-full border border-zinc-800 bg-zinc-900 px-3.5 text-sm font-semibold text-zinc-200 transition hover:border-emerald-500/45 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
                    aria-label="Steer active Armorer run now"
                    title="Send this message into the active run now"
                  >
                    {busyKind === "steer" ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
                    Steer
                  </button>
                ) : null}
                {activeRun ? (
                  <button
                    type="button"
                    onClick={onStop}
                    disabled={stopDisabled}
                    className="inline-flex h-9 items-center gap-2 rounded-full bg-rose-500 px-3.5 text-sm font-semibold text-white transition hover:bg-rose-400 disabled:cursor-not-allowed disabled:opacity-50"
                    aria-label="Stop active Armorer run"
                    title="Stop active run"
                  >
                    {busyKind === "interrupt" ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <X className="h-4 w-4" />}
                    Stop
                  </button>
                ) : (
                  <button
                    disabled={sendDisabled}
                    className="inline-flex h-9 items-center gap-2 rounded-full bg-emerald-500 px-3.5 text-sm font-semibold text-zinc-950 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {busy && !queueWhileBusy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                    {busy && queueWhileBusy ? "Queue" : busy ? "Working" : submitLabel}
                  </button>
                )}
              </div>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

function ContextInspector({
  mode,
  setMode,
  open,
  onToggle,
  onClose,
  onResizeStart,
  title,
  subtitle,
  busy,
  stateStrip,
  status,
  vaultRuntime,
  jobsPayload,
  activeJobs,
  attentionJobs,
  alertItems,
  runtimeEvents,
  selectedSurface,
  selectedAgent,
  selectedThread,
  isOpenClawSurface,
  openclawSessionId,
  setOpenclawSessionId,
  startFreshOpenClawSession,
  pendingAction,
  nextActions,
  sendManagerPrompt,
  sendAgentCommand,
  onAskAboutJob,
  onAskAboutAlert,
  onAskAboutRuntimeEvent,
}: {
  mode: InspectorMode;
  setMode: (mode: InspectorMode) => void;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  onResizeStart: (clientX: number) => void;
  title: string;
  subtitle: string;
  busy: boolean;
  stateStrip: Array<{ label: string; value: string; ok?: boolean; warn?: boolean }>;
  status: StatusPayload | null;
  vaultRuntime: VaultRuntimePayload | null;
  jobsPayload: JobsPayload | null;
  activeJobs: JobPayload[];
  attentionJobs: JobPayload[];
  alertItems: AlertItem[];
  runtimeEvents: RuntimeEventPayload[];
  selectedSurface: string;
  selectedAgent: InstalledAgent | null;
  selectedThread: AgentThreadState | null;
  isOpenClawSurface: boolean;
  openclawSessionId: string;
  setOpenclawSessionId: (value: string) => void;
  startFreshOpenClawSession: () => void;
  pendingAction: UiAction | null;
  nextActions: typeof NEXT_ACTIONS;
  sendManagerPrompt: (prompt: string) => void;
  sendAgentCommand: (agent: InstalledAgent, command?: string) => void;
  onAskAboutJob: (job: JobPayload) => void;
  onAskAboutAlert: (alert: AlertItem) => void;
  onAskAboutRuntimeEvent: (event: RuntimeEventPayload) => void;
}) {
  const quickJobs = activeJobs.length ? activeJobs.slice(0, 3) : attentionJobs.length ? attentionJobs.slice(0, 3) : (jobsPayload?.jobs || []).slice(0, 3);
  const jobsSummary = attentionJobs.length ? `${attentionJobs.length} attention` : `${activeJobs.length} active`;

  return (
    <>
    {!open ? (
      <button
        type="button"
        onClick={onToggle}
        className="fixed right-3 top-[4.75rem] z-40 inline-flex h-10 items-center gap-2 rounded-full border border-zinc-800 bg-zinc-950/95 px-3 text-xs font-semibold text-zinc-200 shadow-[0_12px_35px_rgba(0,0,0,0.35)] backdrop-blur hover:bg-zinc-900 lg:hidden"
      >
        <PanelRight className="h-4 w-4 text-emerald-300" />
        <span>Context</span>
      </button>
    ) : null}
    {open ? <button type="button" aria-label="Close context" onClick={onClose} className="fixed inset-0 z-30 bg-black/55 backdrop-blur-sm lg:hidden" /> : null}
    <aside className={`scrollbar-soft fixed bottom-0 right-0 top-16 z-40 w-[min(22rem,90vw)] min-w-0 overflow-x-hidden border-l border-zinc-800/70 bg-[#0b0b0d] p-3 shadow-[-24px_0_80px_rgba(0,0,0,0.45)] transition duration-200 lg:sticky lg:top-16 lg:z-auto lg:h-[calc(100vh-4rem)] lg:w-auto lg:overflow-y-auto lg:shadow-none ${open ? "translate-x-0 opacity-100" : "translate-x-[calc(100%+1rem)] opacity-0 lg:pointer-events-none lg:translate-x-0"}`}>
      <div
        role="separator"
        aria-label="Resize context sidebar"
        className="absolute left-[-4px] top-0 z-20 hidden h-full w-2 cursor-col-resize bg-transparent transition hover:bg-emerald-400/25 lg:block"
        onMouseDown={(event) => {
          event.preventDefault();
          onResizeStart(event.clientX);
        }}
      />
      <div className="mb-3 flex items-center justify-between gap-2 lg:hidden">
        <div className="text-xs font-semibold uppercase tracking-[0.24em] text-emerald-300">Context</div>
        <button type="button" onClick={onClose} className="inline-flex h-9 w-9 items-center justify-center rounded-full border border-zinc-800 bg-zinc-950 text-zinc-300">
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="flex min-w-0 items-center gap-2">
        <div className="grid min-w-0 flex-1 grid-cols-2 gap-1 rounded-2xl bg-zinc-900/70 p-1">
          {(["context", "activity"] as InspectorMode[]).map((item) => (
            <button
              key={item}
              type="button"
              onClick={() => setMode(item)}
              className={`min-w-0 truncate rounded-xl px-3 py-2 text-xs font-semibold capitalize transition ${mode === item ? "bg-zinc-100 text-zinc-950" : "text-zinc-500 hover:text-zinc-200"}`}
            >
              {item}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-950/70 text-zinc-400 transition hover:border-emerald-500/35 hover:text-zinc-100 lg:inline-flex"
          aria-label="Collapse context sidebar"
          title="Collapse context"
        >
          <PanelRightClose className="h-4 w-4" />
        </button>
      </div>

      {mode === "context" ? (
        <div className="mt-4 space-y-4">
          <InspectorSection title="Workspace" icon={<Command className="h-4 w-4" />}>
            <div className="rounded-2xl border border-zinc-800 bg-zinc-950/65 px-3 py-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="truncate text-sm font-semibold text-zinc-100">{title}</div>
                  <div className="mt-1 truncate text-xs text-zinc-500">{subtitle}</div>
                </div>
                <div className="inline-flex shrink-0 items-center gap-2 rounded-full border border-zinc-800 bg-zinc-900/70 px-2.5 py-1 text-xs font-medium text-zinc-300">
                  {busy ? <LoaderCircle className="h-3.5 w-3.5 animate-spin text-amber-300" /> : <span className="h-2 w-2 rounded-full bg-emerald-400" />}
                  {busy ? "Working" : "Ready"}
                </div>
              </div>
              <div className="mt-3 grid gap-2">
                {stateStrip.map((item) => (
                  <SignalRow key={item.label} label={item.label} ok={Boolean(item.ok)} value={item.value || "unknown"} />
                ))}
              </div>
            </div>
          </InspectorSection>

          <InspectorSection title="Readiness" icon={<GaugeIcon />}>
            <SignalRow label="Model" ok={Boolean(status?.llm?.credential_present || vaultRuntime?.model?.ready)} value={`${status?.llm?.provider || "unconfigured"} ${status?.llm?.model || ""}`.trim()} />
            <SignalRow label="Gateway" ok={Boolean(vaultRuntime?.gateway?.ready)} value={vaultRuntime?.gateway?.status || "unknown"} />
            <SignalRow label="Telegram" ok={Boolean(vaultRuntime?.telegram?.ready)} value={status?.channels?.runtime?.live_adapters?.join(", ") || "not paired"} />
          </InspectorSection>

          <InspectorSection title="Activity" icon={<Activity className="h-4 w-4" />}>
            <div className="grid gap-2">
              <button type="button" onClick={() => setMode("activity")} className="flex w-full min-w-0 items-center justify-between gap-3 rounded-2xl border border-zinc-800 bg-zinc-950/65 px-3 py-3 text-left transition hover:border-emerald-500/30 hover:bg-zinc-900">
                <span className="min-w-0 text-sm font-medium text-zinc-200">Jobs</span>
                <span className={`shrink-0 text-sm ${attentionJobs.length ? "text-amber-200" : "text-zinc-400"}`}>{jobsSummary}</span>
              </button>
              <button type="button" onClick={() => setMode("activity")} className="flex w-full min-w-0 items-center justify-between gap-3 rounded-2xl border border-zinc-800 bg-zinc-950/65 px-3 py-3 text-left transition hover:border-amber-500/35 hover:bg-zinc-900">
                <span className="min-w-0 text-sm font-medium text-zinc-200">Alerts</span>
                <span className="shrink-0 text-sm text-zinc-400">{alertItems.length} open</span>
              </button>
              <button type="button" onClick={() => setMode("activity")} className="flex w-full min-w-0 items-center justify-between gap-3 rounded-2xl border border-zinc-800 bg-zinc-950/65 px-3 py-3 text-left transition hover:border-emerald-500/30 hover:bg-zinc-900">
                <span className="min-w-0 text-sm font-medium text-zinc-200">Runtime signals</span>
                <span className="shrink-0 text-sm text-zinc-400">{runtimeEvents.length} recent</span>
              </button>
            </div>
          </InspectorSection>

          <InspectorSection title="Setup Shortcuts" icon={<Settings2 className="h-4 w-4" />}>
            <div className="grid grid-cols-2 gap-2">
              <Link href="/settings?tab=setup" className="rounded-2xl border border-zinc-800 bg-zinc-950/65 px-3 py-3 text-sm font-medium text-zinc-200 hover:border-emerald-500/30 hover:bg-zinc-900">Setup</Link>
              <Link href="/connections" className="rounded-2xl border border-zinc-800 bg-zinc-950/65 px-3 py-3 text-sm font-medium text-zinc-200 hover:border-emerald-500/30 hover:bg-zinc-900">Vault</Link>
            </div>
          </InspectorSection>

          {selectedSurface === "manager" ? (
            <InspectorSection title="Next Best Actions" icon={<Wand2 className="h-4 w-4" />}>
              {pendingAction ? (
                <div className="mb-2 rounded-2xl border border-emerald-500/25 bg-emerald-500/10 p-3 text-sm text-emerald-100">
                  Armorer is waiting for your input.
                </div>
              ) : null}
              <div className="grid gap-2">
                {nextActions.map(({ label, prompt, icon: Icon }) => (
                  <button key={prompt} type="button" onClick={() => sendManagerPrompt(prompt)} className="flex items-center gap-3 rounded-2xl border border-zinc-800 bg-zinc-950/65 px-3 py-3 text-left text-sm text-zinc-200 hover:border-emerald-500/30 hover:bg-zinc-900">
                    <Icon className="h-4 w-4 text-emerald-300" />
                    {label}
                  </button>
                ))}
              </div>
            </InspectorSection>
          ) : null}

          {isOpenClawSurface ? (
            <InspectorSection title="Gateway Chat" icon={<Brain className="h-4 w-4" />}>
              <p className="mb-3 text-sm leading-6 text-zinc-500">Advanced direct access to the OpenClaw gateway transcript. Armorer Manager remains the normal setup surface.</p>
              <label className="block text-sm text-zinc-300">
                Transcript key
                <input
                  className="mt-2 w-full rounded-2xl border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 outline-none focus:border-emerald-500/50"
                  value={openclawSessionId}
                  onChange={(event) => setOpenclawSessionId(event.target.value)}
                />
              </label>
              <button type="button" onClick={startFreshOpenClawSession} className="mt-3 inline-flex items-center gap-2 rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800">
                <Plus className="h-3.5 w-3.5" />
                New OpenClaw Chat
              </button>
            </InspectorSection>
          ) : null}

          {selectedAgent && !isOpenClawSurface ? (
            <InspectorSection title="Agent Commands" icon={<Terminal className="h-4 w-4" />}>
              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={() => sendAgentCommand(selectedAgent)} disabled={selectedThread?.busy} className="rounded-full bg-emerald-500 px-3 py-2 text-xs font-semibold text-zinc-950 disabled:opacity-50">
                  Run Default
                </button>
                {(selectedAgent.run_commands || []).map((entry) => {
                  const command = String(entry.command || "").trim();
                  const label = String(entry.label || command || "Run").trim();
                  return (
                    <button key={`${label}-${command}`} type="button" onClick={() => sendAgentCommand(selectedAgent, command)} disabled={selectedThread?.busy} className="rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50">
                      {label}
                    </button>
                  );
                })}
              </div>
              {selectedAgent.dashboard_url ? (
                <Link href={selectedAgent.dashboard_url} target="_blank" className="mt-3 inline-flex items-center gap-2 text-sm text-emerald-300 hover:text-emerald-200">
                  Open dashboard
                  <ExternalLink className="h-3.5 w-3.5" />
                </Link>
              ) : null}
            </InspectorSection>
          ) : null}

        </div>
      ) : null}

      {mode === "activity" ? (
        <div className="mt-4 space-y-4">
          <InspectorSection title="Live Queue" icon={<Activity className="h-4 w-4" />}>
            <div className="grid gap-2">
              {quickJobs.map((job) => (
                <button key={job.job_id} type="button" onClick={() => onAskAboutJob(job)} className="w-full min-w-0 overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-950/65 px-3 py-3 text-left transition hover:border-emerald-500/30 hover:bg-zinc-900">
                  <div className="flex min-w-0 items-center justify-between gap-3">
                    <span className="min-w-0 truncate text-sm font-medium text-zinc-200">Job {job.job_id.slice(0, 8)}</span>
                    <span className="shrink-0 rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-100">{job.status}</span>
                  </div>
                  <div className="mt-1 line-clamp-2 min-w-0 text-xs leading-5 text-zinc-500">{job.message || job.phase || "Waiting for progress."}</div>
                </button>
              ))}
              {quickJobs.length ? null : <div className="text-sm leading-6 text-zinc-500">No active jobs. Recent work appears under Jobs.</div>}
            </div>
            <Link href="/jobs" className="mt-3 inline-flex text-sm font-medium text-emerald-300 hover:text-emerald-200">Open operations</Link>
          </InspectorSection>

          <InspectorSection title="Alerts" icon={<TriangleAlert className="h-4 w-4" />}>
            <div className="grid gap-2">
              {alertItems.slice(0, 5).map((alert, index) => (
                <button key={alert.id || `${alert.ts || "alert"}-${index}`} type="button" onClick={() => onAskAboutAlert(alert)} className="w-full min-w-0 overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-950/65 px-3 py-3 text-left transition hover:border-amber-500/35 hover:bg-zinc-900">
                  <div className="flex min-w-0 items-center justify-between gap-3">
                    <span className="min-w-0 truncate text-sm font-medium text-zinc-200">{alert.agent || alert.primary_flag || "Alert"}</span>
                    <span className="shrink-0 rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-100">{alert.severity || "review"}</span>
                  </div>
                  <div className="mt-1 line-clamp-2 min-w-0 text-xs leading-5 text-zinc-500">{alert.output_preview || alert.input_preview || (alert.flags || []).join(", ") || "Needs attention."}</div>
                </button>
              ))}
              {alertItems.length ? null : <div className="text-sm leading-6 text-zinc-500">No alerts in the recent queue.</div>}
            </div>
            <Link href="/alerts" className="mt-3 inline-flex text-sm font-medium text-emerald-300 hover:text-emerald-200">Open alerts</Link>
          </InspectorSection>

          <InspectorSection title="Runtime Signals" icon={<Radio className="h-4 w-4" />}>
            <div className="grid gap-2">
              {runtimeEvents.slice(0, 6).map((event, index) => (
                <button key={event.id || `${event.ts || "event"}-${index}`} type="button" onClick={() => onAskAboutRuntimeEvent(event)} className="w-full min-w-0 overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-950/65 px-3 py-3 text-left transition hover:border-emerald-500/30 hover:bg-zinc-900">
                  <div className="flex min-w-0 items-center justify-between gap-3">
                    <span className="min-w-0 truncate text-sm font-medium text-zinc-200">{event.agent_alias || event.event_type || "Runtime"}</span>
                    <span className="shrink-0 rounded-full bg-zinc-800 px-2 py-0.5 text-[11px] font-medium text-zinc-300">{event.verdict || event.severity || "signal"}</span>
                  </div>
                  <div className="mt-1 min-w-0 truncate text-xs leading-5 text-zinc-500" title={event.path || event.dst_host || event.subtype || "Recent runtime event."}>{event.path || event.dst_host || event.subtype || "Recent runtime event."}</div>
                </button>
              ))}
              {runtimeEvents.length ? null : <div className="text-sm leading-6 text-zinc-500">No recent runtime events.</div>}
            </div>
            <Link href="/runtime-events" className="mt-3 inline-flex text-sm font-medium text-emerald-300 hover:text-emerald-200">Open runtime</Link>
          </InspectorSection>
        </div>
      ) : null}
    </aside>
    </>
  );
}

function InspectorSection({ title, icon, children }: { title: string; icon: ReactNode; children: ReactNode }) {
  return (
    <section className="min-w-0 overflow-hidden rounded-3xl border border-zinc-800/70 bg-zinc-950/55 p-4">
      <div className="flex min-w-0 items-center gap-2 text-xs uppercase tracking-[0.2em] text-zinc-500">
        {icon}
        <span className="min-w-0 truncate">{title}</span>
      </div>
      <div className="mt-3 min-w-0">{children}</div>
    </section>
  );
}

function SignalRow({ label, ok, value }: { label: string; ok: boolean; value: string }) {
  return (
    <div className="flex min-w-0 items-center justify-between gap-3 border-b border-zinc-800/70 py-2 last:border-0">
      <div className="flex min-w-0 items-center gap-2 text-sm text-zinc-300">
        <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass(ok)}`} />
        <span className="min-w-0 truncate">{label}</span>
      </div>
      <div className={`min-w-0 truncate text-right text-sm ${statusTone(ok)}`}>{value || "unknown"}</div>
    </div>
  );
}

function JobTimeline({ job, compact = false }: { job: JobPayload; compact?: boolean }) {
  const done = ["completed"].includes(String(job.status).toLowerCase());
  const failed = ["failed"].includes(String(job.status).toLowerCase());
  return (
    <div className={`rounded-3xl border ${failed ? "border-rose-500/25 bg-rose-500/10" : done ? "border-emerald-500/20 bg-emerald-500/10" : "border-zinc-800 bg-zinc-950/70"} p-4`}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold text-zinc-100">Job {job.job_id.slice(0, 8)}</div>
          <div className="mt-1 text-xs text-zinc-500">{job.type || "task"} • {job.phase || "pending"}</div>
        </div>
        <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${failed ? "bg-rose-500/15 text-rose-100" : done ? "bg-emerald-500/15 text-emerald-100" : "bg-amber-500/10 text-amber-100"}`}>
          {job.status}
        </span>
      </div>
      <div className="mt-3 text-sm leading-6 text-zinc-400">{job.message}</div>
      {!compact && job.recent_output?.length ? (
        <pre className="mt-3 max-h-40 overflow-auto whitespace-pre-wrap rounded-2xl bg-black/40 p-3 text-xs text-zinc-300">
          {job.recent_output.slice(-10).join("\n")}
        </pre>
      ) : null}
    </div>
  );
}

function SetupBanner() {
  return (
    <div className="rounded-3xl border border-amber-500/30 bg-amber-500/10 p-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-3">
          <TriangleAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-300" />
          <div>
            <div className="text-sm font-semibold text-amber-100">Armorer needs a model credential before it can answer reliably.</div>
            <p className="mt-1 text-sm leading-6 text-amber-100/75">Finish the setup checklist in Settings, then come back here.</p>
          </div>
        </div>
        <Link href="/settings?tab=setup" className="inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-full bg-amber-200 px-4 text-sm font-semibold text-zinc-950 hover:bg-amber-100">
          Open Setup
          <ChevronRight className="h-4 w-4" />
        </Link>
      </div>
    </div>
  );
}

function RuntimeNoticeBanner({ notice, onClose }: { notice: RuntimeNotice; onClose: () => void }) {
  return (
    <div className="rounded-3xl border border-rose-500/30 bg-rose-500/10 p-5 text-rose-50">
      <div className="flex items-start gap-3">
        <TriangleAlert className="mt-0.5 h-5 w-5 shrink-0 text-rose-200" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold">{notice.message}</div>
          <p className="mt-1 text-sm leading-6 text-rose-100/80">{notice.detail}</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-rose-300/20 text-rose-100 transition hover:bg-rose-200/10"
          aria-label="Dismiss runtime notice"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

function Notice({ tone, children }: { tone: "warn" | "danger"; children: ReactNode }) {
  return (
    <div className={`mb-3 rounded-2xl border px-4 py-3 text-sm ${tone === "danger" ? "border-rose-500/30 bg-rose-500/10 text-rose-100" : "border-amber-500/30 bg-amber-500/10 text-amber-100"}`}>
      {children}
    </div>
  );
}

function EmptySurface() {
  return (
    <div className="flex h-[calc(100vh-16rem)] items-center justify-center px-6 text-center">
      <div>
        <Command className="mx-auto h-8 w-8 text-zinc-600" />
        <h3 className="mt-4 text-lg font-semibold text-zinc-200">Select an agent surface</h3>
        <p className="mt-2 max-w-md text-sm leading-6 text-zinc-500">Choose Armorer, OpenClaw, or an installed agent from the rail to open its workstream.</p>
      </div>
    </div>
  );
}

function GaugeIcon() {
  return <CheckCircle2 className="h-4 w-4" />;
}
