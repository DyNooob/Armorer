"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { ArrowRight, Bot, Lock, Search, ShieldCheck, Sparkles } from "lucide-react";
import { authorizedFetch } from "@/lib/authed-fetch";
import { loadInitialUiToken } from "@/lib/ui-token";

type SupportedAgent = {
  id: string;
  aliases: string[];
  repo_url: string;
};

const INSTALLABLE_AGENT_IDS = new Set(["openclaw", "influencerpy"]);

function panelClass() {
  return "rounded-[28px] border border-zinc-800/70 bg-[linear-gradient(180deg,rgba(24,24,27,0.82),rgba(9,9,11,0.9))] shadow-[0_18px_50px_rgba(0,0,0,0.22)]";
}

function pillClass(active = false) {
  return active
    ? "rounded-full bg-zinc-100 px-3 py-1.5 text-xs font-medium text-zinc-950"
    : "rounded-full border border-zinc-800/80 bg-zinc-950/55 px-3 py-1.5 text-xs font-medium text-zinc-300";
}

export default function SupportedAgentsPage() {
  const router = useRouter();
  const [agents, setAgents] = useState<SupportedAgent[]>([]);
  const [query, setQuery] = useState("");
  const [token, setToken] = useState("");
  const [aliasMap, setAliasMap] = useState<Record<string, string>>({});
  const [message, setMessage] = useState("");
  const [installing, setInstalling] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    void loadInitialUiToken().then((value) => setToken(value));
    fetch("/api/agents/supported", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => setAgents(d.agents || []))
      .catch(() => {
        setAgents([]);
        setError("Armorer could not load the supported agent catalog.");
      });
  }, []);

  const availableCount = useMemo(() => agents.filter((agent) => INSTALLABLE_AGENT_IDS.has(agent.id)).length, [agents]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const catalog = [...agents].sort((left, right) => {
      const leftAvailable = INSTALLABLE_AGENT_IDS.has(left.id) ? 0 : 1;
      const rightAvailable = INSTALLABLE_AGENT_IDS.has(right.id) ? 0 : 1;
      if (leftAvailable !== rightAvailable) return leftAvailable - rightAvailable;
      return left.id.localeCompare(right.id);
    });
    if (!q) return catalog;
    return catalog.filter((a) => a.id.toLowerCase().includes(q) || (a.aliases || []).some((x) => x.toLowerCase().includes(q)));
  }, [agents, query]);

  const featuredAgents = filtered.slice(0, 5);

  const install = async (id: string) => {
    setInstalling(id);
    setMessage("");
    try {
      const res = await authorizedFetch(
        "/api/actions/install",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ agent: id, alias: aliasMap[id] || undefined, skipScan: true }),
        },
        {
          token,
          onTokenChange: setToken,
        },
      );
      const data = await res.json();
      if (!res.ok) {
        setMessage(data?.detail || data?.message || "Failed to start install.");
        return;
      }
      if (data?.job_id) {
        localStorage.setItem("armorer.activeJobId", data.job_id);
        localStorage.setItem(
          "armorer.pendingInstall",
          JSON.stringify({
            jobId: data.job_id,
            agentId: id,
            alias: (aliasMap[id] || id).trim() || id,
          }),
        );
        router.push(`/agents/installed/${encodeURIComponent((aliasMap[id] || id).trim() || id)}?job=${encodeURIComponent(data.job_id)}&flow=install`);
        return;
      }
      setMessage(data?.detail || data?.message || (data?.job_id ? `Install started. Tracking job ${String(data.job_id).slice(0, 8)}.` : "Install requested."));
    } catch (installError) {
      setMessage(installError instanceof Error ? installError.message : "Failed to start install.");
    } finally {
      setInstalling("");
    }
  };

  return (
    <div className="space-y-6">
      <section className="relative overflow-hidden rounded-[32px] border border-zinc-800 bg-[radial-gradient(circle_at_top_left,_rgba(16,185,129,0.2),_transparent_28%),linear-gradient(180deg,rgba(24,24,27,0.92),rgba(9,9,11,0.96))] p-8 shadow-[0_20px_80px_rgba(0,0,0,0.35)]">
        <div className="absolute right-0 top-0 h-44 w-44 rounded-full bg-emerald-500/10 blur-3xl" />
        <div className="relative flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
          <div className="max-w-2xl">
            <div className="inline-flex items-center gap-2 rounded-full border border-emerald-500/20 bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-200">
              <Sparkles className="h-3.5 w-3.5" />
              Agent discovery
            </div>
            <h1 className="mt-4 text-3xl font-semibold tracking-tight text-zinc-50 sm:text-4xl">Discover agents you can install in one step.</h1>
            <p className="mt-3 max-w-2xl text-[15px] leading-8 text-zinc-300">
              Browse the catalog, set an optional alias, and start a managed install. UI credentials stay handled in the background unless you explicitly override them in Advanced settings.
            </p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 lg:min-w-[360px]">
            <div className="rounded-[24px] border border-white/10 bg-white/5 p-4 backdrop-blur">
              <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Discovery pool</div>
              <div className="mt-3 text-lg font-semibold text-zinc-50">{availableCount}</div>
              <div className="mt-1 text-sm text-zinc-400">Agents available to install now</div>
            </div>
            <div className="rounded-[24px] border border-white/10 bg-white/5 p-4 backdrop-blur">
              <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Current view</div>
              <div className="mt-3 text-lg font-semibold text-zinc-50">{filtered.length}</div>
              <div className="mt-1 text-sm text-zinc-400">Matches for your current search</div>
            </div>
          </div>
        </div>
      </section>

      <section className={`${panelClass()} p-6`}>
        <div className="flex flex-col gap-5 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Catalog filter</div>
              <h2 className="mt-2 text-[1.35rem] font-semibold tracking-tight text-zinc-50">Find the right agent</h2>
            <p className="mt-2 text-sm leading-7 text-zinc-400">Search by agent name or alias. The install flow will keep tracking the background job for you.</p>
          </div>
          <div className="relative w-full max-w-xl">
            <Search className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
            <input
              className="w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 py-3 pl-11 pr-4 text-sm text-zinc-100 outline-none transition placeholder:text-zinc-500 focus:border-emerald-500/50 focus:ring-2 focus:ring-emerald-500/20"
              placeholder="Search supported agents..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        </div>

        {featuredAgents.length ? (
          <div className="mt-6 flex flex-wrap gap-2">
            {featuredAgents.map((agent) => (
              <button
                key={agent.id}
                type="button"
                className={pillClass(query.trim().toLowerCase() === agent.id.toLowerCase())}
                onClick={() => setQuery(agent.id)}
              >
                {agent.id}
              </button>
            ))}
          </div>
        ) : null}

        {message ? <div className="mt-5 rounded-2xl border border-emerald-500/20 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200">{message}</div> : null}
        {error ? <div className="mt-5 rounded-2xl border border-rose-500/20 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">{error}</div> : null}
      </section>

      <section className="grid gap-5 xl:grid-cols-2">
        {filtered.map((agent) => {
          const alias = aliasMap[agent.id] || "";
          const busy = installing === agent.id;
          const installable = INSTALLABLE_AGENT_IDS.has(agent.id);
          return (
            <article key={agent.id} className={`${panelClass()} p-6`}>
              <div className="flex items-start justify-between gap-4">
                <div>
                  <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Supported agent</div>
                  <h2 className="mt-2 text-[1.4rem] font-semibold tracking-tight text-zinc-50">{agent.id}</h2>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {installable ? (
                      <span className="inline-flex items-center gap-2 rounded-full bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-200">
                        <ShieldCheck className="h-3.5 w-3.5" />
                        Available now
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-2 rounded-full bg-amber-500/10 px-3 py-1 text-xs font-medium text-amber-200">
                        <Lock className="h-3.5 w-3.5" />
                        Coming soon
                      </span>
                    )}
                    {(agent.aliases || []).slice(0, 3).map((entry) => (
                      <span key={entry} className="rounded-full border border-zinc-800/80 bg-zinc-950/55 px-3 py-1 text-xs text-zinc-300">
                        {entry}
                      </span>
                    ))}
                  </div>
                </div>
                <div className="rounded-2xl border border-white/10 bg-white/5 p-3">
                  <Bot className="h-5 w-5 text-zinc-100" />
                </div>
              </div>

              <div className="mt-5 rounded-[24px] border border-zinc-800/80 bg-zinc-950/55 p-5">
                <div className="text-[15px] font-medium text-zinc-100">Repository</div>
                <div className="mt-2 break-all text-sm leading-7 text-zinc-400">{agent.repo_url || "This catalog entry is managed through Armorer playbooks."}</div>
              </div>

              {installable ? (
                <div className="mt-5 grid gap-4 lg:grid-cols-[1fr_auto] lg:items-end">
                  <label className="block space-y-2">
                    <span className="text-sm font-medium text-zinc-100">Install alias</span>
                    <input
                      className="w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100 outline-none transition placeholder:text-zinc-500 focus:border-emerald-500/50 focus:ring-2 focus:ring-emerald-500/20"
                      placeholder="Optional friendly name"
                      value={alias}
                      onChange={(e) => setAliasMap((prev) => ({ ...prev, [agent.id]: e.target.value }))}
                    />
                  </label>
                  <button
                    onClick={() => install(agent.id)}
                    disabled={busy}
                    className="inline-flex items-center justify-center gap-2 rounded-2xl bg-emerald-400 px-5 py-3 text-sm font-semibold text-zinc-950 shadow-[0_10px_24px_rgba(16,185,129,0.25)] transition hover:bg-emerald-300 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {busy ? "Starting..." : "Install"}
                    {!busy ? <ArrowRight className="h-4 w-4" /> : null}
                  </button>
                </div>
              ) : (
                <div className="mt-5 rounded-[24px] border border-zinc-800/80 bg-zinc-950/55 p-5">
                  <div className="flex items-start gap-3">
                    <div className="rounded-2xl border border-amber-500/20 bg-amber-500/10 p-2.5">
                      <Lock className="h-4 w-4 text-amber-200" />
                    </div>
                    <div>
                      <div className="text-[15px] font-medium text-zinc-100">Coming soon</div>
                      <div className="mt-2 text-sm leading-7 text-zinc-400">
                        This integration is visible in the catalog, but installs are not open yet. OpenClaw and InfluencerPy are the two launch-ready agents today.
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </article>
          );
        })}
      </section>

      {!filtered.length ? (
        <section className="rounded-[28px] border border-dashed border-zinc-800/80 bg-zinc-900/30 p-8 text-center">
          <div className="text-lg font-semibold text-zinc-100">No agents match that search.</div>
          <div className="mt-2 text-sm leading-7 text-zinc-400">Try a broader term or clear the filter to see the full supported catalog.</div>
        </section>
      ) : null}
    </div>
  );
}
