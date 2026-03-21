"use client";

import { useEffect, useMemo, useState } from "react";
import { authorizedFetch } from "@/lib/authed-fetch";
import { loadInitialUiToken, persistUiToken } from "@/lib/ui-token";

type InstalledAgent = {
  alias: string;
  agent_id: string;
  install_path: string;
  description: string;
  run_commands: Array<Record<string, string>>;
  channels_enabled: string[];
  skills_enabled: string[];
};

type InstalledAgentsPayload = {
  count: number;
  agents: InstalledAgent[];
};

export default function InstalledAgentsPage() {
  const [payload, setPayload] = useState<InstalledAgentsPayload | null>(null);
  const [token, setToken] = useState("");
  const [busyAgent, setBusyAgent] = useState("");
  const [message, setMessage] = useState("");

  useEffect(() => {
    void loadInitialUiToken().then((value) => setToken(value));
    fetch("/api/agents/installed")
      .then((r) => r.json())
      .then(setPayload)
      .catch(() => setPayload({ count: 0, agents: [] }));
  }, []);

  const agents = useMemo(() => payload?.agents || [], [payload]);

  const triggerJob = async (
    alias: string,
    path: string,
    body: Record<string, unknown>,
    successLabel: string,
  ) => {
    setBusyAgent(alias);
    setMessage("");
    try {
      const res = await authorizedFetch(path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }, {
        token,
        onTokenChange: setToken,
      });
      const data = await res.json();
      if (!res.ok) {
        setMessage(data?.detail || data?.message || `${successLabel} failed.`);
        return;
      }
      if (data?.job_id) {
        localStorage.setItem("armorer.activeJobId", data.job_id);
        setMessage(`${successLabel} started. Tracking job ${String(data.job_id).slice(0, 8)}.`);
        return;
      }
      setMessage(data?.message || `${successLabel} requested.`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : `${successLabel} failed.`;
      setMessage(detail);
    } finally {
      setBusyAgent("");
    }
  };

  return (
    <div className="space-y-5">
      <section className="space-y-1">
        <h1 className="text-2xl font-bold">Installed Agents</h1>
        <p className="text-sm text-zinc-400">
          Existing Armorer installs and actions that already work through the current API.
        </p>
      </section>

      <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
        <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
          <label className="block text-sm text-zinc-300">
            X-ARMORER-UI-TOKEN
            <input
              className="mt-1 w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm md:w-96"
              placeholder="Required for run and uninstall actions"
              value={token}
              onChange={(e) => {
                const next = e.target.value;
                setToken(next);
                persistUiToken(next, { manual: true });
              }}
            />
          </label>
          <button
            className="rounded-md border border-zinc-700 px-3 py-2 text-sm hover:bg-zinc-800"
            onClick={() => {
              fetch("/api/agents/installed")
                .then((r) => r.json())
                .then(setPayload)
                .catch(() => setPayload({ count: 0, agents: [] }));
            }}
          >
            Refresh
          </button>
        </div>
        {message ? <p className="mt-3 text-sm text-emerald-300">{message}</p> : null}
      </section>

      <section className="grid gap-4 xl:grid-cols-2">
        {agents.map((agent) => {
          const runCommands = (agent.run_commands || [])
            .map((entry) => String(entry?.label || entry?.command || "").trim())
            .filter(Boolean);
          const isBusy = busyAgent === agent.alias;
          return (
            <article key={agent.alias} className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-lg font-semibold text-zinc-100">{agent.alias}</h2>
                  <p className="text-sm text-zinc-400">{agent.agent_id}</p>
                </div>
                <span className="rounded-full border border-zinc-700 px-2 py-1 text-xs text-zinc-300">
                  installed
                </span>
              </div>

              <p className="mt-3 text-sm text-zinc-300">{agent.description || "No description available."}</p>

              <dl className="mt-4 space-y-2 text-sm text-zinc-300">
                <div>
                  <dt className="text-xs uppercase tracking-wide text-zinc-500">Path</dt>
                  <dd className="break-all text-zinc-200">{agent.install_path}</dd>
                </div>
                <div>
                  <dt className="text-xs uppercase tracking-wide text-zinc-500">Channels</dt>
                  <dd>{agent.channels_enabled?.length ? agent.channels_enabled.join(", ") : "none"}</dd>
                </div>
                <div>
                  <dt className="text-xs uppercase tracking-wide text-zinc-500">Skills</dt>
                  <dd>{agent.skills_enabled?.length ? agent.skills_enabled.join(", ") : "none"}</dd>
                </div>
                <div>
                  <dt className="text-xs uppercase tracking-wide text-zinc-500">Run Commands</dt>
                  <dd>{runCommands.length ? runCommands.join(", ") : "none declared"}</dd>
                </div>
              </dl>

              <div className="mt-4 flex flex-wrap gap-2">
                <button
                  disabled={isBusy}
                  onClick={() =>
                    triggerJob(
                      agent.alias,
                      "/api/actions/run",
                      { agent: agent.alias, mode: "background" },
                      `Run ${agent.alias}`,
                    )
                  }
                  className="rounded-md bg-emerald-600 px-3 py-2 text-sm font-medium hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  Run
                </button>
                <button
                  disabled={isBusy}
                  onClick={() =>
                    triggerJob(
                      agent.alias,
                      "/api/actions/run",
                      { agent: agent.alias, mode: "background", command: "status" },
                      `Status for ${agent.alias}`,
                    )
                  }
                  className="rounded-md border border-zinc-700 px-3 py-2 text-sm hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  Status
                </button>
                <button
                  disabled={isBusy}
                  onClick={() =>
                    triggerJob(
                      agent.alias,
                      "/api/actions/run",
                      { agent: agent.alias, mode: "background", command: "doctor" },
                      `Doctor for ${agent.alias}`,
                    )
                  }
                  className="rounded-md border border-zinc-700 px-3 py-2 text-sm hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  Doctor
                </button>
                <button
                  disabled={isBusy}
                  onClick={() =>
                    triggerJob(
                      agent.alias,
                      "/api/actions/uninstall",
                      { agent: agent.alias, force: true },
                      `Uninstall ${agent.alias}`,
                    )
                  }
                  className="rounded-md border border-red-900/70 px-3 py-2 text-sm text-red-300 hover:bg-red-950/40 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  Uninstall
                </button>
              </div>
            </article>
          );
        })}
      </section>

      {!agents.length ? (
        <section className="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/30 p-6 text-sm text-zinc-400">
          No installed agents were returned by Armorer.
        </section>
      ) : null}
    </div>
  );
}
