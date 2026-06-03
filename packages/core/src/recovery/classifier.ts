import type { FailureClass, FailureSignal } from "./types.js";

type Rule = {
  failureClass: FailureClass;
  pattern: RegExp;
};

const RULES: Rule[] = [
  {
    failureClass: "native_module_node_mismatch",
    pattern: /NODE_MODULE_VERSION\s+\d+.*was compiled against.*Node\.js/i
  },
  {
    failureClass: "native_module_node_mismatch",
    pattern: /better-sqlite3[\s\S]{0,400}NODE_MODULE_VERSION|NODE_MODULE_VERSION[\s\S]{0,400}better-sqlite3/i
  },
  {
    failureClass: "subagent_socket_unreachable",
    pattern: /ENOENT.*cli\.sock|EACCES.*ncl\.sock|connect ENOENT.*sock|ECONNREFUSED.*sock|(?:daemon|service|subagent|agent)[\s\S]{0,160}(?:did not open|not reachable|unreachable)[\s\S]{0,160}sock|Start the service .* before running ncl/i
  },
  {
    failureClass: "provider_addon_dependency_failed",
    pattern: /Cannot find module '@anthropic-ai\/.+'|provider addon.*missing/i
  }
];

export function classifyFailure(signal: FailureSignal): FailureClass | null {
  const text = signalText(signal);
  for (const rule of RULES) {
    if (rule.pattern.test(text)) return rule.failureClass;
  }
  return null;
}

export function isGuardPolicySignal(signal: FailureSignal): boolean {
  const reasons = [
    ...(signal.guardReasons || []),
    ...metadataReasons(signal.metadata)
  ].map((reason) => String(reason || "").trim()).filter(Boolean);
  if (reasons.some((reason) => reason === "credential_required" || reason === "dangerous_tool_call" || reason.startsWith("policy:"))) return true;
  const text = signalText(signal);
  return /\bcredential_required\b|\bdangerous_tool_call\b|\bpolicy:[a-z0-9_.:-]+/i.test(text);
}

export function signalText(signal: FailureSignal): string {
  return [
    signal.message || "",
    signal.stderr || "",
    signal.stdout || "",
    ...(signal.recentOutput || []),
    signal.errno || "",
    signal.syscall || "",
    signal.jobType || "",
    JSON.stringify(signal.metadata || {})
  ].join("\n");
}

function metadataReasons(metadata: FailureSignal["metadata"]): string[] {
  if (!metadata) return [];
  const raw = metadata.reasons || metadata.reason || metadata.flags || metadata.guard_reasons;
  if (Array.isArray(raw)) return raw.map(String);
  return raw ? [String(raw)] : [];
}
