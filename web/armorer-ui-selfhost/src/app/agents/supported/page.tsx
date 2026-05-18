"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { Bot, Box, Lock, MessageSquareShare, Search, Settings2, ShieldCheck, Sparkles } from "lucide-react";
import { authorizedFetch } from "@/lib/authed-fetch";
import { loadInitialUiToken } from "@/lib/ui-token";

type SupportedAgent = {
  id: string;
  aliases: string[];
  repo_url: string;
  availability?: "available" | "coming_soon";
};

const INSTALLABLE_AGENT_IDS = new Set(["nanoclaw"]);

function panelClass() {
  return "rounded-xl border border-zinc-800/80 bg-zinc-950/45 shadow-[0_12px_36px_rgba(0,0,0,0.18)]";
}

function pillClass(active = false) {
  return active
    ? "rounded-lg bg-zinc-100 px-3 py-1.5 text-xs font-medium text-zinc-950"
    : "rounded-lg border border-zinc-800/80 bg-zinc-950/55 px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-zinc-700 hover:text-zinc-100";
}

function repoLabel(url: string) {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}${parsed.pathname}`.replace(/\.git$/, "");
  } catch {
    return url || "Armorer playbook";
  }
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
    void loadInitialUiToken().then(async (value) => {
      setToken(value);
      try {
        const res = await authorizedFetch("/api/agents/supported", { cache: "no-store" }, { token: value, onTokenChange: setToken });
        const data = await res.json();
        setAgents(data.agents || []);
      } catch {
        setAgents([]);
        setError("Armorer could not load the supported agent catalog.");
      }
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
  const readyAgents = filtered.filter((agent) => INSTALLABLE_AGENT_IDS.has(agent.id));
  const lockedAgents = filtered.filter((agent) => !INSTALLABLE_AGENT_IDS.has(agent.id));

  const resolvedAlias = (id: string) => (aliasMap[id] || id).trim() || id;

  const manualInstall = async (id: string) => {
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
            alias: resolvedAlias(id),
            autoSetup: true,
            stage: "install",
          }),
        );
        router.push(`/agents/installed/${encodeURIComponent(resolvedAlias(id))}?job=${encodeURIComponent(data.job_id)}&flow=install`);
        return;
      }
      setMessage(data?.detail || data?.message || (data?.job_id ? `Install started. Tracking job ${String(data.job_id).slice(0, 8)}.` : "Install requested."));
    } catch (installError) {
      setMessage(installError instanceof Error ? installError.message : "Failed to start install.");
    } finally {
      setInstalling("");
    }
  };

  const installWithArmorer = (id: string) => {
    const alias = resolvedAlias(id);
    const params = new URLSearchParams({
      intent: "install-agent",
      agent: id,
      alias,
      installSession: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    });
    router.push(`/?${params.toString()}`);
  };

  return (
    <div className="space-y-6">
      <header className="flex flex-col gap-5 border-b border-zinc-800 pb-5 lg:flex-row lg:items-end lg:justify-between">
        <div className="min-w-0">
          <div className="inline-flex items-center gap-2 text-sm font-medium text-emerald-300">
            <Sparkles className="h-4 w-4" />
            Agent discovery
          </div>
          <h1 className="mt-2 text-3xl font-semibold tracking-tight text-zinc-50 sm:text-4xl">Discover agents</h1>
          <p className="mt-2 max-w-3xl text-sm leading-7 text-zinc-400">
            Install launch-ready agents through Armorer-managed flows. Future integrations stay visible, but locked until their adapters ship.
          </p>
        </div>
        <div className="grid gap-2 sm:grid-cols-3 lg:min-w-[30rem]">
          <Metric label="Ready" value={availableCount} tone="good" />
          <Metric label="Catalog" value={agents.length} />
          <Metric label="Visible" value={filtered.length} />
        </div>
      </header>

      <section className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center">
        <div className="relative min-w-0">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
          <input
            className="h-11 w-full rounded-xl border border-zinc-800 bg-zinc-950/80 pl-10 pr-4 text-sm text-zinc-100 outline-none transition placeholder:text-zinc-500 focus:border-emerald-500/50 focus:ring-2 focus:ring-emerald-500/15"
            placeholder="Search agent name or alias..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        {featuredAgents.length ? (
          <div className="scrollbar-soft flex gap-2 overflow-x-auto pb-1 lg:max-w-[32rem]">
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
      </section>

      {message ? <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200">{message}</div> : null}
      {error ? <div className="rounded-xl border border-rose-500/20 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">{error}</div> : null}

      <section className="space-y-3">
        <div className="flex items-end justify-between gap-3">
          <div>
            <div className="text-[11px] uppercase tracking-[0.22em] text-zinc-500">Launch ready</div>
            <h2 className="mt-1 text-xl font-semibold text-zinc-100">Installable agents</h2>
          </div>
          <span className="text-sm text-zinc-500">{readyAgents.length} visible</span>
        </div>
        <div className="grid gap-3 xl:grid-cols-2">
          {readyAgents.map((agent) => {
          const alias = aliasMap[agent.id] || "";
          const busy = installing === agent.id;
          return (
            <article key={agent.id} className="rounded-xl border border-emerald-500/20 bg-emerald-500/[0.045] p-4 shadow-[0_16px_44px_rgba(0,0,0,0.2)]">
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <div className="flex items-center gap-3">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-emerald-500/20 bg-emerald-500/10">
                      <Bot className="h-5 w-5 text-emerald-200" />
                    </div>
                    <div className="min-w-0">
                      <h3 className="truncate text-xl font-semibold text-zinc-50">{agent.id}</h3>
                      <div className="mt-1 flex items-center gap-2 text-xs font-medium text-emerald-200">
                        <ShieldCheck className="h-3.5 w-3.5" />
                        Available now
                      </div>
                    </div>
                  </div>
                  <div className="mt-4 truncate text-sm text-zinc-400" title={agent.repo_url || ""}>
                    {repoLabel(agent.repo_url)}
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2">
                    {(agent.aliases || []).slice(0, 3).map((entry) => (
                      <span key={entry} className="rounded-lg border border-zinc-800/80 bg-black/20 px-2.5 py-1 text-xs text-zinc-300">
                        {entry}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
              <div className="mt-5 grid gap-3">
                <label className="block space-y-2">
                  <span className="text-sm font-medium text-zinc-100">Install alias</span>
                  <input
                    className="h-11 w-full rounded-xl border border-zinc-800 bg-zinc-950/80 px-3 text-sm text-zinc-100 outline-none transition placeholder:text-zinc-500 focus:border-emerald-500/50 focus:ring-2 focus:ring-emerald-500/15"
                    placeholder="Optional friendly name"
                    value={alias}
                    onChange={(e) => setAliasMap((prev) => ({ ...prev, [agent.id]: e.target.value }))}
                  />
                </label>
                <div className="grid gap-2 sm:grid-cols-2">
                  <button
                    type="button"
                    onClick={() => installWithArmorer(agent.id)}
                    className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-emerald-400 px-5 text-sm font-semibold text-zinc-950 shadow-[0_10px_24px_rgba(16,185,129,0.18)] transition hover:bg-emerald-300"
                  >
                    <MessageSquareShare className="h-4 w-4" />
                    Install with Armorer
                  </button>
                  <button
                    type="button"
                    onClick={() => manualInstall(agent.id)}
                    disabled={busy}
                    className="inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-zinc-700 bg-zinc-950/60 px-5 text-sm font-semibold text-zinc-100 transition hover:border-emerald-500/35 hover:bg-zinc-900 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {busy ? "Starting..." : "Install and setup"}
                    {!busy ? <Settings2 className="h-4 w-4" /> : null}
                  </button>
                </div>
                <p className="text-xs leading-5 text-zinc-500">
                  Armorer installs the agent, applies reusable setup defaults, and then brings you to any remaining pairing step.
                </p>
              </div>
            </article>
          );
          })}
        </div>
        {!readyAgents.length ? (
          <div className={`${panelClass()} p-6 text-sm text-zinc-400`}>No launch-ready agents match this search.</div>
        ) : null}
      </section>

      <section className="space-y-3">
        <div className="flex items-end justify-between gap-3">
          <div>
            <div className="text-[11px] uppercase tracking-[0.22em] text-zinc-500">Roadmap catalog</div>
            <h2 className="mt-1 text-xl font-semibold text-zinc-100">Coming soon</h2>
          </div>
          <span className="text-sm text-zinc-500">{lockedAgents.length} visible</span>
        </div>
        <div className={`${panelClass()} divide-y divide-zinc-900/90 overflow-hidden p-0`}>
          {lockedAgents.map((agent) => (
            <div key={agent.id} className="grid gap-3 p-4 transition hover:bg-zinc-900/35 lg:grid-cols-[auto_minmax(0,1fr)_auto] lg:items-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-amber-500/20 bg-amber-500/10">
                <Lock className="h-4 w-4 text-amber-200" />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-base font-semibold text-zinc-200">{agent.id}</h3>
                  {(agent.aliases || []).slice(0, 2).map((entry) => (
                    <span key={entry} className="rounded-lg border border-zinc-800 bg-zinc-950/70 px-2 py-0.5 text-xs text-zinc-400">
                      {entry}
                    </span>
                  ))}
                </div>
                <div className="mt-1 truncate text-sm text-zinc-500" title={agent.repo_url || ""}>
                  {repoLabel(agent.repo_url)}
                </div>
              </div>
              <span className="inline-flex w-fit items-center gap-1.5 rounded-lg border border-amber-500/20 bg-amber-500/10 px-2.5 py-1 text-xs font-medium text-amber-200">
                <Box className="h-3.5 w-3.5" />
                Adapter pending
              </span>
            </div>
          ))}
          {!lockedAgents.length ? (
            <div className="p-6 text-sm text-zinc-500">No locked roadmap entries match this search.</div>
          ) : null}
        </div>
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

function Metric({ label, value, tone = "neutral" }: { label: string; value: number; tone?: "neutral" | "good" }) {
  return (
    <div className={`rounded-xl border px-3 py-2 ${tone === "good" ? "border-emerald-500/25 bg-emerald-500/10" : "border-zinc-800 bg-zinc-900/55"}`}>
      <div className="text-[11px] uppercase tracking-[0.18em] text-zinc-500">{label}</div>
      <div className={`mt-1 text-lg font-semibold ${tone === "good" ? "text-emerald-100" : "text-zinc-100"}`}>{value}</div>
    </div>
  );
}
