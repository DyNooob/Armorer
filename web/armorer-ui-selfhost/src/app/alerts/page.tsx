"use client";

import { useEffect, useState } from "react";

type AlertsPayload = {
  alerting_enabled: boolean;
  proactive_security_enabled: boolean;
  telegram_alert_chat_id: string;
  telegram_admin_chat_ids: string[];
  telegram_admin_user_ids: string[];
  telegram_allow_unconfigured_admins: boolean;
  recent_alert_count: number;
  latest_alert_at?: number;
};

export default function AlertsPage() {
  const [alerts, setAlerts] = useState<AlertsPayload | null>(null);

  useEffect(() => {
    fetch("/api/alerts")
      .then((r) => r.json())
      .then(setAlerts)
      .catch(() => setAlerts(null));
  }, []);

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
    </div>
  );
}

