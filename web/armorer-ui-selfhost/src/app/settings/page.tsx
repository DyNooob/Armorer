"use client";

import { useEffect, useState } from "react";
import { loadInitialUiToken, persistUiToken } from "@/lib/ui-token";

const POLL_MS_KEY = "armorer.pollMs";

export default function SettingsPage() {
  const [bind, setBind] = useState("127.0.0.1");
  const [pollMs, setPollMs] = useState("1500");
  const [token, setToken] = useState("");

  useEffect(() => {
    void loadInitialUiToken().then((value) => setToken(value));
    try {
      setPollMs(localStorage.getItem(POLL_MS_KEY) || "1500");
    } catch {
      // Ignore storage errors and keep defaults.
    }
  }, []);

  useEffect(() => {
    persistUiToken(token);
    try {
      localStorage.setItem(POLL_MS_KEY, pollMs);
    } catch {
      // Ignore storage errors and keep in-memory values.
    }
  }, [pollMs, token]);

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">Settings</h1>
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
        <p className="text-sm text-zinc-300">Actions require <code className="text-zinc-100">X-ARMORER-UI-TOKEN</code>.</p>
        <label className="block text-sm text-zinc-300">
          Saved UI token
          <input
            className="mt-1 w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm"
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
        </label>
        <label className="block text-sm text-zinc-300">
          Preferred bind host (docs)
          <input
            className="mt-1 w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm"
            value={bind}
            onChange={(e) => setBind(e.target.value)}
          />
        </label>
        <label className="block text-sm text-zinc-300">
          Polling interval (ms)
          <input
            className="mt-1 w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm"
            value={pollMs}
            onChange={(e) => setPollMs(e.target.value)}
          />
        </label>
        <p className="text-xs text-zinc-500">
          The token and polling interval are stored in this browser and reused by install, run, and uninstall actions.
        </p>
      </div>
    </div>
  );
}
