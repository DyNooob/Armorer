"use client";

export const ALERTS_SEEN_TS_KEY = "armorer.alertsLastSeenAt";

export function normalizeAlertTimestamp(value: unknown): number {
  return Number(value || 0) || 0;
}

export function readSeenAlertsTimestamp(): number {
  try {
    return normalizeAlertTimestamp(localStorage.getItem(ALERTS_SEEN_TS_KEY));
  } catch {
    return 0;
  }
}

export function writeSeenAlertsTimestamp(value: unknown): void {
  const ts = normalizeAlertTimestamp(value);
  if (ts <= 0) return;
  try {
    localStorage.setItem(ALERTS_SEEN_TS_KEY, String(ts));
  } catch {
    // Ignore storage errors.
  }
}
