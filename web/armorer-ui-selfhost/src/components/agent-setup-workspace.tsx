"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ArrowLeft, LoaderCircle } from "lucide-react";
import { NanoClawSetupWorkspace } from "@/components/nanoclaw-setup-workspace";
import { OpenClawSetupWorkspace } from "@/components/openclaw-setup-workspace";
import { authorizedFetch } from "@/lib/authed-fetch";
import { loadInitialUiToken } from "@/lib/ui-token";

type InstalledAgent = {
  alias: string;
  agent_id: string;
};

type InstalledAgentsPayload = {
  agents: InstalledAgent[];
};

function panelClass() {
  return "rounded-[28px] border border-zinc-800/70 bg-[linear-gradient(180deg,rgba(24,24,27,0.82),rgba(9,9,11,0.9))] shadow-[0_18px_50px_rgba(0,0,0,0.22)]";
}

export function AgentSetupWorkspace({ alias }: { alias: string }) {
  const [agent, setAgent] = useState<InstalledAgent | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      try {
        const token = await loadInitialUiToken();
        const res = await authorizedFetch("/api/agents/installed", { cache: "no-store" }, { token });
        const data = (await res.json()) as InstalledAgentsPayload;
        if (!cancelled) {
          setAgent((data.agents || []).find((item) => item.alias === alias) || null);
        }
      } catch {
        if (!cancelled) setAgent(null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [alias]);

  if (loading) {
    return (
      <section className={`${panelClass()} p-8`}>
        <div className="flex items-center gap-3 text-sm text-zinc-300">
          <LoaderCircle className="h-4 w-4 animate-spin text-emerald-300" />
          Loading setup for {alias}...
        </div>
      </section>
    );
  }

  const agentId = String(agent?.agent_id || "").toLowerCase();
  if (agentId === "openclaw") return <OpenClawSetupWorkspace alias={alias} />;
  if (agentId === "nanoclaw") return <NanoClawSetupWorkspace alias={alias} />;

  return (
    <div className="space-y-6">
      <Link href="/agents/installed" className="inline-flex items-center gap-2 text-sm text-zinc-400 hover:text-zinc-200">
        <ArrowLeft className="h-4 w-4" />
        Back to Your Agents
      </Link>
      <section className={`${panelClass()} p-8`}>
        <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Agent setup</div>
        <h1 className="mt-2 text-[1.7rem] font-semibold tracking-tight text-zinc-50">Setup unavailable</h1>
        <p className="mt-2 text-sm leading-7 text-zinc-400">
          Armorer could not find a dedicated setup flow for <span className="text-zinc-200">{alias}</span>.
        </p>
      </section>
    </div>
  );
}
