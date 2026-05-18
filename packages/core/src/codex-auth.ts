import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const CODEX_AUTH_ENV_KEYS = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_ACCESS_TOKEN"] as const;

export function codexAuthDir(): string {
  for (const dir of codexAuthDirCandidates()) {
    if (existsSync(join(dir, "auth.json"))) return dir;
  }
  return "";
}

export function codexAuthPresent(): boolean {
  return Boolean(codexAuthDir());
}

export function codexHostAuthEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  const dir = codexAuthDir();
  if (dir) {
    out.ARMORER_HOST_CODEX_DIR = dir;
    out.CODEX_HOME = dir;
  }
  for (const key of CODEX_AUTH_ENV_KEYS) {
    const value = String(process.env[key] || "").trim();
    if (value) out[key] = value;
  }
  return out;
}

export async function readCodexAccessToken(): Promise<string> {
  for (const dir of codexAuthDirCandidates()) {
    try {
      const auth = JSON.parse(await readFile(join(dir, "auth.json"), "utf8")) as {
        tokens?: { access_token?: unknown };
        OPENAI_API_KEY?: unknown;
      };
      const token = codexTokenFromAuth(auth);
      if (token) return token;
    } catch {
      // Local Codex auth can legitimately be absent; keep looking.
    }
  }
  return String(process.env.CODEX_ACCESS_TOKEN || process.env.OPENAI_API_KEY || "").trim();
}

function codexAuthDirCandidates(): string[] {
  return [
    process.env.ARMORER_HOST_CODEX_DIR,
    process.env.CODEX_HOME,
    process.env.ARMORER_HOST_CODEX_LOGIN_HOME ? join(process.env.ARMORER_HOST_CODEX_LOGIN_HOME, ".codex") : "",
    join(homedir(), ".codex")
  ].map((candidate) => String(candidate || "").trim()).filter(Boolean);
}

function codexTokenFromAuth(auth: { tokens?: { access_token?: unknown }; OPENAI_API_KEY?: unknown }): string {
  if (typeof auth.tokens?.access_token === "string") return auth.tokens.access_token.trim();
  if (typeof auth.OPENAI_API_KEY === "string") return auth.OPENAI_API_KEY.trim();
  return "";
}
