export const UI_TOKEN_KEY = "armorer.uiToken";
export const UI_TOKEN_OVERRIDE_KEY = "armorer.uiToken.manualOverride";
export const UI_TOKEN_EVENT = "armorer:ui-token-change";

type PersistUiTokenOptions = {
  manual?: boolean;
};

type BootstrapPayload = {
  defaultUiToken?: string;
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
    const res = await fetch("/api/bootstrap", { cache: "no-store" });
    if (!res.ok) return "";
    const data = (await res.json()) as BootstrapPayload;
    return String(data?.defaultUiToken || "").trim();
  } catch {
    return "";
  }
}

export async function loadInitialUiToken(): Promise<string> {
  const stored = readStoredUiToken().trim();
  if (readManualOverrideFlag() && stored) {
    return stored;
  }

  const bootstrapped = await fetchBootstrapUiToken();
  if (bootstrapped) {
    persistUiToken(bootstrapped, { manual: false });
    return bootstrapped;
  }

  if (stored) return stored;
  return "";
}

export async function refreshUiTokenFromBootstrap(): Promise<string> {
  const token = await fetchBootstrapUiToken();
  if (token) {
    persistUiToken(token, { manual: false });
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
