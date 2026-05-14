"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { Activity, AlertTriangle, CheckCircle2, Clock3, ListFilter, PlayCircle, RefreshCw, XCircle } from "lucide-react";
import { EmptyState, FilterBar, FilterButton, OpsListRow, PageHeader, SectionSurface, StatusBadge, StatusStrip, type SurfaceTone } from "@/components/app-page";

type JobRow = {
  job_id: string;
  type: string;
  status: string;
  phase: string;
  message: string;
  updated_at?: number;
};

type StatusFilter = "all" | "running" | "failed" | "completed" | "stale";

function normalizeStatus(status?: string) {
  return String(status || "unknown").trim().toLowerCase();
}

function jobTone(status?: string): SurfaceTone {
  const normalized = normalizeStatus(status);
  if (normalized === "running" || normalized === "queued") return "good";
  if (normalized === "failed") return "danger";
  if (normalized === "stale") return "warn";
  if (normalized === "completed") return "neutral";
  return "neutral";
}

function statusLabel(status?: string) {
  const normalized = normalizeStatus(status);
  return normalized ? normalized.replaceAll("_", " ") : "unknown";
}

function formatAge(timestamp?: number) {
  if (!timestamp) return "No timestamp";
  const millis = timestamp > 10_000_000_000 ? timestamp : timestamp * 1000;
  const delta = Math.max(0, Date.now() - millis);
  const minutes = Math.floor(delta / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export default function JobsPage() {
  const [jobs, setJobs] = useState<JobRow[]>([]);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<StatusFilter>("all");

  const loadJobs = () => {
    fetch("/api/jobs", { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => setJobs(Array.isArray(d.jobs) ? d.jobs : []))
      .catch(() => setJobs([]));
  };

  useEffect(() => {
    loadJobs();
    const timer = window.setInterval(loadJobs, 10000);
    return () => window.clearInterval(timer);
  }, []);

  const counts = useMemo(() => {
    const next = { running: 0, failed: 0, completed: 0, stale: 0 };
    jobs.forEach((job) => {
      const status = normalizeStatus(job.status);
      if (status === "running" || status === "queued") next.running += 1;
      if (status === "failed") next.failed += 1;
      if (status === "completed") next.completed += 1;
      if (status === "stale") next.stale += 1;
    });
    return next;
  }, [jobs]);

  const filteredJobs = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return [...jobs]
      .sort((left, right) => {
        const priority = (job: JobRow) => {
          const status = normalizeStatus(job.status);
          if (status === "running" || status === "queued") return 0;
          if (status === "failed" || status === "stale") return 1;
          return 2;
        };
        const byPriority = priority(left) - priority(right);
        if (byPriority !== 0) return byPriority;
        return Number(right.updated_at || 0) - Number(left.updated_at || 0);
      })
      .filter((job) => {
        const status = normalizeStatus(job.status);
        if (filter !== "all") {
          if (filter === "running" && status !== "running" && status !== "queued") return false;
          if (filter !== "running" && status !== filter) return false;
        }
        if (!needle) return true;
        return [job.job_id, job.type, job.status, job.phase, job.message]
          .some((value) => String(value || "").toLowerCase().includes(needle));
      });
  }, [filter, jobs, query]);

  return (
    <main className="min-h-[calc(100vh-4rem)] bg-[#070708] px-4 py-6 text-zinc-100 sm:px-6 lg:px-8">
      <div className="mx-auto flex w-full max-w-[1680px] flex-col gap-5">
        <PageHeader
          eyebrow="Operations Queue"
          title="Job History"
          description="Detailed install, run, stop, setup, and background work history for deeper debugging."
          icon={Activity}
          actions={
            <button
              type="button"
              onClick={loadJobs}
              className="inline-flex h-10 items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/70 px-3 text-sm font-medium text-zinc-200 transition hover:border-zinc-700"
            >
              <RefreshCw className="h-4 w-4" />
              Refresh
            </button>
          }
        />

        <StatusStrip
          items={[
            { label: "Running", value: counts.running, tone: counts.running ? "good" : "neutral", icon: PlayCircle },
            { label: "Failed", value: counts.failed, tone: counts.failed ? "danger" : "neutral", icon: XCircle },
            { label: "Stale", value: counts.stale, tone: counts.stale ? "warn" : "neutral", icon: AlertTriangle },
            { label: "Completed", value: counts.completed, tone: "neutral", icon: CheckCircle2 },
          ]}
        />

        <FilterBar value={query} onChange={setQuery} placeholder="Search jobs by id, type, phase, or message...">
          {(["all", "running", "failed", "stale", "completed"] as StatusFilter[]).map((entry) => (
            <FilterButton key={entry} active={filter === entry} onClick={() => setFilter(entry)}>
              {entry === "all" ? "All" : entry}
            </FilterButton>
          ))}
        </FilterBar>

        <SectionSurface className="space-y-2" tight>
          <div className="mb-2 flex items-center gap-2 px-1 text-[11px] font-semibold uppercase tracking-[0.18em] text-zinc-500">
            <ListFilter className="h-3.5 w-3.5" />
            {filteredJobs.length} visible
          </div>
          {filteredJobs.map((job) => (
            <Link key={job.job_id} href={`/jobs/${encodeURIComponent(job.job_id)}`} className="block">
              <OpsListRow
                title={`${job.type || "job"} · ${statusLabel(job.status)}`}
                meta={`${job.phase || "no phase"} · ${job.job_id.slice(0, 8)} · ${formatAge(job.updated_at)}`}
                detail={job.message || "No message captured."}
                tone={jobTone(job.status)}
                left={<Clock3 className="h-4 w-4 text-zinc-500" />}
                right={<StatusBadge label={statusLabel(job.status)} tone={jobTone(job.status)} />}
              />
            </Link>
          ))}
          {!filteredJobs.length ? (
            <EmptyState
              icon={Activity}
              title={jobs.length ? "No jobs match this view" : "No jobs recorded yet"}
              body={jobs.length ? "Try a broader search or switch the status filter." : "Installs, runs, repairs, and other background operations will appear here."}
            />
          ) : null}
        </SectionSurface>
      </div>
    </main>
  );
}
