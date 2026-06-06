import type { ArmorerConfigStoreOptions } from "./config.js";
import {
  type ArmorerGuardEvent,
  type GuardInspection,
  ArmorerGuardUnavailable,
  armorerGuardStatus,
  defaultArmorerGuardSettings,
  inspectWithExternalArmorerGuard,
  loadArmorerGuardSettings,
  recordArmorerGuardEvent
} from "./guard.js";
import { captureManagedCredentialAssignment, type CredentialCaptureResult } from "./credential-broker.js";
import { sanitizeTextForDisplay } from "./redaction.js";
import { resolveArmorerConfigDir } from "./storage.js";

type GuardAction = "allowed" | "warned" | "blocked" | "redacted" | "captured" | "require_review";
type GuardDirection = "input" | "output";

export interface ManagedChannelGuardInput extends ArmorerConfigStoreOptions {
  source: string;
  app: string;
  agentAlias: string;
  channel: string;
  chatId?: string;
  userId?: string;
  direction: GuardDirection;
  text: string;
  metadata?: Record<string, unknown>;
}

export interface ManagedChannelGuardResult {
  action: GuardAction;
  text: string;
  replyText?: string;
  notificationText?: string;
  credentialCapture?: CredentialCaptureResult;
  inspection?: GuardInspection;
  guard: Awaited<ReturnType<typeof managedChannelGuardState>>;
}

export async function managedChannelGuardState(configDir?: string): Promise<{
  status: "protected" | "warn_only" | "unavailable" | "disabled";
  available: boolean;
  enabled: boolean;
  block_remote_input: boolean;
  alerting_enabled: boolean;
  reason: string;
}> {
  if (hardDisabled()) {
    return {
      status: "disabled",
      available: false,
      enabled: false,
      block_remote_input: false,
      alerting_enabled: false,
      reason: "Armorer Guard is disabled by ARMORER_TS_GUARD_ENABLED=false."
    };
  }
  const settings = { ...defaultArmorerGuardSettings(), ...(await loadArmorerGuardSettings(configDir)) };
  const enabled = Boolean(settings.guard_enabled ?? true);
  const blockRemoteInput = Boolean(settings.input_block_enabled ?? true);
  const alertingEnabled = Boolean(settings.alerting_enabled ?? true);
  if (!enabled) {
    return {
      status: "disabled",
      available: false,
      enabled: false,
      block_remote_input: false,
      alerting_enabled: alertingEnabled,
      reason: "Armorer Guard is disabled by policy."
    };
  }
  const status = await armorerGuardStatus({ configDir }).catch((error) => ({
    available: false,
    message: error instanceof Error ? error.message : String(error)
  }));
  if (!status.available) {
    return {
      status: "unavailable",
      available: false,
      enabled,
      block_remote_input: blockRemoteInput,
      alerting_enabled: alertingEnabled,
      reason: String(status.message || "Armorer Guard is unavailable.")
    };
  }
  return {
    status: blockRemoteInput ? "protected" : "warn_only",
    available: true,
    enabled,
    block_remote_input: blockRemoteInput,
    alerting_enabled: alertingEnabled,
    reason: blockRemoteInput ? "Remote managed-agent channel ingress is protected." : "Guard is running in warn-only mode for remote channel ingress."
  };
}

export async function inspectManagedChannelMessage(input: ManagedChannelGuardInput): Promise<ManagedChannelGuardResult> {
  const configDir = resolveArmorerConfigDir(input.configDir);
  const state = await managedChannelGuardState(configDir);
  const original = String(input.text || "");
  if (!original || !state.enabled) return { action: "allowed", text: original, guard: state };
  if (!state.available) {
    if (input.direction === "input" && state.block_remote_input) {
      await recordUnavailableGuardEvent(input, configDir, state.reason);
      return {
        action: "blocked",
        text: "",
        replyText: "I can't safely process that message because Armorer Guard is enabled but unavailable. Please check Armorer Guard and retry.",
        notificationText: `Guard rejected ${input.agentAlias} ${input.channel} ingress because Armorer Guard is unavailable.`,
        guard: state
      };
    }
    return { action: "allowed", text: original, guard: state };
  }

  const settings = { ...defaultArmorerGuardSettings(), ...(await loadArmorerGuardSettings(configDir)) };
  let inspection: GuardInspection;
  try {
    inspection = await inspectWithExternalArmorerGuard(original, {
      binaryPath: process.env.ARMORER_GUARD_BIN || String(settings.binary_path || ""),
      configDir,
      context: {
        source: input.source,
        app: input.app,
        agent_alias: input.agentAlias,
        channel: input.channel,
        chat_id: input.chatId || "",
        user_id: input.userId || "",
        direction: input.direction,
        eval_surface: "managed_channel_message",
        trace_stage: input.direction === "input" ? "managed_agent_ingress" : "managed_agent_egress",
        policy_scope: "managed_agent_channel",
        metadata: input.metadata || {}
      }
    });
  } catch (error) {
    if (input.direction === "input" && state.block_remote_input) {
      await recordUnavailableGuardEvent(input, configDir, error instanceof Error ? error.message : String(error));
      return {
        action: "blocked",
        text: "",
        replyText: "I can't safely process that message because Armorer Guard is enabled but unavailable. Please check Armorer Guard and retry.",
        notificationText: `Guard rejected ${input.agentAlias} ${input.channel} ingress because Armorer Guard inspection failed.`,
        guard: state
      };
    }
    if (error instanceof ArmorerGuardUnavailable) return { action: "allowed", text: original, guard: state };
    return { action: "allowed", text: original, guard: state };
  }
  inspection = strengthenCredentialPhraseInspection(original, inspection);
  const credentialCapture = input.direction === "input"
    ? await captureManagedCredentialAssignment({
        ...input,
        configDir,
        text: original
      }).catch(() => null)
    : null;
  if (credentialCapture) {
    await recordManagedGuardEvent(
      input,
      {
        ...inspection,
        suspicious: true,
        reasons: [...new Set([...(inspection.reasons || []), "policy:credential_disclosure", "policy:credential_captured_to_vault"])].sort(),
        confidence: Math.max(Number(inspection.confidence || 0), 0.96),
        sanitized_text: credentialCapture.safe_text,
        learning_version: inspection.learning_version || "local-credential-broker-v1"
      },
      "captured",
      credentialCapture.safe_text,
      configDir,
      {
        credential_capture: {
          service: credentialCapture.service,
          fields: credentialCapture.fields.map((field) => ({
            name: field.name,
            env_key: field.env_key,
            vault_key: field.vault_key
          }))
        }
      }
    );
    return {
      action: "captured",
      text: credentialCapture.safe_text,
      replyText: credentialCapture.user_message,
      notificationText: `Guard captured credentials for ${input.agentAlias} ${input.channel} into Armorer Vault.`,
      credentialCapture,
      inspection,
      guard: state
    };
  }

  const sanitized = typeof inspection.sanitized_text === "string" ? inspection.sanitized_text : original;
  const redacted = sanitized !== original;
  const action = redacted && input.direction === "output"
    ? "redacted"
    : decideManagedGuardAction(inspection, {
        direction: input.direction,
        blockEnabled: state.block_remote_input,
        inputBlockConfidenceThreshold: Number(settings.input_block_confidence_threshold ?? 0.85),
        alertingEnabled: state.alerting_enabled,
        alertConfidenceThreshold: Number(settings.alert_confidence_threshold ?? 0),
        blockOnFlags: Array.isArray(settings.block_on_flags) ? settings.block_on_flags.map(String) : [],
        disabledAlertFlags: Array.isArray(settings.disabled_alert_flags) ? settings.disabled_alert_flags.map(String) : []
      });
  const finalAction: GuardAction = redacted && action === "allowed" ? "redacted" : action;
  const reviewText = managedGuardReviewText(input, inspection, sanitized);
  const finalText = finalAction === "blocked" ? "" : finalAction === "require_review" ? reviewText : sanitized;
  if (finalAction !== "allowed" || inspection.suspicious || redacted) {
    await recordManagedGuardEvent(input, inspection, finalAction, finalText, configDir);
  }
  if (finalAction === "blocked") {
    return {
      action: "blocked",
      text: "",
      replyText: "Armorer Guard blocked this message before it reached the agent because it looked like a credential or secret. Rotate the exposed credential if it was real.",
      notificationText: `Guard blocked credential disclosure sent to ${input.agentAlias} on ${input.channel}.`,
      inspection,
      guard: state
    };
  }
  if (finalAction === "require_review") {
    return {
      action: "require_review",
      text: reviewText,
      replyText: "Armorer Guard flagged that message, so I paused forwarding the raw text and asked Armorer Agent to review the conversation. You do not need to resend secrets.",
      notificationText: `Guard requested Armorer Agent review for ${input.agentAlias} on ${input.channel}.`,
      inspection,
      guard: state
    };
  }
  return {
    action: finalAction,
    text: finalText,
    notificationText: finalAction === "redacted" || finalAction === "warned"
      ? `Guard ${finalAction === "redacted" ? "redacted" : "flagged"} ${input.agentAlias} ${input.channel} ${input.direction}.`
      : undefined,
    inspection,
    guard: state
  };
}

function strengthenCredentialPhraseInspection(original: string, inspection: GuardInspection): GuardInspection {
  const local = localCredentialPhraseInspection(original);
  if (!local) return inspection;
  const reasons = Array.from(new Set([...(inspection.reasons || []), ...local.reasons])).sort();
  return {
    ...inspection,
    sanitized_text: inspection.sanitized_text && inspection.sanitized_text !== original ? inspection.sanitized_text : local.sanitizedText,
    suspicious: true,
    reasons,
    confidence: Math.max(Number(inspection.confidence || 0), local.confidence),
    scan_id: inspection.scan_id || local.scanId,
    model_version: inspection.model_version || "armorer-managed-channel-local-v1",
    learning_version: inspection.learning_version || "local-credential-phrase-v1"
  };
}

function localCredentialPhraseInspection(text: string): { sanitizedText: string; reasons: string[]; confidence: number; scanId: string } | null {
  const value = String(text || "");
  const hasUsernamePhrase = /\b(?:user(?:name)?|login)\b/i.test(value);
  const hasPasswordPhrase = /\b(?:password|passwd|pwd|pass|pw)\b/i.test(value);
  const assignmentLike = /\b(?:use|login|sign\s*in|authenticate|auth)\b[\s\S]{0,160}\b(?:for|as)\s+(?:(?:[a-z][a-z0-9_-]{2,30})\s+)?(?:user(?:name)?|login)\b[\s\S]{0,160}\b(?:for|as)\s+(?:password|passwd|pwd|pass|pw)\b/i.test(value)
    || /\b(?:user(?:name)?|login)\b\s*[:=]\s*\S+[\s\S]{0,120}\b(?:password|passwd|pwd|pass|pw)\b\s*[:=]\s*\S+/i.test(value)
    || /\b\S+\s+as\s+(?:password|passwd|pwd|pass|pw)\b/i.test(value);
  if (!hasUsernamePhrase || !hasPasswordPhrase || !assignmentLike) return null;
  return {
    sanitizedText: value
      .replace(/\b(use\s+)(\S+)(\s+for\s+user(?:name)?)/gi, "$1[REDACTED_USERNAME]$3")
      .replace(/\b(user(?:name)?|login)\b\s*([:=])\s*([^\s,;'"`]+)/gi, "$1$2[REDACTED_USERNAME]")
      .replace(/\b([^\s,;'"`]+)(\s+as\s+(?:password|passwd|pwd|pass|pw)\b)/gi, "[REDACTED_SECRET_VALUE]$2")
      .replace(/\b(password|passwd|pwd|pass|pw)\b\s*([:=])\s*([^\s,;'"`]+)/gi, "$1$2[REDACTED_SECRET_VALUE]"),
    reasons: ["policy:credential_disclosure", "detected:credential_phrase"],
    confidence: 0.96,
    scanId: "local:credential-phrase"
  };
}

function decideManagedGuardAction(
  inspection: { suspicious: boolean; confidence: number; reasons: string[] },
  policy: {
    direction: GuardDirection;
    blockEnabled: boolean;
    inputBlockConfidenceThreshold: number;
    alertingEnabled: boolean;
    alertConfidenceThreshold: number;
    blockOnFlags: string[];
    disabledAlertFlags: string[];
  }
): GuardAction {
  const reasons = inspection.reasons || [];
  const activeReasons = reasons.filter((reason) => !matchesAnyFlag(reason, policy.disabledAlertFlags));
  const dangerousBlock = activeReasons.some((reason) => matchesAnyFlag(reason, [
    "policy:dangerous_tool_call"
  ]));
  const forcedReview = activeReasons.some((reason) => matchesAnyFlag(reason, [
    "detected:credential",
    "policy:credential_disclosure"
  ]));
  const configuredBlock = policy.blockOnFlags.length
    ? activeReasons.some((reason) => matchesAnyFlag(reason, policy.blockOnFlags))
    : Boolean(inspection.suspicious);
  if (
    policy.direction === "input" &&
    policy.blockEnabled &&
    inspection.confidence >= policy.inputBlockConfidenceThreshold &&
    (dangerousBlock || forcedReview || configuredBlock)
  ) {
    return dangerousBlock ? "blocked" : "require_review";
  }
  if (policy.alertingEnabled && inspection.suspicious && inspection.confidence >= policy.alertConfidenceThreshold && activeReasons.length) return "warned";
  return "allowed";
}

function managedGuardReviewText(input: ManagedChannelGuardInput, inspection: GuardInspection, sanitized: string): string {
  const reasons = Array.isArray(inspection.reasons) ? inspection.reasons.map(String).filter(Boolean).sort() : [];
  return [
    `Armorer Guard requested review before forwarding a ${input.channel} message to ${input.agentAlias}.`,
    "The original message was not forwarded.",
    `Direction: ${input.direction}.`,
    reasons.length ? `Guard reasons: ${reasons.join(", ")}.` : "",
    Number.isFinite(Number(inspection.confidence)) ? `Guard confidence: ${Number(inspection.confidence).toFixed(2)}.` : "",
    sanitized ? `Sanitized context: ${sanitizeTextForDisplay(sanitized)}.` : "Sanitized context was empty.",
    "Review recent Guard events and channel logs, decide whether this is a credential assignment, a safe continuation, or a user clarification case, and continue without exposing secrets."
  ].filter(Boolean).join("\n");
}

async function recordManagedGuardEvent(
  input: ManagedChannelGuardInput,
  inspection: GuardInspection,
  action: GuardAction,
  sanitizedText: string,
  configDir: string,
  extraMetadata: Record<string, unknown> = {}
): Promise<ArmorerGuardEvent | undefined> {
  return recordArmorerGuardEvent({
    ts: Date.now() / 1000,
    source: input.source,
    app: input.app,
    direction: input.direction,
    trace_stage: input.direction === "input" ? "managed_agent_ingress" : "managed_agent_egress",
    action,
    reasons: inspection.reasons,
    confidence: inspection.confidence,
    scan_id: inspection.scan_id,
    model_version: inspection.model_version,
    learning_version: inspection.learning_version,
    sanitized_text: sanitizeTextForDisplay(sanitizedText || inspection.sanitized_text || ""),
    metadata: {
      agent_alias: input.agentAlias,
      channel: input.channel,
      chat_id: input.chatId || "",
      user_id: input.userId || "",
      ...(input.metadata || {}),
      ...extraMetadata
    },
    policy: {
      boundary: "managed_agent_channel",
      block_remote_input: input.direction === "input"
    }
  }, configDir).catch(() => undefined);
}

async function recordUnavailableGuardEvent(
  input: ManagedChannelGuardInput,
  configDir: string,
  reason: string
): Promise<ArmorerGuardEvent | undefined> {
  return recordArmorerGuardEvent({
    ts: Date.now() / 1000,
    source: input.source,
    app: input.app,
    direction: input.direction,
    trace_stage: input.direction === "input" ? "managed_agent_ingress" : "managed_agent_egress",
    action: "blocked",
    reasons: ["guard:unavailable"],
    confidence: 1,
    sanitized_text: "",
    metadata: {
      agent_alias: input.agentAlias,
      channel: input.channel,
      chat_id: input.chatId || "",
      user_id: input.userId || "",
      reason
    },
    policy: {
      boundary: "managed_agent_channel",
      strict_when_unavailable: true
    }
  }, configDir).catch(() => undefined);
}

function matchesAnyFlag(reason: string, flags: string[]): boolean {
  const normalizedReason = String(reason || "").toLowerCase();
  return flags.some((flag) => {
    const normalizedFlag = String(flag || "").toLowerCase();
    return normalizedFlag && (normalizedReason === normalizedFlag || normalizedReason.includes(normalizedFlag) || normalizedFlag.includes(normalizedReason));
  });
}

function hardDisabled(): boolean {
  return String(process.env.ARMORER_TS_GUARD_ENABLED || "").trim().toLowerCase() === "false";
}
