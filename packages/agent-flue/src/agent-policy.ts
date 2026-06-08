import type { AgentPolicyDecision, JsonObject } from "@armorer/shared";

import type { AgentMode } from "./agent-mode.js";

export type AgentPolicyScope =
  | "lifecycle"
  | "setup"
  | "secret"
  | "channel"
  | "shell"
  | "file"
  | "connected_app"
  | "browser"
  | "debug"
  | "read"
  | "unknown";

export interface AgentPolicyInput {
  toolName: string;
  args: Record<string, unknown>;
  mode: AgentMode;
  runId?: string;
}

export function evaluateAgentPolicy(input: AgentPolicyInput): AgentPolicyDecision {
  const toolName = input.toolName.trim();
  const scope = scopeForTool(toolName);
  const mode = input.mode.mode;

  if (scope === "read" || scope === "debug") {
    return allow(scope, "Read-only diagnostic tools are allowed.");
  }

  if (scope === "shell" || scope === "file") {
    return evaluateLocalToolPolicy(input, scope);
  }

  if (scope === "browser") {
    return evaluateBrowserPolicy(input);
  }

  if (toolName === "armorer_uninstall_agent") {
    return ask(scope, input, "Uninstalling an app can remove runtime state and requires approval.");
  }

  if (toolName.includes("_delete_") || toolName.endsWith("_delete_model_credential") || toolName.endsWith("_delete_custom_secret")) {
    return ask(scope, input, "Deleting credentials or secrets requires approval.");
  }

  if (toolName === "armorer_settings_update") {
    return ask(scope, input, "Changing Armorer settings requires approval.");
  }

  if (toolName === "armorer_gmail_send" || toolName === "armorer_notion_update") {
    return ask(scope, input, "Sending or mutating connected-app data requires approval.");
  }

  if (scope === "setup") {
    return allow(scope, "Setup tools include their own structured confirmation gates.");
  }

  if (scope === "secret") {
    return allow(scope, "Secret writes are allowed only through Armorer Vault tools and sanitized events.");
  }

  if (scope === "channel") {
    return allow(scope, "Channel tools are owner-scoped and require structured owner input.");
  }

  if (scope === "lifecycle") {
    return allow(scope, "Lifecycle action is allowed for the active Armorer Agent run.");
  }

  if (mode === "quick") {
    return ask(scope, input, "Quick mode cannot perform mutating work without approval.");
  }

  return allow(scope, "No restrictive policy matched.");
}

export function scopeForTool(toolName: string): AgentPolicyScope {
  if (["read", "grep", "glob"].includes(toolName)) return "file";
  if (["write", "edit"].includes(toolName)) return "file";
  if (toolName === "bash") return "shell";
  if (toolName === "task") return "debug";
  if (toolName.includes("_install_agent") || toolName.includes("_run_agent") || toolName.includes("_stop_agent") || toolName.includes("_uninstall_agent")) return "lifecycle";
  if (toolName.includes("_setup") || toolName.includes("_provider_addon") || toolName.includes("_provider_auth")) return "setup";
  if (toolName.includes("_vault_") || toolName.includes("_secret") || toolName.includes("_credential")) return "secret";
  if (toolName.includes("_telegram_") || toolName.includes("_channels_") || toolName.includes("_channel_")) return "channel";
  if (toolName.includes("_gmail_") || toolName.includes("_notion_") || toolName.includes("_drive_") || toolName.includes("_sheets_") || toolName.includes("_calendar_")) return "connected_app";
  if (toolName.includes("_agent_browser_")) return "browser";
  if (toolName.includes("_status") || toolName.includes("_summary") || toolName.includes("_list") || toolName.includes("_get") || toolName.includes("_read") || toolName.includes("_search") || toolName.includes("_runtime_log") || toolName.includes("_diagnose_context")) return "read";
  if (toolName.includes("_diagnose") || toolName.includes("_observability") || toolName.includes("_runtime_events")) return "debug";
  return "unknown";
}

function evaluateBrowserPolicy(input: AgentPolicyInput): AgentPolicyDecision {
  if (input.toolName === "armorer_agent_browser_status") {
    return allow("browser", "Browser runtime status is read-only.");
  }
  if (input.toolName === "armorer_agent_browser_auth_sync") {
    return allow("browser", "Credential sync is allowed only through Armorer Vault and redacted browser auth profiles.");
  }
  const args = Array.isArray(input.args.args)
    ? input.args.args.map((item) => String(item || "").trim()).filter(Boolean)
    : [];
  const command = args.join(" ");
  if (/\b(?:submit|post|comment|send|publish|tweet|dm|delete|purchase|checkout|pay)\b/i.test(command)) {
    return ask("browser", input, "This browser command appears to submit, post, message, purchase, or mutate external state and requires approval.");
  }
  if (/\b(?:auth\s+delete|state\s+clear\s+--all|cookies\s+clear)\b/i.test(command)) {
    return deny("browser", "Clearing browser auth/state is denied by Armorer Agent policy.");
  }
  return allow("browser", "Browser navigation, inspection, and form interaction are allowed for enabled agent-browser sessions.");
}

export function policyEventPayload(decision: AgentPolicyDecision, input: AgentPolicyInput): JsonObject {
  return {
    action: decision.action,
    reason: decision.reason,
    scope: decision.scope,
    approval_id: decision.approval_id || "",
    tool_name: input.toolName,
    mode: input.mode.mode,
    toolset: input.mode.toolset
  };
}

function evaluateLocalToolPolicy(input: AgentPolicyInput, scope: AgentPolicyScope): AgentPolicyDecision {
  if (input.mode.toolset !== "operator" && input.mode.toolset !== "diagnostic" && input.mode.toolset !== "research" && input.mode.toolset !== "deep") {
    return deny(scope, "Local shell and file tools are not available in this agent mode.");
  }
  if (input.toolName === "bash") {
    const command = String(input.args.command || input.args.cmd || "").trim();
    if (!command) return ask(scope, input, "Shell command requires approval because it is empty or unclear.");
    const dangerous = dangerousShellCommandReason(command);
    if (dangerous) return deny(scope, dangerous);
    if (safeFullAutoShellCommand(command)) return allow(scope, "Full Auto shell policy allows this focused diagnostic or app-local repair command.");
    return ask(scope, input, "Shell command is outside the Full Auto repair profile and needs explicit approval.");
  }
  if (input.toolName === "write" || input.toolName === "edit") {
    return ask(scope, input, "File edits require approval through the policy service.");
  }
  return allow(scope, "Read-only local inspection is allowed in operator/diagnostic/deep mode.");
}

function safeFullAutoShellCommand(command: string): boolean {
  const trimmed = command.trim();
  const prefixes = [
    "pwd",
    "ls ",
    "find ",
    "rg ",
    "grep ",
    "docker ps",
    "docker logs --tail",
    "docker info",
    "docker context ls",
    "docker version",
    "git status",
    "git log",
    "git show",
    "git rev-parse",
    "cat ",
    "sed -n",
    "tail ",
    "head ",
    "node ",
    "pnpm ",
    "npx tsx ",
    "tsx "
  ];
  if (prefixes.some((prefix) => trimmed === prefix.trim() || trimmed.startsWith(prefix))) return true;
  if (/^(?:cd\s+("[^"]+"|'[^']+'|\S+)\s*&&\s*)?(?:pnpm|node|tsx|npx tsx)\b/.test(trimmed)) return true;
  if (/^(?:cd\s+("[^"]+"|'[^']+'|\S+)\s*&&\s*)?pnpm\s+exec\s+tsx\s+scripts\/upgrade-state\.ts\s+set\b/.test(trimmed)) return true;
  if (/^(?:cd\s+("[^"]+"|'[^']+'|\S+)\s*&&\s*)?rm\s+-f\s+(?:data\/(?:circuit-breaker\.json|cli\.sock|ncl\.sock)|"[^"]*armorer-nanoclaw[^"]*"|'[^']*armorer-nanoclaw[^']*'|\S*armorer-nanoclaw\S*)[\s\S]*$/.test(trimmed)) {
    return !trimmed.includes("..");
  }
  return false;
}

function dangerousShellCommandReason(command: string): string {
  const normalized = command.replace(/\s+/g, " ").trim();
  const lowered = normalized.toLowerCase();
  if (/\bsudo\b|\bsu\s+-|\bchmod\s+-r\b|\bchown\s+-r\b/.test(lowered)) {
    return "Privileged or broad ownership/permission mutation is denied by Armorer Agent policy.";
  }
  if (/\brm\s+-[^\n;&|]*r[^\n;&|]*f?[^\n;&|]*(?:\s|^)(?:\/|~(?:\/|\b)|\$HOME|\.\.|\*|"\*"|'\*')/.test(normalized) || /\brm\s+-rf\s+\S*(?:home|users|var|etc|usr|opt)\b/i.test(normalized)) {
    return "Broad recursive deletion is denied by Armorer Agent policy.";
  }
  if (/\b(cat|sed|tail|head|less|more|jq)\b[\s\S]*(?:\.ssh|\.gnupg|auth\.json|armorer-vault\.json|armorer-vault\.key|vault\.json|\.env\b|id_rsa|id_ed25519)/i.test(normalized)) {
    return "Printing credential or secret files is denied by Armorer Agent policy.";
  }
  if (/\b(?:curl|wget)\b[\s\S]*\|\s*(?:sh|bash|zsh)\b/i.test(normalized)) {
    return "Downloading and executing remote shell scripts is denied during autonomous repair.";
  }
  if (/\b(?:curl|wget)\b[\s\S]*(?:-x\s*(?:post|put|patch|delete)|--request\s+(?:post|put|patch|delete)|--data|--form)\b/i.test(lowered)) {
    return "Unapproved external network send is denied by Armorer Agent policy.";
  }
  if (/\b(?:ssh|scp|rsync)\b/.test(lowered)) {
    return "Unapproved remote shell or file transfer is denied by Armorer Agent policy.";
  }
  return "";
}

function allow(scope: string, reason: string): AgentPolicyDecision {
  return { action: "allow", scope, reason };
}

function ask(scope: string, input: AgentPolicyInput, reason: string): AgentPolicyDecision {
  return {
    action: "ask",
    scope,
    reason,
    approval_id: `${input.runId || "run"}:${input.toolName}:${Date.now().toString(36)}`
  };
}

function deny(scope: string, reason: string): AgentPolicyDecision {
  return { action: "deny", scope, reason };
}
