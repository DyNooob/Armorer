import type { JobRecord, JsonValue } from "@armorer/shared";

export function sanitizeTextForDisplay(value: string): string {
  return String(value ?? "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/(Sensitive value:\s*)([\s\S]+?)(?=\n\n|$)/gi, "$1[REDACTED_SECRET_VALUE]")
    .replace(/\b\d{5,}:[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_TELEGRAM_TOKEN]")
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GITHUB_TOKEN]")
    .replace(/\bsk-or-v1-[A-Za-z0-9]{32,}\b/gi, "[REDACTED_OPENROUTER_KEY]")
    .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/gi, "[REDACTED_OPENAI_KEY]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/gi, "[REDACTED_GEMINI_KEY]")
    .replace(
      /\b([A-Za-z][A-Za-z0-9_ -]*(?:key|token|secret|password)[A-Za-z0-9_ -]*)\b\s*([=:])\s*([^\s,;'"`]+)/gi,
      "$1$2[REDACTED_SECRET_VALUE]"
    );
}

export function sanitizeJsonForDisplay(value: JsonValue | undefined): JsonValue | undefined {
  if (typeof value === "string") return sanitizeTextForDisplay(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeJsonForDisplay(item) ?? null);
  if (value && typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [key, item] of Object.entries(value)) {
      if (/key|token|secret|password|auth/i.test(key) && item) {
        out[key] = "[REDACTED_SECRET_VALUE]";
      } else {
        out[key] = sanitizeJsonForDisplay(item) ?? null;
      }
    }
    return out;
  }
  return value;
}

export function sanitizeJobForDisplay(job: JobRecord): JobRecord {
  return {
    ...job,
    message: sanitizeTextForDisplay(job.message),
    command: job.command ? sanitizeTextForDisplay(job.command) : job.command,
    recent_output: job.recent_output.map(sanitizeTextForDisplay),
    result: sanitizeJsonForDisplay(job.result)
  };
}
