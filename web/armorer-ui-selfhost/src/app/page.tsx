"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { StatusCard } from "@/components/status-card";
import { JobProgressCard } from "@/components/job-progress-card";

type StatusPayload = {
  runtime_mode: string;
  llm: { provider: string; model: string; configured: boolean; credential_present: boolean };
  core_running: boolean;
  telegram_gateway_running: boolean;
};

type AlertsPayload = {
  alerting_enabled: boolean;
  proactive_security_enabled: boolean;
  recent_alert_count: number;
};

export default function HomePage() {
  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [alerts, setAlerts] = useState<AlertsPayload | null>(null);
  const [activeJobId, setActiveJobId] = useState<string>("");

  useEffect(() => {
    fetch("/api/status")
      .then((r) => r.json())
      .then((payload) => setStatus(payload))
      .catch(() => null);
    fetch("/api/alerts").then((r) => r.json()).then(setAlerts).catch(() => null);
    const remembered = localStorage.getItem("armorer.activeJobId") || "";
    if (remembered) setActiveJobId(remembered);
  }, []);

  const llmValue = status?.llm?.configured
    ? `${status.llm.provider || "configured"}${status.llm.model ? ` • ${status.llm.model}` : ""}`
    : "not configured";

  return (
    <div className="space-y-8">
      <section>
        <h1 className="text-3xl font-bold">Operational Dashboard</h1>
        <p className="mt-1 text-zinc-400">Live status, alerts, and quick actions.</p>
      </section>

      <section className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
        <StatusCard title="Runtime" value={status?.runtime_mode || "loading..."} />
        <StatusCard
          title="LLM"
          value={llmValue}
          subtitle={status?.llm?.credential_present ? "credential present" : "credential missing"}
        />
        <StatusCard title="Core" value={status?.core_running ? "running" : "stopped"} />
        <StatusCard title="Gateway" value={status?.telegram_gateway_running ? "running" : "stopped"} />
        <StatusCard
          title="Alerts"
          value={alerts?.alerting_enabled ? "enabled" : "disabled"}
          subtitle={`recent: ${alerts?.recent_alert_count ?? "-"}`}
        />
      </section>

      <section className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
        <h2 className="text-lg font-semibold">Quick Actions</h2>
        <div className="mt-3 flex flex-wrap gap-3">
          <Link className="rounded-md bg-zinc-100 px-3 py-2 text-sm font-medium text-zinc-900 hover:bg-white" href="/chat">
            Open Chat
          </Link>
          <Link className="rounded-md bg-emerald-600 px-3 py-2 text-sm font-medium hover:bg-emerald-500" href="/agents/supported">
            Install Supported Agent
          </Link>
          <Link className="rounded-md border border-zinc-700 px-3 py-2 text-sm hover:bg-zinc-800" href="/agents/installed">
            Manage Installed Agents
          </Link>
          <Link className="rounded-md border border-zinc-700 px-3 py-2 text-sm hover:bg-zinc-800" href="/alerts">
            View Alerts
          </Link>
          <Link className="rounded-md border border-zinc-700 px-3 py-2 text-sm hover:bg-zinc-800" href="/jobs">
            View Jobs
          </Link>
        </div>
      </section>

      {activeJobId ? (
        <section>
          <h2 className="mb-3 text-lg font-semibold">Active Job</h2>
          <JobProgressCard jobId={activeJobId} />
        </section>
      ) : null}
    </div>
  );
}
