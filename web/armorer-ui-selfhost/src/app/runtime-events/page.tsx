"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { Activity, ArrowRight, CheckCircle2, Clock3, DatabaseZap, Eye, FileWarning, Globe2, History, PlayCircle, ShieldCheck, TriangleAlert, XCircle } from "lucide-react";
import { EmptyState, FilterBar, FilterButton, OpsListRow, PageHeader, SectionSurface, StatusBadge, StatusStrip, type SurfaceTone } from "@/components/app-page";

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

type JobRow = {
  job_id: string;
  type: string;
  status: string;
  phase: string;
  message: string;
  updated_at?: number;
};

type EventFilter = "all" | "warn" | "info" | "protected" | "suspicious" | "observed";

function severityTone(value?: string): SurfaceTone {
  const normalized = String(value || "").toLowerCase();
  if (normalized === "warn" || normalized === "warning" || normalized === "high") return "warn";
  if (normalized === "error" || normalized === "critical") return "danger";
  return "neutral";
}

function verdictTone(value?: string): SurfaceTone {
  const normalized = String(value || "").toLowerCase();
  if (normalized.includes("protected") || normalized.includes("allowed")) return "good";
  if (normalized.includes("suspicious") || normalized.includes("blocked")) return "warn";
  return "neutral";
}

function formatWhen(ts?: number) {
  if (!ts) return "No timestamp";
  return new Date(ts * 1000).toLocaleString();
}

function relativeWhen(ts?: number) {
  if (!ts) return "No timestamp";
  const delta = Math.max(0, Date.now() - ts * 1000);
  const minutes = Math.floor(delta / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function eventTarget(item: RuntimeEvent) {
  return item.dst_host || item.dst_ip || item.path || "No target captured";
}

function normalizeStatus(status?: string) {
  return String(status || "unknown").trim().toLowerCase();
}

function jobTone(status?: string): SurfaceTone {
  const normalized = normalizeStatus(status);
  if (normalized === "running" || normalized === "queued") return "good";
  if (normalized === "failed") return "danger";
  if (normalized === "stale") return "warn";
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

export default function RuntimeEventsPage() {
  const [payload, setPayload] = useState<RuntimeEventsPayload | null>(null);
  const [jobs, setJobs] = useState<JobRow[]>([]);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<EventFilter>("all");
  const [expandedId, setExpandedId] = useState("");

  useEffect(() => {
    const load = () => {
      void fetch("/api/runtime-events", { cache: "no-store" })
        .then((r) => r.json())
        .then(setPayload)
        .catch(() => setPayload({ ok: false, items: [] }));
      void fetch("/api/jobs", { cache: "no-store" })
        .then((r) => r.json())
        .then((data) => setJobs(Array.isArray(data.jobs) ? data.jobs : []))
        .catch(() => setJobs([]));
    };
    load();
    const timer = window.setInterval(load, 10000);
    return () => window.clearInterval(timer);
  }, []);

  const items = payload?.items || [];

  const eventCounts = useMemo(() => {
    const next = { total: items.length, warn: 0, suspicious: 0, protected: 0 };
    items.forEach((item) => {
      const severity = String(item.severity || "").toLowerCase();
      const verdict = String(item.verdict || "").toLowerCase();
      if (severity === "warn" || severity === "warning") next.warn += 1;
      if (verdict.includes("suspicious")) next.suspicious += 1;
      if (verdict.includes("protected")) next.protected += 1;
    });
    return next;
  }, [items]);

  const jobCounts = useMemo(() => {
    const next = { active: 0, failed: 0, completed: 0, stale: 0 };
    jobs.forEach((job) => {
      const status = normalizeStatus(job.status);
      if (status === "running" || status === "queued") next.active += 1;
      if (status === "failed") next.failed += 1;
      if (status === "completed") next.completed += 1;
      if (status === "stale") next.stale += 1;
    });
    return next;
  }, [jobs]);

  const priorityJobs = useMemo(() => {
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
      .slice(0, 6);
  }, [jobs]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return [...items]
      .sort((left, right) => Number(right.ts || 0) - Number(left.ts || 0))
      .filter((item) => {
        const severity = String(item.severity || "").toLowerCase();
        const verdict = String(item.verdict || "").toLowerCase();
        if (filter === "warn" && severity !== "warn" && severity !== "warning") return false;
        if (filter === "info" && severity !== "info") return false;
        if (filter !== "all" && filter !== "warn" && filter !== "info" && !verdict.includes(filter)) return false;
        if (!needle) return true;
        return [item.agent_alias, item.event_type, item.subtype, item.severity, item.verdict, item.path, item.dst_host, item.dst_ip]
          .some((value) => String(value || "").toLowerCase().includes(needle));
      });
  }, [filter, items, query]);

  return (
    <main className="min-h-[calc(100vh-4rem)] bg-[#070708] px-4 py-6 text-zinc-100 sm:px-6 lg:px-8">
      <div className="mx-auto flex w-full max-w-[1680px] flex-col gap-5">
        <PageHeader
          eyebrow="Operations"
          title="Runtime Ops"
          description="Live system posture, active Armorer work, and runtime telemetry in one operating view."
          icon={Activity}
          actions={
            <Link
              href="/jobs"
              className="inline-flex h-10 items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/70 px-3 text-sm font-medium text-zinc-200 transition hover:border-zinc-700"
            >
              <History className="h-4 w-4" />
              Job history
            </Link>
          }
        />

        <StatusStrip
          items={[
            { label: "Active jobs", value: jobCounts.active, tone: jobCounts.active ? "good" : "neutral", icon: PlayCircle },
            { label: "Failed jobs", value: jobCounts.failed, tone: jobCounts.failed ? "danger" : "neutral", icon: XCircle },
            { label: "Runtime events", value: eventCounts.total, tone: eventCounts.total ? "neutral" : "warn", icon: Eye },
            { label: "Warnings", value: eventCounts.warn + eventCounts.suspicious, tone: eventCounts.warn || eventCounts.suspicious ? "warn" : "neutral", icon: TriangleAlert },
          ]}
        />

        <section className="grid gap-5 xl:grid-cols-[minmax(0,0.92fr)_minmax(0,1.08fr)]">
          <SectionSurface className="space-y-3" tight>
            <div className="flex items-start justify-between gap-4 px-1">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-zinc-500">
                  <Activity className="h-3.5 w-3.5 text-emerald-300" />
                  Operations queue
                </div>
                <p className="mt-2 text-sm leading-6 text-zinc-400">Active and recent work Armorer started.</p>
              </div>
              <Link href="/jobs" className="inline-flex shrink-0 items-center gap-1.5 text-sm font-medium text-emerald-200 hover:text-emerald-100">
                All jobs
                <ArrowRight className="h-4 w-4" />
              </Link>
            </div>
            {priorityJobs.map((job) => (
              <Link key={job.job_id} href={`/jobs/${encodeURIComponent(job.job_id)}`} className="block">
                <OpsListRow
                  title={`${job.type || "job"} · ${statusLabel(job.status)}`}
                  meta={`${job.phase || "no phase"} · ${job.job_id.slice(0, 8)} · ${formatAge(job.updated_at)}`}
                  detail={job.message || "No message captured."}
                  tone={jobTone(job.status)}
                  left={<Clock3 className="h-4 w-4 text-zinc-500" />}
                  right={<StatusBadge label={statusLabel(job.status)} tone={jobTone(job.status)} />}
                  className="p-3"
                />
              </Link>
            ))}
            {!priorityJobs.length ? (
              <EmptyState
                icon={CheckCircle2}
                title="No jobs in the queue"
                body="Installs, repairs, setup tasks, and runtime actions will appear here as Armorer starts them."
              />
            ) : null}
          </SectionSurface>

          <SectionSurface className="space-y-3" tight>
            <div className="flex items-start justify-between gap-4 px-1">
              <div>
                <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.18em] text-zinc-500">
                  <DatabaseZap className="h-3.5 w-3.5 text-emerald-300" />
                  Runtime posture
                </div>
                <p className="mt-2 text-sm leading-6 text-zinc-400">Telemetry summary from agent runtime observation.</p>
              </div>
              <StatusBadge label={`${eventCounts.protected} protected`} tone={eventCounts.protected ? "good" : "neutral"} />
            </div>
            <div className="grid gap-2 sm:grid-cols-3">
              <Metric label="Suspicious" value={eventCounts.suspicious} tone={eventCounts.suspicious ? "warn" : "neutral"} />
              <Metric label="Warnings" value={eventCounts.warn} tone={eventCounts.warn ? "warn" : "neutral"} />
              <Metric label="Stale jobs" value={jobCounts.stale} tone={jobCounts.stale ? "warn" : "neutral"} />
            </div>
            <div className="rounded-xl border border-zinc-800/80 bg-black/20 p-4 text-sm leading-6 text-zinc-400">
              Runtime is the live view. Jobs are the work trail. This page keeps the live posture visible while preserving detailed job history one click away.
            </div>
          </SectionSurface>
        </section>

        <FilterBar value={query} onChange={setQuery} placeholder="Search agent, path, destination, verdict...">
          {(["all", "warn", "info", "protected", "suspicious", "observed"] as EventFilter[]).map((entry) => (
            <FilterButton key={entry} active={filter === entry} onClick={() => setFilter(entry)}>
              {entry === "all" ? "All" : entry}
            </FilterButton>
          ))}
        </FilterBar>

        <SectionSurface className="space-y-2" tight>
          <div className="mb-2 flex items-center gap-2 px-1 text-[11px] font-semibold uppercase tracking-[0.18em] text-zinc-500">
            <DatabaseZap className="h-3.5 w-3.5" />
            Runtime telemetry
          </div>
          {filtered.map((item) => {
            const target = eventTarget(item);
            const expanded = expandedId === item.id;
            return (
              <div key={item.id}>
                <OpsListRow
                  title={`${item.event_type || "event"} · ${item.verdict || item.subtype || "observed"}`}
                  meta={`${item.agent_alias || "unknown agent"} · ${relativeWhen(item.ts)} · ${formatWhen(item.ts)}`}
                  detail={
                    <span title={target} className="break-all">
                      {target}
                    </span>
                  }
                  tone={verdictTone(item.verdict) === "neutral" ? severityTone(item.severity) : verdictTone(item.verdict)}
                  left={<Globe2 className="h-4 w-4 text-zinc-500" />}
                  right={
                    <>
                      <StatusBadge label={item.severity || "info"} tone={severityTone(item.severity)} />
                      <StatusBadge label={item.verdict || "observed"} tone={verdictTone(item.verdict)} />
                      <button
                        type="button"
                        onClick={() => setExpandedId(expanded ? "" : item.id)}
                        className="h-8 rounded-lg border border-zinc-800 px-2.5 text-xs text-zinc-300 hover:border-zinc-700"
                      >
                        {expanded ? "Collapse" : "Details"}
                      </button>
                    </>
                  }
                />
                {expanded ? (
                  <div className="mt-2 rounded-xl border border-zinc-800 bg-black/30 p-4">
                    <div className="grid gap-3 text-sm md:grid-cols-2">
                      <Detail label="Subtype" value={item.subtype || "-"} />
                      <Detail label="Event ID" value={item.id} />
                      <Detail label="Destination host" value={item.dst_host || "-"} />
                      <Detail label="Destination IP" value={item.dst_ip || "-"} />
                      <Detail label="Path" value={item.path || "-"} wide />
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
          {payload && !filtered.length ? (
            <EmptyState
              icon={DatabaseZap}
              title={items.length ? "No events match this view" : "No runtime events stored yet"}
              body={items.length ? "Try a broader search or switch filters." : "Runtime observations will appear here once agents start emitting telemetry."}
            />
          ) : null}
        </SectionSurface>
      </div>
    </main>
  );
}

function Metric({ label, value, tone }: { label: string; value: number; tone: SurfaceTone }) {
  const toneClass = tone === "good"
    ? "border-emerald-500/25 bg-emerald-500/[0.06] text-emerald-200"
    : tone === "warn"
      ? "border-amber-500/25 bg-amber-500/[0.06] text-amber-200"
      : "border-zinc-800 bg-zinc-950/55 text-zinc-300";
  return (
    <div className={`rounded-lg border px-3 py-3 ${toneClass}`}>
      <div className="text-[11px] font-semibold uppercase tracking-[0.16em] text-zinc-500">{label}</div>
      <div className="mt-2 text-lg font-semibold">{value}</div>
    </div>
  );
}

function Detail({ label, value, wide = false }: { label: string; value: string; wide?: boolean }) {
  return (
    <div className={wide ? "md:col-span-2" : ""}>
      <div className="text-[11px] font-semibold uppercase tracking-[0.16em] text-zinc-500">{label}</div>
      <div className="mt-1 break-all font-mono text-xs leading-6 text-zinc-300">{value}</div>
    </div>
  );
}
