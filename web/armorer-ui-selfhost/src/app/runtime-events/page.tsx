"use client";

import { useEffect, useState } from "react";

type RuntimeEvent = {
  id: string;
  ts: number;
  agent_alias: string;
  event_type: string;
  subtype: string;
  severity: string;
  verdict: string;
  path: string;
  dst_host: string;
  dst_ip: string;
};

type RuntimeEventsPayload = {
  ok: boolean;
  items: RuntimeEvent[];
};

export default function RuntimeEventsPage() {
  const [payload, setPayload] = useState<RuntimeEventsPayload | null>(null);

  useEffect(() => {
    fetch("/api/runtime-events")
      .then((r) => r.json())
      .then(setPayload)
      .catch(() => setPayload({ ok: false, items: [] }));
  }, []);

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">Runtime Events</h1>
      <p className="text-sm text-zinc-400">
        OTEL events land here now. File, egress, and future eBPF telemetry should use the same history surface.
      </p>
      <div className="space-y-3">
        {(payload?.items || []).map((item) => (
          <div key={item.id} className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-full bg-zinc-800 px-2 py-1 text-xs font-medium text-zinc-100">{item.event_type}</span>
              <span className="rounded-full bg-zinc-800 px-2 py-1 text-xs text-zinc-300">{item.severity}</span>
              <span className="text-sm text-zinc-300">{item.agent_alias || "unknown agent"}</span>
              <span className="text-xs text-zinc-500">{new Date(item.ts * 1000).toLocaleString()}</span>
            </div>
            <p className="mt-2 text-sm text-zinc-300">{item.verdict || item.subtype || "observed"}</p>
            <p className="mt-1 text-xs text-zinc-400">{item.dst_host || item.dst_ip || item.path || "-"}</p>
          </div>
        ))}
        {payload && !payload.items.length ? <p className="text-sm text-zinc-400">No runtime events stored yet.</p> : null}
      </div>
    </div>
  );
}
