"use client";

import { useEffect, useState } from "react";
import { loadInitialUiToken, persistUiToken } from "@/lib/ui-token";

const POLL_MS_KEY = "armorer.pollMs";

type NonSecretSetting = {
  key: string;
  value: unknown;
  source: string;
};

type SecretSetting = {
  key: string;
  configured: boolean;
  source: string;
  description: string;
  aliases: string[];
};

type SettingsPayload = {
  ok: boolean;
  config_dir: string;
  env_path: string;
  vault_path: string;
  non_secret_settings: NonSecretSetting[];
  secret_settings: SecretSetting[];
  guard_settings: Record<string, unknown>;
  message?: string;
};

function formatValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "(empty)";
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}

export default function SettingsPage() {
  const [bind, setBind] = useState("127.0.0.1");
  const [pollMs, setPollMs] = useState("1500");
  const [token, setToken] = useState("");
  const [settings, setSettings] = useState<SettingsPayload | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    void loadInitialUiToken().then((value) => setToken(value));
    void fetch("/api/settings", { cache: "no-store" })
      .then(async (res) => {
        const payload = (await res.json()) as SettingsPayload;
        if (!res.ok || payload.ok === false) {
          throw new Error(payload.message || "Failed to load Armorer settings.");
        }
        setSettings(payload);
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : "Failed to load Armorer settings.");
      });
    try {
      setPollMs(localStorage.getItem(POLL_MS_KEY) || "1500");
    } catch {
      // Ignore storage errors and keep defaults.
    }
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(POLL_MS_KEY, pollMs);
    } catch {
      // Ignore storage errors and keep in-memory values.
    }
  }, [pollMs]);

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">Settings</h1>

      <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
        <h2 className="text-lg font-semibold">Browser Overrides</h2>
        <p className="text-sm text-zinc-300">
          Actions require <code className="text-zinc-100">X-ARMORER-UI-TOKEN</code>. By default the UI syncs this from the server and only uses a saved browser value as a manual override.
        </p>
        <label className="block text-sm text-zinc-300">
          Saved UI token
          <input
            className="mt-1 w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm"
            value={token}
            onChange={(e) => {
              const next = e.target.value;
              setToken(next);
              persistUiToken(next, { manual: true });
            }}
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
          The polling interval is stored in this browser. The token is refreshed from the server when possible and only stays pinned locally when you enter a manual override.
        </p>
      </div>

      <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-2">
        <h2 className="text-lg font-semibold">Armorer Paths</h2>
        {settings ? (
          <div className="space-y-1 text-sm text-zinc-300">
            <p><span className="text-zinc-500">Config dir:</span> <code>{settings.config_dir}</code></p>
            <p><span className="text-zinc-500">Env file:</span> <code>{settings.env_path}</code></p>
            <p><span className="text-zinc-500">Vault file:</span> <code>{settings.vault_path}</code></p>
          </div>
        ) : (
          <p className="text-sm text-zinc-400">{error || "Loading Armorer settings..."}</p>
        )}
      </div>

      <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
        <h2 className="text-lg font-semibold">Non-Secret Settings</h2>
        {settings ? (
          settings.non_secret_settings.length ? (
            <div className="space-y-3">
              {settings.non_secret_settings.map((item) => (
                <div key={item.key} className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <code className="text-zinc-100">{item.key}</code>
                    <span className="rounded-full border border-zinc-700 px-2 py-0.5 text-xs text-zinc-400">{item.source}</span>
                  </div>
                  <pre className="mt-2 whitespace-pre-wrap break-words text-xs text-zinc-300">{formatValue(item.value)}</pre>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-sm text-zinc-400">No non-secret Armorer settings were found.</p>
          )
        ) : (
          <p className="text-sm text-zinc-400">{error || "Loading Armorer settings..."}</p>
        )}
      </div>

      <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
        <h2 className="text-lg font-semibold">Secret Settings</h2>
        {settings ? (
          settings.secret_settings.length ? (
            <div className="space-y-3">
              {settings.secret_settings.map((item) => (
                <div key={item.key} className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <code className="text-zinc-100">{item.key}</code>
                    <span className={`rounded-full border px-2 py-0.5 text-xs ${item.configured ? "border-emerald-700 text-emerald-300" : "border-zinc-700 text-zinc-400"}`}>
                      {item.configured ? "configured" : "missing"}
                    </span>
                    <span className="rounded-full border border-zinc-700 px-2 py-0.5 text-xs text-zinc-400">{item.source}</span>
                  </div>
                  {item.description ? <p className="text-sm text-zinc-300">{item.description}</p> : null}
                  {item.aliases.length ? (
                    <p className="text-xs text-zinc-500">Aliases: {item.aliases.join(", ")}</p>
                  ) : null}
                </div>
              ))}
            </div>
          ) : (
            <p className="text-sm text-zinc-400">No secret keys are stored in Armorer yet.</p>
          )
        ) : (
          <p className="text-sm text-zinc-400">{error || "Loading Armorer settings..."}</p>
        )}
      </div>

      <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
        <h2 className="text-lg font-semibold">Guard Settings</h2>
        {settings ? (
          <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-xs text-zinc-300">
            {formatValue(settings.guard_settings)}
          </pre>
        ) : (
          <p className="text-sm text-zinc-400">{error || "Loading Armorer settings..."}</p>
        )}
      </div>
    </div>
  );
}
