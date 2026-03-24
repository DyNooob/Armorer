"use client";

import { useEffect, useState } from "react";
import { writeSeenAlertsTimestamp } from "@/lib/alert-state";

type AlertItem = {
  id: string;
  ts: number;
  agent: string;
  source_family: string;
  severity: string;
  confidence: number;
  flags: string[];
  status: string;
  input_preview: string;
  output_preview: string;
};

type AlertsPayload = {
  alerting_enabled: boolean;
  proactive_security_enabled: boolean;
  telegram_alert_chat_id: string;
  telegram_admin_chat_ids: string[];
  telegram_admin_user_ids: string[];
  telegram_allow_unconfigured_admins: boolean;
  recent_alert_count: number;
  latest_alert_at?: number;
  items: AlertItem[];
};

export default function AlertsPage() {
  const [alerts, setAlerts] = useState<AlertsPayload | null>(null);
  const [sort, setSort] = useState<"criticality" | "time">("criticality");

  useEffect(() => {
    fetch(`/api/alerts?sort=${encodeURIComponent(sort)}`)
      .then((r) => r.json())
      .then((payload) => {
        setAlerts(payload);
        writeSeenAlertsTimestamp(payload?.latest_alert_at);
      })
      .catch(() => setAlerts(null));
  }, [sort]);

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">Alerts</h1>
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
        <p className="text-sm text-zinc-300">Alerting: {alerts?.alerting_enabled ? "enabled" : "disabled"}</p>
        <p className="text-sm text-zinc-300">Proactive security: {alerts?.proactive_security_enabled ? "enabled" : "disabled"}</p>
        <p className="text-sm text-zinc-300">Alert chat: {alerts?.telegram_alert_chat_id || "unset"}</p>
        <p className="text-sm text-zinc-300">Recent alert fingerprints: {alerts?.recent_alert_count ?? "-"}</p>
        <p className="text-sm text-zinc-300">
          Latest alert at: {alerts?.latest_alert_at ? new Date(alerts.latest_alert_at * 1000).toLocaleString() : "n/a"}
        </p>
      </div>
      <div className="flex gap-2">
        <button
          className={`rounded-lg border px-3 py-2 text-sm ${sort === "criticality" ? "border-zinc-600 bg-zinc-800 text-zinc-50" : "border-zinc-800 bg-zinc-900/50 text-zinc-300"}`}
          onClick={() => setSort("criticality")}
        >
          Most critical
        </button>
        <button
          className={`rounded-lg border px-3 py-2 text-sm ${sort === "time" ? "border-zinc-600 bg-zinc-800 text-zinc-50" : "border-zinc-800 bg-zinc-900/50 text-zinc-300"}`}
          onClick={() => setSort("time")}
        >
          Newest first
        </button>
      </div>
      <div className="space-y-3">
        {(alerts?.items || []).map((item) => (
          <div key={item.id} className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-full bg-zinc-800 px-2 py-1 text-xs font-medium text-zinc-100">{item.severity}</span>
              <span className="rounded-full bg-zinc-800 px-2 py-1 text-xs text-zinc-300">{item.status}</span>
              <span className="text-sm text-zinc-300">{item.agent || "unknown agent"}</span>
              <span className="text-xs text-zinc-500">{new Date(item.ts * 1000).toLocaleString()}</span>
            </div>
            <p className="mt-2 text-sm text-zinc-200">{item.flags.join(", ") || "Suspicious behavior"}</p>
            <p className="mt-1 text-xs text-zinc-400">{item.source_family} • confidence {item.confidence.toFixed(2)}</p>
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              <div>
                <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">Input</p>
                <p className="mt-1 whitespace-pre-wrap text-sm text-zinc-300">{item.input_preview || "-"}</p>
              </div>
              <div>
                <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">Output</p>
                <p className="mt-1 whitespace-pre-wrap text-sm text-zinc-300">{item.output_preview || "-"}</p>
              </div>
            </div>
          </div>
        ))}
        {alerts && !alerts.items?.length ? <p className="text-sm text-zinc-400">No persisted alerts yet.</p> : null}
      </div>
    </div>
  );
}
