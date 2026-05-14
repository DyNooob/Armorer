"use client";

import { useEffect, useMemo, useState } from "react";
import { Check, Clipboard, PauseCircle, TerminalSquare } from "lucide-react";
import { SectionSurface, StatusBadge, type SurfaceTone } from "@/components/app-page";

const POLL_MS_KEY = "armorer.pollMs";

type JobPayload = {
  job_id: string;
  status: string;
  phase: string;
  message: string;
  heartbeat_at?: number;
  recent_output?: string[];
};

function statusTone(status?: string): SurfaceTone {
  const normalized = String(status || "").toLowerCase();
  if (normalized === "running" || normalized === "queued") return "good";
  if (normalized === "failed") return "danger";
  if (normalized === "stale") return "warn";
  return "neutral";
}

function formatAge(timestamp?: number) {
  if (!timestamp) return "No heartbeat";
  const millis = timestamp > 10_000_000_000 ? timestamp : timestamp * 1000;
  const delta = Math.max(0, Date.now() - millis);
  const seconds = Math.floor(delta / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
}

export function JobProgressCard({ jobId }: { jobId: string }) {
  const [job, setJob] = useState<JobPayload | null>(null);
  const [watching, setWatching] = useState(true);
  const [pollMs, setPollMs] = useState(1500);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    try {
      const raw = Number(localStorage.getItem(POLL_MS_KEY) || "1500");
      if (Number.isFinite(raw) && raw >= 500) {
        setPollMs(raw);
      }
    } catch {
      setPollMs(1500);
    }
  }, []);

  useEffect(() => {
    if (!watching) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const poll = async () => {
      try {
        const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as JobPayload;
        if (cancelled) return;
        setJob(data);
        const done = ["completed", "failed"].includes(String(data.status || "").toLowerCase());
        if (!done) timer = setTimeout(poll, pollMs);
      } catch {
        timer = setTimeout(poll, Math.max(pollMs, 2500));
      }
    };

    poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [jobId, pollMs, watching]);

  const outputTail = useMemo(() => {
    if (!job?.recent_output?.length) return "Waiting for job output...";
    return job.recent_output.slice(-80).join("\n");
  }, [job]);

  const copyOutput = async () => {
    try {
      await navigator.clipboard.writeText(outputTail);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  const tone = statusTone(job?.status);

  return (
    <SectionSurface className="space-y-4" tight>
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge label={job?.status || "loading"} tone={tone} />
            <StatusBadge label={job?.phase || "waiting"} tone="neutral" />
            <StatusBadge label={formatAge(job?.heartbeat_at)} tone={job?.heartbeat_at ? "neutral" : "warn"} />
          </div>
          <h2 className="mt-3 truncate text-xl font-semibold tracking-tight text-zinc-50">Job {jobId.slice(0, 8)}</h2>
          <p className="mt-2 max-w-4xl text-sm leading-6 text-zinc-400">{job?.message || "Starting..."}</p>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          <button
            type="button"
            onClick={copyOutput}
            className="inline-flex h-10 items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/70 px-3 text-sm text-zinc-200 transition hover:border-zinc-700"
          >
            {copied ? <Check className="h-4 w-4 text-emerald-300" /> : <Clipboard className="h-4 w-4" />}
            {copied ? "Copied" : "Copy output"}
          </button>
          <button
            type="button"
            onClick={() => setWatching(false)}
            className="inline-flex h-10 items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/70 px-3 text-sm text-zinc-200 transition hover:border-zinc-700 disabled:opacity-50"
            disabled={!watching}
          >
            <PauseCircle className="h-4 w-4" />
            {watching ? "Stop watching" : "Paused"}
          </button>
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-zinc-800 bg-black">
        <div className="flex items-center gap-2 border-b border-zinc-900 px-4 py-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-zinc-500">
          <TerminalSquare className="h-3.5 w-3.5" />
          Recent output
        </div>
        <pre className="scrollbar-soft max-h-[32rem] min-h-64 overflow-auto p-4 font-mono text-xs leading-6 text-zinc-300">
          {outputTail}
        </pre>
      </div>
    </SectionSurface>
  );
}
