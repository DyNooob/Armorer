export const UI_TOKEN_KEY = "armorer.uiToken";
export const UI_TOKEN_OVERRIDE_KEY = "armorer.uiToken.manualOverride";
export const UI_TOKEN_EVENT = "armorer:ui-token-change";
export const SERVER_SESSION_TOKEN = "__armorer_server_session__";
export const ACCESS_NOT_REQUIRED_TOKEN = "__armorer_access_not_required__";

type PersistUiTokenOptions = {
  manual?: boolean;
};

type BootstrapPayload = {
  configured?: boolean;
  session?: boolean;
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
  try {
    return localStorage.getItem(UI_TOKEN_KEY) || "";
  } catch {
    return "";
  }
}

function readManualOverrideFlag(): boolean {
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
    if (data?.session) return SERVER_SESSION_TOKEN;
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
  emitUiTokenChange(normalized);
}

export function clearPersistedUiToken(): void {
  try {
    localStorage.removeItem(UI_TOKEN_KEY);
    localStorage.removeItem(UI_TOKEN_OVERRIDE_KEY);
  } catch {
    // Ignore storage errors and keep the in-memory value.
  }
  emitUiTokenChange("");
}

export function isSyntheticUiToken(token: string): boolean {
  return token === SERVER_SESSION_TOKEN || token === ACCESS_NOT_REQUIRED_TOKEN;
}
