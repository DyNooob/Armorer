import type { AgentPolicyDecision, JsonObject } from "@armorer/shared";
import { classifyAgentBrowserCommandRisk } from "@armorer/core";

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
    return allow(scope, "Operator setup is allowed after required fields are present; approvals are reserved for real trust boundaries.");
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
    return allow("browser", "Browser runtime status is read-only.", { riskClass: "safe" });
  }
  if (input.toolName === "armorer_agent_browser_auth_sync") {
    return ask("browser", input, "Borrowing assigned Vault credentials for a browser auth profile requires approval.", {
      binding: policyApprovalBinding(input, "vault-auth-sync"),
      riskClass: "approval-required"
    });
  }
  const args = Array.isArray(input.args.args)
    ? input.args.args.map((item) => String(item || "").trim()).filter(Boolean)
    : [];
  const risk = classifyAgentBrowserCommandRisk(args, { allowSubmit: Boolean(input.args.allow_submit || input.args.allowSubmit) });
  if (risk.action === "deny") return deny("browser", risk.reason, { riskClass: risk.risk_class });
  return allow("browser", risk.reason, {
    binding: policyApprovalBinding(input, risk.command_family),
    riskClass: risk.risk_class
  });
}

export function policyEventPayload(decision: AgentPolicyDecision, input: AgentPolicyInput): JsonObject {
  return {
    action: decision.action,
    reason: decision.reason,
    scope: decision.scope,
    approval_id: decision.approval_id || "",
    approval_binding: decision.approval_binding || "",
    risk_class: decision.risk_class || "",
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
    if (safeFullAutoShellCommand(command)) {
      return allow(scope, "Full Auto shell policy allows this focused diagnostic or app-local repair command.", {
        binding: policyApprovalBinding(input, "safe-shell"),
        riskClass: "safe"
      });
    }
    return ask(scope, input, "Shell command is outside the Full Auto repair profile and needs explicit approval.", {
      binding: policyApprovalBinding(input, "unknown-shell"),
      riskClass: "approval-required"
    });
  }
  if (input.toolName === "write" || input.toolName === "edit") {
    return ask(scope, input, "File edits require approval through the policy service.");
  }
  return allow(scope, "Read-only local inspection is allowed in operator/diagnostic/deep mode.");
}

function safeFullAutoShellCommand(command: string): boolean {
  const parsed = parseScopedShellCommand(command);
  if (!parsed) return false;
  const { cwd, command: scoped } = parsed;
  const words = splitShellWords(scoped);
  if (!words.length) return false;
  const [bin, ...args] = words;
  if (["pwd"].includes(bin) && args.length === 0) return true;
  if (bin === "docker") return safeDockerCommand(args);
  if (bin === "git") return safeGitCommand(args);
  if (["ls", "find", "rg", "grep", "cat", "sed", "tail", "head"].includes(bin)) return safeReadCommand(bin, args, cwd);
  if (bin === "pnpm") return safePnpmRepairCommand(args, cwd);
  if (bin === "rm") return safeArmorerCleanupCommand(args, cwd);
  return false;
}

function dangerousShellCommandReason(command: string): string {
  const normalized = command.replace(/\s+/g, " ").trim();
  const lowered = normalized.toLowerCase();
  if (/^(?:env|printenv|set)(?:\s|$)|\/proc\/(?:self|\d+)\/environ/i.test(normalized)) {
    return "Dumping process environments is denied because it may expose credentials.";
  }
  if (/\b(?:node|tsx|npx)\b[\s\S]*(?:\s-e\b|--eval|--input-type)|\bpnpm\s+(?:exec|dlx|run)\b/i.test(normalized)
    && !/^(?:cd\s+("[^"]+"|'[^']+'|\S+)\s*&&\s*)?pnpm\s+exec\s+tsx\s+scripts\/upgrade-state\.ts\s+set\b/.test(normalized)
    && !/^(?:cd\s+("[^"]+"|'[^']+'|\S+)\s*&&\s*)?pnpm\s+rebuild\s+better-sqlite3\b/.test(normalized)) {
    return "Unknown interpreter or package-script execution requires approval and cannot run in Full Auto.";
  }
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

function parseScopedShellCommand(command: string): { cwd: string; command: string } | null {
  const trimmed = command.trim();
  if (/[;&|`]/.test(trimmed.replace(/^cd\s+("[^"]+"|'[^']+'|\S+)\s*&&\s*/, ""))) return null;
  const cdMatch = trimmed.match(/^cd\s+("[^"]+"|'[^']+'|\S+)\s*&&\s*([\s\S]+)$/);
  if (!cdMatch) return { cwd: "", command: trimmed };
  const cwd = unquoteShellWord(cdMatch[1]);
  if (!safeArmorerOwnedPath(cwd)) return null;
  return { cwd, command: cdMatch[2].trim() };
}

function splitShellWords(command: string): string[] {
  const words: string[] = [];
  const pattern = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(command))) {
    words.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return words;
}

function unquoteShellWord(value: string): string {
  return String(value || "").replace(/^["']|["']$/g, "");
}

function safeDockerCommand(args: string[]): boolean {
  const joined = args.join(" ");
  if (/^(?:ps|info|context ls|version)$/.test(joined)) return true;
  if (args[0] === "logs" && args[1] === "--tail" && /^\d{1,4}$/.test(args[2] || "") && args[3] && /^[\w./:-]+$/.test(args[3])) return true;
  return false;
}

function safeGitCommand(args: string[]): boolean {
  const subcommand = args[0] || "";
  if (!["status", "log", "show", "rev-parse"].includes(subcommand)) return false;
  return args.every((arg) => !/[;&|`$<>]/.test(arg));
}

function safeReadCommand(bin: string, args: string[], cwd: string): boolean {
  const joined = args.join(" ");
  if (!args.length && ["ls", "find", "rg"].includes(bin)) return true;
  if (bin === "sed" && args[0] !== "-n") return false;
  if (/(?:\.ssh|\.gnupg|auth\.json|armorer-vault\.json|armorer-vault\.key|vault\.json|\.env\b|id_rsa|id_ed25519)/i.test(joined)) return false;
  if (/[;&|`$<>]/.test(joined)) return false;
  if (!cwd && args.some((arg) => arg.startsWith("/") && !safeArmorerOwnedPath(arg))) return false;
  return true;
}

function safePnpmRepairCommand(args: string[], cwd: string): boolean {
  if (!safeArmorerOwnedPath(cwd)) return false;
  if (args.join(" ") === "exec tsx scripts/upgrade-state.ts set") return true;
  if (args.join(" ") === "rebuild better-sqlite3") return true;
  return false;
}

function safeArmorerCleanupCommand(args: string[], cwd: string): boolean {
  if (args[0] !== "-f") return false;
  if (!safeArmorerOwnedPath(cwd)) return false;
  return args.slice(1).every((target) =>
    !target.includes("..") &&
    (/^data\/(?:circuit-breaker\.json|cli\.sock|ncl\.sock)$/.test(target) || /armorer-nanoclaw/.test(target))
  );
}

function safeArmorerOwnedPath(path: string): boolean {
  if (!path) return false;
  return /(?:^|\/)(?:\.armorer|Armorer|installed|nanoclaw|openclaw)(?:\/|$)/i.test(path) || path.startsWith("/app/");
}

function allow(scope: string, reason: string, options: { binding?: string; riskClass?: string } = {}): AgentPolicyDecision {
  return { action: "allow", scope, reason, approval_binding: options.binding, risk_class: options.riskClass };
}

function ask(scope: string, input: AgentPolicyInput, reason: string, options: { binding?: string; riskClass?: string } = {}): AgentPolicyDecision {
  const binding = options.binding || policyApprovalBinding(input, scope);
  return {
    action: "ask",
    scope,
    reason,
    approval_id: `${input.runId || "run"}:${input.toolName}:${stableHash(binding)}`,
    approval_binding: binding,
    risk_class: options.riskClass
  };
}

function deny(scope: string, reason: string, options: { riskClass?: string } = {}): AgentPolicyDecision {
  return { action: "deny", scope, reason, risk_class: options.riskClass || "denied" };
}

function policyApprovalBinding(input: AgentPolicyInput, risk: string): string {
  const raw = stableJson({
    tool: input.toolName,
    risk,
    target: risk === "lifecycle" ? lifecycleApprovalTarget(input.args) : undefined,
    args: input.toolName === "armorer_agent_browser_run"
      ? { args: Array.isArray(input.args.args) ? input.args.args.map(String) : [] }
      : risk === "lifecycle"
        ? {}
      : input.args
  });
  return `${risk}:${stableHash(raw)}`;
}

function lifecycleApprovalTarget(args: Record<string, unknown>): string {
  const target = String(args.alias || args.agent || args.app || args.name || "").trim().toLowerCase();
  return target || "unknown";
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function stableHash(value: string): string {
  let hash = 5381;
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash << 5) + hash) ^ value.charCodeAt(index);
  }
  return (hash >>> 0).toString(36);
}
