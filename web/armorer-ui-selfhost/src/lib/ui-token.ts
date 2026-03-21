export const UI_TOKEN_KEY = "armorer.uiToken";

export async function loadInitialUiToken(): Promise<string> {
  try {
    const stored = localStorage.getItem(UI_TOKEN_KEY) || "";
    if (stored) return stored;
  } catch {
    // Ignore storage errors and fall back to bootstrap.
  }

  try {
    const res = await fetch("/api/bootstrap", { cache: "no-store" });
    if (!res.ok) return "";
    const data = await res.json();
    const token = String(data?.defaultUiToken || "").trim();
    if (!token) return "";
    persistUiToken(token);
    return token;
  } catch {
    return "";
  }
}

export function persistUiToken(token: string): void {
  try {
    localStorage.setItem(UI_TOKEN_KEY, token);
  } catch {
    // Ignore storage errors and keep the in-memory value.
  }
}
