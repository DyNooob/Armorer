"use client";

import { useEffect, useMemo, useState } from "react";
import { CheckCircle2, ChevronDown, LoaderCircle, Wrench, XCircle } from "lucide-react";

type RecoveryEvent = {
  id?: string;
  run_id?: string;
  ts?: number;
  phase?: string;
  status?: string;
  failure_class?: string;
  strategy_id?: string;
  message?: string;
  details?: Record<string, unknown>;
};

export type RecoveryChain = {
  triggered?: boolean;
  run_id?: string;
  events?: RecoveryEvent[];
  finalStatus?: string;
};

export function RecoveryCapsule({ runId, initialChain }: { runId: string; initialChain?: RecoveryChain }) {
  const [events, setEvents] = useState<RecoveryEvent[]>(initialChain?.events || []);
  const [done, setDone] = useState(Boolean(initialChain?.finalStatus));
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!runId || done) return;
    const source = new EventSource(`/api/chat/recovery-stream?runId=${encodeURIComponent(runId)}`);
    source.addEventListener("event", (raw) => {
      const event = safeJson((raw as MessageEvent).data) as RecoveryEvent | null;
      if (!event?.id) return;
      setEvents((current) => current.some((item) => item.id === event.id) ? current : [...current, event]);
    });
    source.addEventListener("done", () => {
      setDone(true);
      source.close();
    });
    source.addEventListener("error", () => {
      source.close();
    });
    return () => source.close();
  }, [runId, done]);

  const visibleEvents = events.filter((event) => String(event.phase || "") !== "detected" || event.failure_class || events.length > 1);
  const latest = visibleEvents[visibleEvents.length - 1] || events[events.length - 1];
  const triggered = Boolean(events.length || initialChain?.triggered);
  const tone = toneFor(latest);
  const title = titleFor(latest);
  const detail = latest?.message || "Armorer is checking whether this runtime failure can be repaired.";
  const timeline = useMemo(() => visibleEvents.map((event) => {
    const bits = [event.phase, event.strategy_id].filter(Boolean).join(" · ");
    return `${bits ? `${bits}: ` : ""}${event.message || "Recovery event."}`;
  }).join("\n"), [visibleEvents]);

  if (!triggered) return null;

  return (
    <div className="flex justify-start">
      <div className={`w-full max-w-2xl rounded-2xl border ${tone.border} bg-zinc-950/75 text-sm text-zinc-300 shadow-[0_10px_30px_rgba(0,0,0,0.16)]`}>
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          className="flex w-full items-center gap-3 px-4 py-2.5 text-left transition hover:bg-zinc-900/70"
          aria-expanded={open}
        >
          <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${tone.iconBox}`}>
            <RecoveryIcon icon={tone.icon} done={done} />
          </span>
          <span className="min-w-0 flex-1">
            <span className={`block text-xs font-semibold uppercase tracking-[0.18em] ${tone.label}`}>{done ? "Recovery" : "Recovering"}</span>
            <span className="block truncate text-sm text-zinc-200">{title} - {detail}</span>
          </span>
          <ChevronDown className={`h-4 w-4 shrink-0 text-zinc-500 transition ${open ? "rotate-180" : ""}`} />
        </button>
        {open ? (
          <div className="border-t border-zinc-800/70 px-4 py-3 text-sm leading-6 text-zinc-400">
            <pre className="whitespace-pre-wrap font-sans">{timeline || detail}</pre>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function titleFor(event?: RecoveryEvent): string {
  if (event?.failure_class) return event.failure_class.replace(/_/g, " ");
  if (event?.phase) return `Recovery ${event.phase}`;
  return "Recovery";
}

function RecoveryIcon({ icon, done }: { icon: string; done: boolean }) {
  if (icon === "success") return <CheckCircle2 className="h-3.5 w-3.5" />;
  if (icon === "failed") return <XCircle className="h-3.5 w-3.5" />;
  if (done) return <Wrench className="h-3.5 w-3.5" />;
  return <LoaderCircle className="h-3.5 w-3.5 animate-spin" />;
}

function toneFor(event?: RecoveryEvent) {
  const status = String(event?.status || "").toLowerCase();
  const phase = String(event?.phase || "").toLowerCase();
  if (status === "success" || phase === "succeeded") {
    return {
      icon: "success",
      border: "border-emerald-500/20",
      iconBox: "border-emerald-500/25 bg-emerald-500/10 text-emerald-300",
      label: "text-emerald-300/70"
    };
  }
  if (status === "failed" || status === "escalated" || phase === "failed" || phase === "escalated") {
    return {
      icon: "failed",
      border: "border-amber-500/25",
      iconBox: "border-amber-500/25 bg-amber-500/10 text-amber-300",
      label: "text-amber-300/70"
    };
  }
  return {
    icon: "running",
    border: "border-sky-500/20",
    iconBox: "border-sky-500/25 bg-sky-500/10 text-sky-300",
    label: "text-sky-300/70"
  };
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}
