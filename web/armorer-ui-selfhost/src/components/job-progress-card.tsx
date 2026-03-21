"use client";

import { useEffect, useMemo, useState } from "react";

const POLL_MS_KEY = "armorer.pollMs";

type JobPayload = {
  job_id: string;
  status: string;
  phase: string;
  message: string;
  heartbeat_at?: number;
  recent_output?: string[];
};

export function JobProgressCard({ jobId }: { jobId: string }) {
  const [job, setJob] = useState<JobPayload | null>(null);
  const [watching, setWatching] = useState(true);
  const [pollMs, setPollMs] = useState(1500);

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
        const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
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
    return job.recent_output.slice(-12).join("\n");
  }, [job]);

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className="text-sm font-semibold text-zinc-100">Job {jobId.slice(0, 8)}</p>
          <p className="text-xs text-zinc-400">
            {job ? `${job.status} • ${job.phase}` : "loading..."}
          </p>
        </div>
        <button
          onClick={() => setWatching(false)}
          className="rounded-md border border-zinc-700 px-3 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
        >
          Stop watching
        </button>
      </div>
      <p className="mt-3 text-sm text-zinc-300">{job?.message || "Starting..."}</p>
      <pre className="mt-3 max-h-52 overflow-auto rounded-md bg-black p-3 text-xs text-zinc-300">
        {outputTail}
      </pre>
    </div>
  );
}
