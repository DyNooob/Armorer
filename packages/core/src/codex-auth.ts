import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const CODEX_AUTH_ENV_KEYS = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_ACCESS_TOKEN"] as const;
const EXPIRY_SKEW_SECONDS = 60;

export interface CodexAuthStatus {
  present: boolean;
  usable: boolean;
  source: string;
  source_path: string;
  token_kind: "access_token" | "api_key" | "";
  expires_at: string;
  reason: string;
}

export function codexAuthDir(): string {
  for (const dir of codexAuthDirCandidates()) {
    if (existsSync(join(dir, "auth.json"))) return dir;
  }
  return "";
}

export function codexAuthPresent(): boolean {
  return codexAuthStatus().present;
}

export function codexAuthUsable(): boolean {
  return codexAuthStatus().usable;
}

export function codexAuthStatus(now = Date.now()): CodexAuthStatus {
  const openaiKey = String(process.env.OPENAI_API_KEY || "").trim();
  if (openaiKey) {
    return {
      present: true,
      usable: true,
      source: "OPENAI_API_KEY",
      source_path: "",
      token_kind: "api_key",
      expires_at: "",
      reason: "OpenAI API key is available from the environment."
    };
  }

  let firstUnusable: CodexAuthStatus | null = null;
  const codexToken = String(process.env.CODEX_ACCESS_TOKEN || "").trim();
  if (codexToken) {
    const status = statusFromToken(codexToken, "CODEX_ACCESS_TOKEN", "", "access_token", now);
    if (status.usable) return status;
    firstUnusable ||= status;
  }

  for (const dir of codexAuthDirCandidates()) {
    const path = join(dir, "auth.json");
    if (!existsSync(path)) continue;
    try {
      const auth = JSON.parse(readFileSync(path, "utf8")) as {
        tokens?: { access_token?: unknown };
        OPENAI_API_KEY?: unknown;
      };
      const status = statusFromAuth(auth, authSourceLabel(dir), path, now);
      if (status.usable) return status;
      firstUnusable ||= status;
    } catch {
      firstUnusable ||= {
        present: true,
        usable: false,
        source: authSourceLabel(dir),
        source_path: path,
        token_kind: "",
        expires_at: "",
        reason: "Codex auth file could not be read. Run `codex login` to refresh local Codex auth."
      };
    }
  }

  if (firstUnusable) return firstUnusable;
  return {
    present: false,
    usable: false,
    source: "",
    source_path: "",
    token_kind: "",
    expires_at: "",
    reason: "Codex auth was not found. Run `codex login` so ~/.codex/auth.json is available."
  };
}

export function codexHostAuthEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  const dir = codexAuthDir();
  const hostDir = String(process.env.ARMORER_HOST_CODEX_DIR || "").trim();
  const hostLoginHome = String(process.env.ARMORER_HOST_CODEX_LOGIN_HOME || "").trim();
  if (hostDir) out.ARMORER_HOST_CODEX_DIR = hostDir;
  else if (dir) out.ARMORER_HOST_CODEX_DIR = dir;
  if (hostLoginHome) out.ARMORER_HOST_CODEX_LOGIN_HOME = hostLoginHome;
  if (dir) out.CODEX_HOME = dir;
  for (const key of CODEX_AUTH_ENV_KEYS) {
    const value = String(process.env[key] || "").trim();
    if (value) out[key] = value;
  }
  return out;
}

export async function readCodexAccessToken(): Promise<string> {
  const status = codexAuthStatus();
  if (!status.usable) return "";
  if (status.source_path) {
    try {
      const auth = JSON.parse(readFileSync(status.source_path, "utf8")) as {
        tokens?: { access_token?: unknown };
        OPENAI_API_KEY?: unknown;
      };
      return codexTokenFromAuth(auth);
    } catch {
      return "";
    }
  }
  if (status.source === "CODEX_ACCESS_TOKEN") return String(process.env.CODEX_ACCESS_TOKEN || "").trim();
  if (status.source === "OPENAI_API_KEY") return String(process.env.OPENAI_API_KEY || "").trim();
  return "";
}

function codexAuthDirCandidates(): string[] {
  const candidates = [
    process.env.ARMORER_CODEX_DIR,
    process.env.ARMORER_HOST_CODEX_DIR,
    process.env.CODEX_HOME,
    process.env.ARMORER_CODEX_LOGIN_HOME ? join(process.env.ARMORER_CODEX_LOGIN_HOME, ".codex") : "",
    process.env.ARMORER_HOST_CODEX_LOGIN_HOME ? join(process.env.ARMORER_HOST_CODEX_LOGIN_HOME, ".codex") : "",
    join(homedir(), ".codex")
  ].map((candidate) => String(candidate || "").trim()).filter(Boolean);
  return Array.from(new Set(candidates));
}

function codexTokenFromAuth(auth: { tokens?: { access_token?: unknown }; OPENAI_API_KEY?: unknown }): string {
  if (typeof auth.tokens?.access_token === "string") return auth.tokens.access_token.trim();
  if (typeof auth.OPENAI_API_KEY === "string") return auth.OPENAI_API_KEY.trim();
  return "";
}

function statusFromAuth(
  auth: { tokens?: { access_token?: unknown }; OPENAI_API_KEY?: unknown },
  source: string,
  sourcePath: string,
  now: number
): CodexAuthStatus {
  const apiKey = typeof auth.OPENAI_API_KEY === "string" ? auth.OPENAI_API_KEY.trim() : "";
  if (apiKey) {
    return {
      present: true,
      usable: true,
      source,
      source_path: sourcePath,
      token_kind: "api_key",
      expires_at: "",
      reason: "Codex auth contains an API key."
    };
  }
  const accessToken = typeof auth.tokens?.access_token === "string" ? auth.tokens.access_token.trim() : "";
  if (!accessToken) {
    return {
      present: true,
      usable: false,
      source,
      source_path: sourcePath,
      token_kind: "",
      expires_at: "",
      reason: "Codex auth file does not contain a usable access token. Run `codex login` to refresh local Codex auth."
    };
  }
  return statusFromToken(accessToken, source, sourcePath, "access_token", now);
}

function statusFromToken(
  token: string,
  source: string,
  sourcePath: string,
  tokenKind: "access_token" | "api_key",
  now: number
): CodexAuthStatus {
  const exp = jwtExpirySeconds(token);
  const expiresAt = exp ? new Date(exp * 1000).toISOString() : "";
  if (exp && exp <= Math.floor(now / 1000) + EXPIRY_SKEW_SECONDS) {
    return {
      present: true,
      usable: false,
      source,
      source_path: sourcePath,
      token_kind: tokenKind,
      expires_at: expiresAt,
      reason: "Codex auth token is expired. Run `codex login` on this machine, then restart Armorer."
    };
  }
  return {
    present: true,
    usable: true,
    source,
    source_path: sourcePath,
    token_kind: tokenKind,
    expires_at: expiresAt,
    reason: exp ? "Codex auth token is usable." : "Codex auth token is present; no expiry metadata was available."
  };
}

function jwtExpirySeconds(token: string): number {
  const parts = token.split(".");
  if (parts.length < 2) return 0;
  try {
    const payload = JSON.parse(Buffer.from(base64UrlToBase64(parts[1]), "base64").toString("utf8")) as { exp?: unknown };
    return typeof payload.exp === "number" && Number.isFinite(payload.exp) ? payload.exp : 0;
  } catch {
    return 0;
  }
}

function base64UrlToBase64(value: string): string {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  return normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), "=");
}

function authSourceLabel(dir: string): string {
  const normalized = String(dir || "").trim();
  if (normalized === join(homedir(), ".codex")) return "auth_file";
  if (normalized === String(process.env.ARMORER_CODEX_DIR || "").trim()) return "ARMORER_CODEX_DIR";
  if (normalized === String(process.env.ARMORER_HOST_CODEX_DIR || "").trim()) return "ARMORER_HOST_CODEX_DIR";
  if (normalized === String(process.env.CODEX_HOME || "").trim()) return "CODEX_HOME";
  const containerLoginHome = String(process.env.ARMORER_CODEX_LOGIN_HOME || "").trim();
  if (containerLoginHome && normalized === join(containerLoginHome, ".codex")) return "ARMORER_CODEX_LOGIN_HOME";
  const loginHome = String(process.env.ARMORER_HOST_CODEX_LOGIN_HOME || "").trim();
  if (loginHome && normalized === join(loginHome, ".codex")) return "ARMORER_HOST_CODEX_LOGIN_HOME";
  return normalized || "auth_file";
}
