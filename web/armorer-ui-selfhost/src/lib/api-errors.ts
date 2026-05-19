export type ApiErrorPayload = {
  ok: false;
  message: string;
  code: string;
  runtime?: {
    node: string;
    exec_path: string;
    managed_node: string;
    repair: string;
  };
};

export function apiErrorPayload(error: unknown, fallback = "Request failed."): ApiErrorPayload {
  const rawMessage = error instanceof Error ? error.message : String(error || "");
  if (isSqliteNativeBindingError(rawMessage)) {
    return {
      ok: false,
      code: "sqlite_native_binding_unavailable",
      message: "Armorer could not load its local SQLite runtime. Run pnpm install or pnpm rebuild better-sqlite3 with the same Node.js version used to run Armorer, then restart Armorer.",
      runtime: {
        node: process.version,
        exec_path: sanitizeErrorMessage(process.execPath),
        managed_node: sanitizeErrorMessage(process.env.ARMORER_MANAGED_NODE_RESOLVED || ""),
        repair: "Restart Armorer through pnpm dev or pnpm armorer so the managed Node preflight can rebuild better-sqlite3."
      }
    };
  }
  return {
    ok: false,
    code: "internal_error",
    message: sanitizeErrorMessage(rawMessage) || fallback,
  };
}

function isSqliteNativeBindingError(message: string): boolean {
  const mentionsSqlite = /better[-_]sqlite3|better_sqlite3/i.test(message);
  const missingBinding = /bindings file|Cannot find module|module not found|Could not locate/i.test(message);
  const wrongNodeAbi = /NODE_MODULE_VERSION|ERR_DLOPEN_FAILED|different Node\.js version/i.test(message);
  return mentionsSqlite && (missingBinding || wrongNodeAbi);
}

function sanitizeErrorMessage(message: string): string {
  return message
    .replace(/\/Users\/[^/\s]+\/[^\s'")]+/g, "[local path]")
    .replace(/[A-Z]:\\[^\s'")]+/g, "[local path]")
    .replace(/(api[_-]?key|token|secret|password)\s*[:=]\s*([^\s,;]+)/gi, "$1=[secret redacted]")
    .replace(/\b(sk-[a-zA-Z0-9_-]{12,}|xox[baprs]-[a-zA-Z0-9-]{12,}|[0-9]{8,10}:[A-Za-z0-9_-]{20,})\b/g, "[secret redacted]")
    .trim();
}
