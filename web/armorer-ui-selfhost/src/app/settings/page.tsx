"use client";

import { useState } from "react";

export default function SettingsPage() {
  const [bind, setBind] = useState("127.0.0.1");
  const [pollMs, setPollMs] = useState("1500");

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">Settings</h1>
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
        <p className="text-sm text-zinc-300">Actions require <code className="text-zinc-100">X-ARMORER-UI-TOKEN</code>.</p>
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
      </div>
    </div>
  );
}

