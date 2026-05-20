export const UI_TOKEN_KEY = "armorer.uiToken";
export const UI_TOKEN_OVERRIDE_KEY = "armorer.uiToken.manualOverride";
export const UI_TOKEN_EVENT = "armorer:ui-token-change";
export const ACCESS_NOT_REQUIRED_TOKEN = "__armorer_access_not_required__";

const UI_TOKEN_COOKIE = "armorer_ui_token";
const UI_TOKEN_OVERRIDE_COOKIE = "armorer_ui_token_manual";
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;

type PersistUiTokenOptions = {
  manual?: boolean;
};

type BootstrapPayload = {
  configured?: boolean;
};

function emitUiTokenChange(token: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(UI_TOKEN_EVENT, {
      detail: { token: String(token || "").trim() },
    }),
  );
}

function readStoredUiToken(): string {
  const cookieToken = readCookie(UI_TOKEN_COOKIE);
  if (cookieToken) return cookieToken;
  try {
    return localStorage.getItem(UI_TOKEN_KEY) || "";
  } catch {
    return "";
  }
}

function readManualOverrideFlag(): boolean {
  if (readCookie(UI_TOKEN_OVERRIDE_COOKIE) === "1") return true;
  try {
    return localStorage.getItem(UI_TOKEN_OVERRIDE_KEY) === "1";
  } catch {
    return false;
  }
}

async function fetchBootstrapUiToken(): Promise<string> {
  try {
    const res = await fetch("/api/bootstrap", {
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return "";
    const data = (await res.json()) as BootstrapPayload;
    return data?.configured ? "" : ACCESS_NOT_REQUIRED_TOKEN;
  } catch {
    return "";
  }
}

export async function loadInitialUiToken(): Promise<string> {
  const stored = readStoredUiToken().trim();
  const bootstrapped = await fetchBootstrapUiToken();
  if (readManualOverrideFlag() && stored) {
    return stored;
  }
  if (bootstrapped) {
    return bootstrapped;
  }

  if (stored) return stored;
  return "";
}

export async function refreshUiTokenFromBootstrap(): Promise<string> {
  const token = await fetchBootstrapUiToken();
  if (token) {
    return token;
  }
  clearPersistedUiToken();
  return "";
}

export function persistUiToken(token: string, options?: PersistUiTokenOptions): void {
  const normalized = String(token || "").trim();
  writeCookie(UI_TOKEN_COOKIE, normalized);
  try {
    if (normalized) {
      localStorage.setItem(UI_TOKEN_KEY, normalized);
    } else {
      localStorage.removeItem(UI_TOKEN_KEY);
    }
    if (options?.manual) {
      localStorage.setItem(UI_TOKEN_OVERRIDE_KEY, "1");
    } else {
      localStorage.removeItem(UI_TOKEN_OVERRIDE_KEY);
    }
  } catch {
    // Ignore storage errors and keep the in-memory value.
  }
  if (options?.manual) {
    writeCookie(UI_TOKEN_OVERRIDE_COOKIE, "1");
  } else {
    clearCookie(UI_TOKEN_OVERRIDE_COOKIE);
  }
  emitUiTokenChange(normalized);
}

export function clearPersistedUiToken(): void {
  clearCookie(UI_TOKEN_COOKIE);
  clearCookie(UI_TOKEN_OVERRIDE_COOKIE);
  try {
    localStorage.removeItem(UI_TOKEN_KEY);
    localStorage.removeItem(UI_TOKEN_OVERRIDE_KEY);
  } catch {
    // Ignore storage errors and keep the in-memory value.
  }
  emitUiTokenChange("");
}

export function isSyntheticUiToken(token: string): boolean {
  return token === ACCESS_NOT_REQUIRED_TOKEN;
}

function readCookie(name: string): string {
  if (typeof document === "undefined") return "";
  try {
    const prefix = `${encodeURIComponent(name)}=`;
    const match = document.cookie
      .split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(prefix));
    if (!match) return "";
    return decodeURIComponent(match.slice(prefix.length));
  } catch {
    return "";
  }
}

function writeCookie(name: string, value: string): void {
  if (typeof document === "undefined") return;
  if (!value) {
    clearCookie(name);
    return;
  }
  try {
    document.cookie = `${encodeURIComponent(name)}=${encodeURIComponent(value)}; Path=/; Max-Age=${COOKIE_MAX_AGE_SECONDS}; SameSite=Lax`;
  } catch {
    // Some embedded browsers expose cookies as read-only. Local storage remains the primary path.
  }
}

function clearCookie(name: string): void {
  if (typeof document === "undefined") return;
  try {
    document.cookie = `${encodeURIComponent(name)}=; Path=/; Max-Age=0; SameSite=Lax`;
  } catch {
    // Ignore cookie cleanup failures; local storage cleanup still happens.
  }
}
