"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { ExternalLink, LoaderCircle } from "lucide-react";

type JobPayload = {
  job_id: string;
  status: string;
  phase?: string;
  message?: string;
  recent_output?: string[];
};

function parseCodexDeviceAuth(job: JobPayload | null) {
  const text = (job?.recent_output || []).join("\n");
  const url = text.match(/https:\/\/auth\.openai\.com\/codex\/device/)?.[0] || "https://auth.openai.com/codex/device";
  const code = text.match(/\b[A-Z0-9]{4}-[A-Z0-9]{5}\b/)?.[0] || "";
  return { url, code };
}

export function CodexLoginCard({ jobId, onComplete }: { jobId: string; onComplete?: (job: JobPayload) => void | Promise<void> }) {
  const [job, setJob] = useState<JobPayload | null>(null);
  const [completedJobId, setCompletedJobId] = useState("");

  useEffect(() => {
    if (!jobId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      try {
        const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, { cache: "no-store" });
        if (res.ok) {
          const data = (await res.json()) as JobPayload;
          if (!cancelled) {
            setJob(data);
            const status = String(data.status || "").toLowerCase();
            if (["completed", "failed"].includes(status)) {
              if (status === "completed" && completedJobId !== data.job_id) {
                setCompletedJobId(data.job_id);
                void onComplete?.(data);
              }
              return;
            }
            if (!["completed", "failed"].includes(status)) {
              timer = setTimeout(poll, 1000);
            }
          }
        } else if (!cancelled) {
          timer = setTimeout(poll, 1500);
        }
      } catch {
        if (!cancelled) timer = setTimeout(poll, 1500);
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [completedJobId, jobId, onComplete]);

  const auth = useMemo(() => parseCodexDeviceAuth(job), [job]);
  const ready = Boolean(auth.code);
  const status = String(job?.status || "").toLowerCase();
  const completed = status === "completed";
  const failed = status === "failed";

  if (!jobId) return null;
  return (
    <div className={`mt-3 rounded-xl border bg-black/20 p-3 ${failed ? "border-red-400/30" : "border-amber-300/20"}`}>
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="min-w-0">
          <div className={`text-xs font-semibold uppercase tracking-normal ${failed ? "text-red-100" : "text-amber-100"}`}>
            {failed ? "Codex Login Failed" : completed ? "Codex Login Complete" : ready ? "Codex Device Code" : "Waiting For Device Code"}
          </div>
          {failed ? (
            <div className="mt-2 rounded-lg border border-red-400/20 bg-red-950/20 px-3 py-2 text-sm text-red-100">
              <div>{job?.message || "Codex login failed before a device code was produced."}</div>
              {job?.recent_output?.length ? (
                <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap text-xs text-red-100/80">{job.recent_output.slice(-6).join("\n")}</pre>
              ) : null}
            </div>
          ) : null}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <a
              href={auth.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-9 items-center gap-2 rounded-lg border border-amber-300/25 px-3 text-xs font-semibold text-amber-100 transition hover:bg-amber-300/10"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              Open sign-in page
            </a>
            {ready ? (
              <code className="rounded-lg border border-amber-300/20 bg-black/35 px-3 py-2 text-lg font-semibold tracking-[0.16em] text-amber-50">
                {auth.code}
              </code>
            ) : failed ? (
              <span className="inline-flex h-9 items-center gap-2 text-xs text-red-100/75">
                No device code was produced.
              </span>
            ) : (
              <span className="inline-flex h-9 items-center gap-2 text-xs text-amber-100/75">
                <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                Starting Codex login...
              </span>
            )}
          </div>
        </div>
        <Link href={`/jobs/${encodeURIComponent(jobId)}`} className="inline-flex h-9 shrink-0 items-center justify-center rounded-lg border border-zinc-700 px-3 text-xs font-semibold text-zinc-100 transition hover:bg-zinc-800">
          Job details
        </Link>
      </div>
    </div>
  );
}
