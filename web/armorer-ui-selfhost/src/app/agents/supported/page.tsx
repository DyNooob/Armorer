"use client";

import { useEffect, useMemo, useState } from "react";
import { authorizedFetch } from "@/lib/authed-fetch";
import { loadInitialUiToken, persistUiToken } from "@/lib/ui-token";

type SupportedAgent = {
  id: string;
  aliases: string[];
  repo_url: string;
};

export default function SupportedAgentsPage() {
  const [agents, setAgents] = useState<SupportedAgent[]>([]);
  const [query, setQuery] = useState("");
  const [token, setToken] = useState("");
  const [aliasMap, setAliasMap] = useState<Record<string, string>>({});
  const [message, setMessage] = useState("");

  useEffect(() => {
    void loadInitialUiToken().then((value) => setToken(value));
    fetch("/api/agents/supported")
      .then((r) => r.json())
      .then((d) => setAgents(d.agents || []))
      .catch(() => setAgents([]));
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return agents;
    return agents.filter((a) => a.id.toLowerCase().includes(q) || (a.aliases || []).some((x) => x.toLowerCase().includes(q)));
  }, [agents, query]);

  const install = async (id: string) => {
    const res = await authorizedFetch("/api/actions/install", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ agent: id, alias: aliasMap[id] || undefined, skipScan: true }),
    }, {
      token,
      onTokenChange: setToken,
    });
    const data = await res.json();
    if (data?.job_id) {
      localStorage.setItem("armorer.activeJobId", data.job_id);
    }
    setMessage(data?.detail || data?.message || (data?.job_id ? `Started job ${data.job_id}` : "Failed to start install"));
  };

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">Supported Agents</h1>
      <div className="flex flex-wrap gap-3">
        <input
          className="w-72 rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm"
          placeholder="Filter agents..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <input
          className="w-80 rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm"
          placeholder="X-ARMORER-UI-TOKEN"
          value={token}
          onChange={(e) => {
            const next = e.target.value;
            setToken(next);
            persistUiToken(next, { manual: true });
          }}
        />
      </div>
      {message ? <p className="text-sm text-emerald-300">{message}</p> : null}

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {filtered.map((a) => (
          <div key={a.id} className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
            <p className="text-lg font-semibold">{a.id}</p>
            <p className="mt-1 break-all text-xs text-zinc-400">{a.repo_url || "catalog entry"}</p>
            <input
              className="mt-3 w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm"
              placeholder="Optional alias"
              value={aliasMap[a.id] || ""}
              onChange={(e) => setAliasMap((prev) => ({ ...prev, [a.id]: e.target.value }))}
            />
            <button
              onClick={() => install(a.id)}
              className="mt-3 w-full rounded-md bg-emerald-600 px-3 py-2 text-sm font-medium hover:bg-emerald-500"
            >
              Install
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
