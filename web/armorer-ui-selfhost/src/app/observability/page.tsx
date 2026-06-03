"use client";

import { type ReactNode, useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Bot,
  Box,
  Braces,
  CheckCircle2,
  Clock3,
  GitBranch,
  Hammer,
  ListTree,
  MessageSquare,
  Search,
  Sparkles,
  TerminalSquare,
  Wrench,
  XCircle,
} from "lucide-react";
import { EmptyState, StatusBadge, type SurfaceTone } from "@/components/app-page";

type TraceType = "all" | "armorer_agent_chat" | "managed_app_install" | "managed_app_setup" | "ui_action";

type TraceRow = {
  id: string;
  trace_id: string;
  trace_type?: string;
  session_id?: string;
  agent_id?: string;
  agent_alias?: string;
  source?: string;
  kind?: string;
  name?: string;
  status?: string;
  started_at?: number;
  ended_at?: number;
  latency_ms?: number;
  provider?: string;
  model?: string;
  total_tokens?: number;
  cost_usd?: number;
  alert_count?: number;
  attributes?: Record<string, unknown>;
  created_at?: number;
};

type SpanRow = {
  id: string;
  trace_id: string;
  span_id: string;
  parent_span_id?: string;
  session_id?: string;
  agent_id?: string;
  agent_alias?: string;
  source?: string;
  span_type?: string;
  name?: string;
  status?: string;
  started_at?: number;
  ended_at?: number;
  latency_ms?: number;
  provider?: string;
  model?: string;
  input?: unknown;
  output?: unknown;
  payload?: unknown;
  attributes?: Record<string, unknown>;
  created_at?: number;
};

type EventRow = {
  id: string;
  trace_id?: string;
  event_type?: string;
  subtype?: string;
  severity?: string;
  message?: string;
  ts?: number;
  payload?: unknown;
};

type ObservabilityPayload = {
  ok: boolean;
  traces: TraceRow[];
  spans?: SpanRow[];
  events: EventRow[];
  metrics: {
    trace_count?: number;
    span_count?: number;
    event_count?: number;
    alert_count?: number;
    p95_latency_ms?: number;
    avg_latency_ms?: number;
    trace_types?: string[];
  };
  gateway?: {
    ok?: boolean;
    mode?: string;
    message?: string;
    traces?: number;
    spans?: number;
    events?: number;
  };
  message?: string;
};

type SpanNode = SpanRow & { children: SpanNode[] };

const FILTERS: { key: TraceType; label: string; description: string }[] = [
  { key: "all", label: "All", description: "Every Armorer-owned trace." },
  { key: "armorer_agent_chat", label: "Armorer Agent", description: "Chat turns with inputs, outputs, Flue events, and tool spans." },
  { key: "managed_app_install", label: "Install", description: "Armorer-managed OpenClaw/NanoClaw installation jobs." },
  { key: "managed_app_setup", label: "Setup", description: "Setup, provider auth, credential save, and pairing flows." },
];

function toneForStatus(status?: string): SurfaceTone {
  const normalized = String(status || "").toLowerCase();
  if (["ok", "success", "completed", "allowed", "observed"].includes(normalized)) return "good";
  if (["failed", "error", "blocked"].includes(normalized)) return "danger";
  if (["warn", "warning", "pending"].includes(normalized)) return "warn";
  return "neutral";
}

function traceType(trace: TraceRow): string {
  return String(trace.trace_type || trace.kind || "unknown");
}

function traceTypeLabel(value?: string) {
  const normalized = String(value || "").toLowerCase();
  if (normalized === "armorer_agent_chat") return "Armorer Agent";
  if (normalized === "managed_app_install") return "Install";
  if (normalized === "managed_app_setup") return "Setup";
  if (normalized === "ui_action") return "UI Action";
  return "Trace";
}

function typeIcon(value?: string) {
  const normalized = String(value || "").toLowerCase();
  if (normalized === "armorer_agent_chat") return Bot;
  if (normalized === "managed_app_install") return Box;
  if (normalized === "managed_app_setup") return Wrench;
  if (normalized === "ui_action") return Activity;
  return Activity;
}

function spanIcon(value?: string) {
  const normalized = String(value || "").toLowerCase();
  if (normalized.includes("tool")) return Hammer;
  if (normalized.includes("linked_job") || normalized === "job") return Box;
  if (normalized.includes("input") || normalized.includes("output") || normalized.includes("message")) return MessageSquare;
  if (normalized.includes("model") || normalized.includes("flue")) return Sparkles;
  if (normalized.includes("docker") || normalized.includes("job") || normalized.includes("log")) return TerminalSquare;
  if (normalized.includes("error")) return XCircle;
  return GitBranch;
}

function formatAge(ts?: number) {
  if (!ts) return "no timestamp";
  const delta = Math.max(0, Date.now() - ts * 1000);
  const minutes = Math.floor(delta / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function formatDuration(value?: number) {
  const ms = Number(value || 0);
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(ms > 10_000 ? 0 : 1)}s`;
}

function stripAnsi(value: string) {
  return value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
}

function summarizeValue(value: unknown) {
  if (!value) return "";
  if (typeof value === "string") return summarizeStringValue(value);
  if (Array.isArray(value)) return summarizeArrayValue(value);
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const rawEvent = recordValue(record.raw_event);
    if (rawEvent) return summarizeFlueEvent(rawEvent);
    for (const key of ["text", "message", "response", "assistant", "user", "line"]) {
      if (typeof record[key] === "string") return summarizeStringValue(String(record[key]));
    }
    return summarizeRecordValue(record);
  }
  return String(value);
}

export default function ObservabilityPage() {
  const [payload, setPayload] = useState<ObservabilityPayload | null>(null);
  const [query, setQuery] = useState("");
  const [activeType, setActiveType] = useState<TraceType>("all");
  const [selectedTraceId, setSelectedTraceId] = useState("");
  const [selectedSpanId, setSelectedSpanId] = useState("");

  const load = () => {
    void fetch("/api/observability?limit=180", { cache: "no-store" })
      .then((response) => response.json())
      .then(setPayload)
      .catch(() => setPayload({ ok: false, traces: [], spans: [], events: [], metrics: {}, gateway: { ok: false } }));
  };

  useEffect(() => {
    load();
    const timer = window.setInterval(load, 8000);
    return () => window.clearInterval(timer);
  }, []);

  const traces = payload?.traces || [];
  const spans = payload?.spans || [];
  const events = payload?.events || [];
  const metrics = payload?.metrics || {};
  const gatewayOk = Boolean(payload?.gateway?.ok);
  const needle = query.trim().toLowerCase();

  const filteredTraces = useMemo(() => {
    return traces.filter((trace) => {
      if (activeType !== "all" && traceType(trace) !== activeType) return false;
      if (!needle) return true;
      return [trace.trace_id, trace.session_id, trace.agent_alias, trace.agent_id, trace.source, trace.name, trace.provider, trace.model, trace.status, traceType(trace)]
        .some((value) => String(value || "").toLowerCase().includes(needle));
    });
  }, [activeType, needle, traces]);

  const selectedTrace = useMemo(() => {
    return filteredTraces.find((trace) => trace.id === selectedTraceId) || filteredTraces[0];
  }, [filteredTraces, selectedTraceId]);

  const selectedSpans = useMemo(() => {
    if (!selectedTrace) return [];
    return spans.filter((span) => span.trace_id === selectedTrace.trace_id);
  }, [selectedTrace, spans]);

  const spanTree = useMemo(() => buildSpanTree(selectedSpans), [selectedSpans]);

  const selectedSpan = useMemo(() => {
    const flat = flattenNodes(spanTree);
    return flat.find((span) => span.span_id === selectedSpanId) || flat[0];
  }, [selectedSpanId, spanTree]);

  const selectedEvents = useMemo(() => {
    if (!selectedTrace) return [];
    return events.filter((event) => event.trace_id === selectedTrace.trace_id).slice(0, 10);
  }, [events, selectedTrace]);

  useEffect(() => {
    setSelectedSpanId("");
  }, [selectedTrace?.trace_id]);

  const selectLinkedTrace = (id: string) => {
    setQuery("");
    setActiveType("all");
    setSelectedTraceId(id);
  };

  return (
    <main className="h-[calc(100svh-4rem)] overflow-hidden bg-[#070708] text-zinc-100 lg:min-h-[38rem]">
      <div className="flex h-full w-full min-w-0 flex-col overflow-hidden">
        <header className="shrink-0 border-b border-zinc-800/80 bg-[#0b0b0d] px-4 py-3 lg:px-5">
          <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-sm font-medium text-emerald-300">
                <ListTree className="h-4 w-4" />
                Armorer observability
              </div>
              <p className="mt-1 max-w-3xl truncate text-sm text-zinc-500">
                Local traces for Armorer Agent chat turns plus Armorer-managed install and setup flows.
              </p>
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <HeaderMetric icon={Activity} label="Traces" value={Number(metrics.trace_count || 0)} />
              <HeaderMetric icon={GitBranch} label="Spans" value={Number(metrics.span_count || 0)} />
              <HeaderMetric icon={Clock3} label="P95" value={formatDuration(Number(metrics.p95_latency_ms || 0))} />
              <StatusBadge label={gatewayOk ? "collector online" : "collector offline"} tone={gatewayOk ? "good" : "warn"} />
            </div>
          </div>
          {payload?.message ? (
            <div className="mt-3 rounded-lg border border-amber-400/20 bg-amber-400/10 px-3 py-2 text-sm text-amber-100">{payload.message}</div>
          ) : null}
        </header>

        <section className="grid min-h-0 flex-1 overflow-hidden border-b border-zinc-800/70 bg-[#070708] lg:grid-cols-[19rem_minmax(0,1fr)] xl:grid-cols-[18rem_minmax(28rem,40rem)_minmax(0,1fr)] 2xl:grid-cols-[19rem_minmax(30rem,42rem)_minmax(0,1fr)]">
          <aside className="flex min-h-0 flex-col overflow-hidden border-r border-zinc-800/75 bg-[#09090b]">
            <div className="shrink-0 border-b border-zinc-800/80 p-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-[11px] font-semibold uppercase tracking-[0.22em] text-zinc-500">Trace list</div>
                  <div className="mt-1 text-sm text-zinc-300">{filteredTraces.length} visible</div>
                </div>
                <StatusBadge label={activeType === "all" ? "all" : traceTypeLabel(activeType)} tone="neutral" />
              </div>
              <label className="relative mt-4 block">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search traces..."
                  className="h-10 w-full rounded-lg border border-zinc-800 bg-zinc-950 pl-10 pr-3 text-sm text-zinc-100 outline-none transition placeholder:text-zinc-500 focus:border-emerald-500/50 focus:ring-2 focus:ring-emerald-500/15"
                />
              </label>
              <div className="mt-3 grid grid-cols-2 gap-2">
                {FILTERS.map((filter) => (
                  <button
                    type="button"
                    key={filter.key}
                    onClick={() => setActiveType(filter.key)}
                    title={filter.description}
                    className={`h-9 rounded-lg border px-2.5 text-xs font-medium transition ${
                      activeType === filter.key
                        ? "border-emerald-500/40 bg-emerald-500/12 text-emerald-100"
                        : "border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-100"
                    }`}
                  >
                    {filter.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="scrollbar-soft min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
              {filteredTraces.map((trace) => (
                <TraceListItem
                  key={trace.id}
                  trace={trace}
                  selected={selectedTrace?.id === trace.id}
                  onSelect={() => setSelectedTraceId(trace.id)}
                />
              ))}
              {!filteredTraces.length ? (
                <EmptyState icon={ListTree} title="No traces yet" body="Send an Armorer Agent message, install an app, or apply setup to create a trace." />
              ) : null}
            </div>
          </aside>

          <main className="flex min-h-0 min-w-0 flex-col overflow-hidden bg-[#0b0b0d] shadow-[0_18px_70px_rgba(0,0,0,0.22)]">
            <TraceHeader trace={selectedTrace} spanCount={selectedSpans.length} eventCount={selectedEvents.length} />
            <div className="scrollbar-soft min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-4">
              {selectedTrace ? (
                spanTree.length ? (
                  <div className="max-w-[42rem] space-y-1">
                    {spanTree.map((node) => (
                      <SpanNodeRow
                        key={`${node.span_id}-${node.id}`}
                        node={node}
                        selectedSpanId={selectedSpan?.span_id || ""}
                        onSelect={setSelectedSpanId}
                      />
                    ))}
                  </div>
                ) : selectedEvents.length ? (
                  <FallbackEvents events={selectedEvents} />
                ) : (
                  <EmptyState icon={GitBranch} title="No spans for this trace" body="The trace exists, but no child spans were recorded yet." />
                )
              ) : (
                <EmptyState icon={ListTree} title="No trace selected" body="Choose a trace from the left panel to inspect its timeline." />
              )}
            </div>
          </main>

          <aside className="hidden min-h-0 min-w-0 flex-col overflow-hidden border-l border-zinc-800/75 bg-[#09090b] xl:flex">
            <DetailPane trace={selectedTrace} span={selectedSpan} events={selectedEvents} traces={traces} onSelectTrace={selectLinkedTrace} />
          </aside>
        </section>
      </div>
    </main>
  );
}

function TraceHeader({ trace, spanCount, eventCount }: { trace?: TraceRow; spanCount: number; eventCount: number }) {
  const Icon = typeIcon(traceType(trace || {} as TraceRow));
  return (
    <div className="shrink-0 border-b border-zinc-800/80 bg-[radial-gradient(circle_at_top_right,rgba(16,185,129,0.12),transparent_45%)] p-4">
      {trace ? (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.22em] text-emerald-300/80">
                <Icon className="h-3.5 w-3.5" />
                {traceTypeLabel(traceType(trace))}
              </div>
              <h2 className="mt-2 truncate text-xl font-semibold tracking-tight text-zinc-50">{trace.name || "Observed trace"}</h2>
              <p className="mt-1 break-all text-xs text-zinc-500">{trace.trace_id}</p>
            </div>
            <StatusBadge label={trace.status || "observed"} tone={toneForStatus(trace.status)} />
          </div>
          <div className="mt-4 grid gap-2 sm:grid-cols-2 2xl:grid-cols-4">
            <MiniMetric label="Agent" value={trace.agent_alias || trace.agent_id || "unknown"} />
            <MiniMetric label="Latency" value={formatDuration(trace.latency_ms)} />
            <MiniMetric label="Spans" value={spanCount} />
            <MiniMetric label="Events" value={eventCount} />
          </div>
        </>
      ) : (
        <div className="text-sm text-zinc-400">No trace selected.</div>
      )}
    </div>
  );
}

function DetailPane({
  trace,
  span,
  events,
  traces,
  onSelectTrace,
}: {
  trace?: TraceRow;
  span?: SpanRow;
  events: EventRow[];
  traces: TraceRow[];
  onSelectTrace: (id: string) => void;
}) {
  const target = span || trace;
  const json = target ? JSON.stringify(target, null, 2) : "";
  const linkedJobTraceId = span ? linkedJobTraceIdFromSpan(span) : "";
  const linkedTrace = linkedJobTraceId ? traces.find((row) => row.trace_id === linkedJobTraceId) : undefined;
  const linkedTraceIsSelected = Boolean(linkedJobTraceId && linkedJobTraceId === trace?.trace_id);
  return (
    <>
      <div className="shrink-0 border-b border-zinc-800/80 p-4">
        <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.22em] text-zinc-500">
          <Braces className="h-3.5 w-3.5 text-emerald-300" />
          Node detail
        </div>
        <h3 className="mt-2 truncate text-lg font-semibold text-zinc-50">{span?.name || trace?.name || "Select a node"}</h3>
        <p className="mt-1 text-xs text-zinc-500">{span ? span.span_type || "span" : trace ? traceTypeLabel(traceType(trace)) : "No data"}</p>
      </div>
      <div className="scrollbar-soft min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden p-4">
        {span ? (
          <div className="space-y-4">
            {linkedJobTraceId ? (
              <div className="rounded-2xl border border-emerald-400/25 bg-emerald-400/[0.07] p-3">
                <div className="text-[11px] font-semibold uppercase tracking-[0.2em] text-emerald-200/80">Linked job trace</div>
                <div className="mt-1 break-all font-mono text-xs text-emerald-100">{linkedJobTraceId}</div>
                {linkedTraceIsSelected ? (
                  <div className="mt-3 inline-flex rounded-lg border border-emerald-400/20 bg-emerald-400/[0.06] px-3 py-2 text-xs font-semibold text-emerald-100/75">
                    Viewing full job trace
                  </div>
                ) : linkedTrace ? (
                  <button
                    type="button"
                    onClick={() => onSelectTrace(linkedTrace.id)}
                    className="mt-3 rounded-lg border border-emerald-400/30 bg-emerald-400/10 px-3 py-2 text-xs font-semibold text-emerald-50 transition hover:bg-emerald-400/15"
                  >
                    View full job trace
                  </button>
                ) : (
                  <div className="mt-2 text-xs text-emerald-100/70">Full job trace will appear after the job finishes.</div>
                )}
              </div>
            ) : null}
            <PreviewBlock label="Input" value={span.input} empty="No input captured for this span." renderAs="markdown" />
            <PreviewBlock label="Output" value={span.output} empty="No output captured for this span." renderAs="markdown" />
            <PreviewBlock label="Event summary" value={span.payload} empty="No raw event payload captured." renderAs="markdown" />
            <PreviewBlock label="Metadata" value={span.attributes} empty="No span metadata." renderAs="markdown" />
          </div>
        ) : trace ? (
          <div className="space-y-4">
            <PreviewBlock label="Trace attributes" value={trace.attributes} empty="No trace attributes." renderAs="markdown" />
            <PreviewBlock label="Linked events" value={events} empty="No linked events." renderAs="markdown" />
          </div>
        ) : (
          <EmptyState icon={Braces} title="Nothing selected" body="Select a span in the timeline to see input, output, metadata, and sanitized raw payloads." />
        )}
        {target ? (
          <details className="mt-4 min-w-0 rounded-2xl border border-zinc-800/80 bg-black/25">
            <summary className="cursor-pointer border-b border-zinc-800/80 px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.2em] text-zinc-500 transition hover:text-zinc-300">
              Advanced JSON
            </summary>
            <pre className="scrollbar-soft max-h-80 max-w-full overflow-auto p-3 text-xs leading-5 text-zinc-300">{json}</pre>
          </details>
        ) : null}
      </div>
    </>
  );
}

function linkedJobTraceIdFromSpan(span: SpanRow): string {
  const payload = recordValue(span.payload);
  const direct = String(payload?.job_trace_id || "").trim();
  if (direct) return direct;
  if (String(span.span_type || "").toLowerCase() !== "linked_job") return "";
  const jobId = String(payload?.job_id || "").trim();
  return jobId ? `job:${jobId}` : "";
}

function TraceListItem({ trace, selected, onSelect }: { trace: TraceRow; selected: boolean; onSelect: () => void }) {
  const Icon = typeIcon(traceType(trace));
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`group w-full rounded-2xl border p-3 text-left transition ${
        selected ? "border-emerald-400/35 bg-emerald-400/[0.08]" : "border-zinc-800/80 bg-zinc-950/45 hover:border-zinc-700 hover:bg-zinc-900/45"
      }`}
    >
      <div className="flex items-start gap-3">
        <div className="mt-0.5 rounded-xl border border-zinc-800 bg-zinc-950 p-2 text-emerald-300">
          <Icon className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-zinc-100">{trace.name || traceTypeLabel(traceType(trace))}</div>
          <div className="mt-1 truncate text-xs text-zinc-500">{trace.agent_alias || trace.agent_id || "unknown"} · {formatAge(trace.created_at || trace.started_at)}</div>
          <div className="mt-3 flex flex-wrap gap-2">
            <StatusBadge label={trace.status || "observed"} tone={toneForStatus(trace.status)} />
            <span className="rounded-full border border-zinc-800 bg-zinc-950 px-2.5 py-1 text-xs text-zinc-500">{formatDuration(trace.latency_ms)}</span>
          </div>
        </div>
      </div>
    </button>
  );
}

function SpanNodeRow({ node, selectedSpanId, onSelect, depth = 0 }: { node: SpanNode; selectedSpanId: string; onSelect: (id: string) => void; depth?: number }) {
  const Icon = spanIcon(node.span_type);
  const selected = node.span_id === selectedSpanId;
  const statusTone = toneForStatus(node.status);
  return (
    <div>
      <button
        type="button"
        onClick={() => onSelect(node.span_id)}
        className={`group grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 rounded-xl border px-3 py-2 text-left transition ${
          selected ? "border-emerald-400/35 bg-emerald-400/[0.08]" : "border-zinc-800/70 bg-zinc-950/35 hover:border-zinc-700 hover:bg-zinc-900/50"
        }`}
        style={{ marginLeft: `${Math.min(depth * 18, 108)}px` }}
      >
        <span className={`rounded-lg border p-1.5 ${statusTone === "danger" ? "border-rose-400/30 text-rose-200" : "border-emerald-400/20 text-emerald-200"}`}>
          <Icon className="h-3.5 w-3.5" />
        </span>
        <span className="min-w-0">
          <span className="block truncate text-sm font-semibold text-zinc-100">{node.name || node.span_type || "span"}</span>
          <span className="mt-0.5 block truncate text-xs text-zinc-500">{node.span_type || "event"} · {node.source || "armorer"}</span>
        </span>
        <span className="flex items-center gap-2 text-xs text-zinc-500">
          <span>{formatDuration(node.latency_ms)}</span>
          {node.status === "success" ? <CheckCircle2 className="h-3.5 w-3.5 text-emerald-300" /> : node.status === "error" ? <XCircle className="h-3.5 w-3.5 text-rose-300" /> : null}
        </span>
      </button>
      {node.children.length ? (
        <div className="mt-1 space-y-1 border-l border-zinc-800/70 pl-2" style={{ marginLeft: `${Math.min(depth * 18 + 14, 122)}px` }}>
          {node.children.map((child) => (
            <SpanNodeRow key={`${child.span_id}-${child.id}`} node={child} selectedSpanId={selectedSpanId} onSelect={onSelect} depth={depth + 1} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function FallbackEvents({ events }: { events: EventRow[] }) {
  return (
    <div className="space-y-2">
      {events.map((event) => (
        <div key={event.id} className="rounded-xl border border-zinc-800/80 bg-zinc-950/55 p-3">
          <div className="line-clamp-2 text-sm font-medium text-zinc-100">{stripAnsi(event.message || event.event_type || "runtime event")}</div>
          <div className="mt-1 text-xs text-zinc-500">{event.event_type || "event"}{event.subtype ? `/${event.subtype}` : ""} · {formatAge(event.ts)}</div>
        </div>
      ))}
    </div>
  );
}

function PreviewBlock({ label, value, empty, renderAs = "plain" }: { label: string; value: unknown; empty: string; renderAs?: "plain" | "markdown" }) {
  const summary = summarizeValue(value);
  return (
    <div className="min-w-0 rounded-2xl border border-zinc-800/80 bg-zinc-950/45">
      <div className="border-b border-zinc-800/80 px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.2em] text-zinc-500">{label}</div>
      <div className="scrollbar-soft max-h-56 overflow-auto p-3 text-sm leading-6 text-zinc-300">
        {summary ? (
          renderAs === "markdown" ? <MarkdownPreview text={summary} /> : <pre className="max-w-full whitespace-pre-wrap break-words font-sans">{summary}</pre>
        ) : <span className="text-zinc-500">{empty}</span>}
      </div>
    </div>
  );
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function summarizeArrayValue(value: unknown[]): string {
  if (!value.length) return "";
  const rows = value.slice(0, 12).map((entry, index) => {
    const record = recordValue(entry);
    if (!record) return `- ${String(entry)}`;
    const title = String(record.name || record.event_type || record.type || record.subtype || `Item ${index + 1}`);
    const message = typeof record.message === "string" ? ` — ${stripAnsi(record.message)}` : "";
    const status = String(record.status || record.severity || "").trim();
    return `- **${title}**${status ? ` (${status})` : ""}${message}`;
  });
  if (value.length > rows.length) rows.push(`- _${value.length - rows.length} more item(s) hidden_`);
  return rows.join("\n");
}

function summarizeRecordValue(record: Record<string, unknown>): string {
  if (record.truncated && typeof record.preview === "string") {
    const parsed = parseMaybeJsonText(record.preview);
    const lines = [
      "- **Payload:** truncated for display",
      record.bytes !== undefined ? `- **Original size:** ${Number(record.bytes).toLocaleString()} bytes` : "",
    ].filter(Boolean);
    if (parsed.ok) {
      lines.push("", "#### Preview", summarizeStructuredValue(parsed.value));
    } else {
      lines.push("", "_Open Advanced JSON for the raw truncated preview._");
    }
    return lines.join("\n");
  }
  const entries = Object.entries(record)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .slice(0, 18);
  if (!entries.length) return "";
  return entries.map(([key, value]) => {
    const label = humanizeKey(key);
    if (typeof value === "string") return `- **${label}:** ${stripAnsi(value)}`;
    if (typeof value === "number" || typeof value === "boolean") return `- **${label}:** ${String(value)}`;
    if (Array.isArray(value)) return `- **${label}:** ${value.length} item(s)`;
    return `- **${label}:**\n${fencedJson(value)}`;
  }).join("\n");
}

function summarizeFlueEvent(event: Record<string, unknown>): string {
  const type = String(event.type || event.event || event.name || event.kind || "event");
  const title = event.armorer_label ? String(event.armorer_label) : humanizeKey(type);
  const lines: string[] = [`### ${title}`];

  const toolName = String(event.toolName || event.tool_name || "").trim();
  const toolCallId = String(event.toolCallId || event.tool_call_id || "").trim();
  if (toolName) lines.push(`- **Tool:** \`${toolName}\``);
  if (toolCallId) lines.push(`- **Call ID:** \`${toolCallId}\``);
  if (event.isError === true) lines.push("- **Status:** error");
  else if (event.isError === false) lines.push("- **Status:** ok");

  const operation = String(event.operationKind || "").trim();
  const runId = String(event.runId || "").trim();
  const model = String(event.model || "").trim();
  const stopReason = String(event.stopReason || event.stop_reason || "").trim();
  const durationMs = Number(event.durationMs || event.duration_ms || 0);
  if (operation) lines.push(`- **Operation:** ${operation}`);
  if (runId) lines.push(`- **Run:** \`${runId}\``);
  if (model) lines.push(`- **Model:** \`${model}\``);
  if (stopReason) lines.push(`- **Stop reason:** ${humanizeKey(stopReason)}`);
  if (Number.isFinite(durationMs) && durationMs > 0) lines.push(`- **Duration:** ${formatDuration(durationMs)}`);

  const count = Number(event.event_count || 0);
  if (count > 0) lines.push(`- **Compacted events:** ${count}`);

  const error = event.error || event.exception || event.failure;
  if (error) {
    lines.push("", "#### Error", summarizeUnknownInline(error));
  }
  if (event.text || event.preview) {
    lines.push("", summarizeStringValue(String(event.preview || event.text)));
  }
  if (event.input_text) {
    lines.push("", "#### Input", summarizeStringValue(String(event.input_text)));
  } else if (event.args !== undefined) {
    lines.push("", "#### Arguments", summarizeStructuredValue(event.args));
  }
  if (event.output_text) {
    lines.push("", "#### Output", summarizeStringValue(String(event.output_text)));
  } else if (event.result !== undefined) {
    lines.push("", "#### Result", summarizeStructuredValue(event.result));
  }

  const usage = recordValue(event.usage);
  if (usage) {
    lines.push("", "#### Usage");
    for (const [key, value] of Object.entries(usage).slice(0, 10)) {
      if (value !== undefined && value !== null && typeof value !== "object") lines.push(`- **${humanizeKey(key)}:** ${String(value)}`);
    }
    const cost = recordValue(usage.cost);
    if (cost?.total !== undefined) lines.push(`- **Cost:** $${Number(cost.total).toFixed(6)}`);
  }

  if (lines.length <= 1) return summarizeRecordValue(event);
  return lines.join("\n");
}

function summarizeStringValue(value: string): string {
  const stripped = stripAnsi(value);
  const parsed = parseMaybeJsonText(stripped);
  if (parsed.ok) return summarizeStructuredValue(parsed.value);
  return stripped;
}

function parseMaybeJsonText(value: string): { ok: true; value: unknown } | { ok: false } {
  let trimmed = value.trim();
  const fence = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i);
  if (fence) trimmed = fence[1].trim();
  if (!/^[\[{]/.test(trimmed)) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

function summarizeStructuredValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "_Empty_";
  if (typeof value === "string") return summarizeStringValue(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return summarizeArrayValue(value);
  const record = recordValue(value);
  if (!record) return String(value);

  const jobs = Array.isArray(record.jobs) ? record.jobs : Array.isArray(record.preview) ? record.preview : Array.isArray(recordValue(record.preview)?.jobs) ? recordValue(record.preview)?.jobs as unknown[] : null;
  const lines: string[] = [];
  for (const key of ["ok", "status", "message", "truncated", "provider", "model"]) {
    if (record[key] !== undefined && record[key] !== null && typeof record[key] !== "object") {
      lines.push(`- **${humanizeKey(key)}:** ${String(record[key])}`);
    }
  }
  if (jobs?.length) {
    lines.push("", "#### Jobs");
    for (const entry of jobs.slice(0, 8)) {
      const job = recordValue(entry);
      if (!job) continue;
      const id = String(job.job_id || job.id || "").slice(0, 8);
      const type = String(job.type || "job");
      const status = String(job.status || "unknown");
      const phase = String(job.phase || "").trim();
      const message = String(job.message || "").trim();
      lines.push(`- \`${id || "unknown"}\` — **${type}** — ${status}${phase ? ` / ${phase}` : ""}${message ? ` — ${message}` : ""}`);
    }
    if (jobs.length > 8) lines.push(`- _${jobs.length - 8} more job(s) hidden_`);
  }

  const usage = recordValue(record.usage);
  if (usage) {
    lines.push("", "#### Usage");
    for (const [key, entry] of Object.entries(usage).slice(0, 10)) {
      if (entry !== undefined && entry !== null && typeof entry !== "object") lines.push(`- **${humanizeKey(key)}:** ${String(entry)}`);
    }
  }

  if (lines.length) return lines.join("\n");
  return summarizeRecordValue(record);
}

function summarizeUnknownInline(value: unknown): string {
  if (typeof value === "string") return summarizeStringValue(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return summarizeStructuredValue(value);
}

function humanizeKey(value: string): string {
  return value
    .replace(/[_-]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^./, (char) => char.toUpperCase());
}

function fencedJson(value: unknown): string {
  return `\`\`\`json\n${JSON.stringify(value ?? {}, null, 2)}\n\`\`\``;
}

type MarkdownBlock =
  | { type: "heading"; level: number; text: string }
  | { type: "paragraph"; text: string }
  | { type: "quote"; text: string }
  | { type: "code"; language: string; text: string }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "table"; headers: string[]; rows: string[][] };

function isMarkdownBoundary(line: string): boolean {
  return /^#{1,4}\s+/.test(line)
    || /^```/.test(line.trim())
    || /^>\s?/.test(line)
    || /^\s*[-*]\s+/.test(line)
    || /^\s*\d+[.)]\s+/.test(line)
    || isTableStart(line);
}

function splitTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
}

function isTableStart(line: string, nextLine = ""): boolean {
  return line.includes("|") && /^:?-{3,}:?$/.test(splitTableRow(nextLine)[0] || "") && splitTableRow(nextLine).every((cell) => /^:?-{3,}:?$/.test(cell));
}

function parseMarkdownBlocks(raw: string): MarkdownBlock[] {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] || "";
    const trimmed = line.trim();
    if (!trimmed) {
      index += 1;
      continue;
    }

    const fence = trimmed.match(/^```([\w.-]*)\s*$/);
    if (fence) {
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !/^```\s*$/.test((lines[index] || "").trim())) {
        code.push(lines[index] || "");
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({ type: "code", language: fence[1] || "", text: code.join("\n") });
      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2].trim() });
      index += 1;
      continue;
    }

    if (isTableStart(line, lines[index + 1] || "")) {
      const headers = splitTableRow(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && (lines[index] || "").includes("|") && (lines[index] || "").trim()) {
        rows.push(splitTableRow(lines[index] || ""));
        index += 1;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quote: string[] = [];
      while (index < lines.length && /^>\s?/.test(lines[index] || "")) {
        quote.push((lines[index] || "").replace(/^>\s?/, ""));
        index += 1;
      }
      blocks.push({ type: "quote", text: quote.join("\n").trim() });
      continue;
    }

    const unordered = line.match(/^\s*[-*]\s+(.+)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (unordered || ordered) {
      const items: string[] = [];
      const orderedList = Boolean(ordered);
      const pattern = orderedList ? /^\s*\d+[.)]\s+(.+)$/ : /^\s*[-*]\s+(.+)$/;
      while (index < lines.length) {
        const match = (lines[index] || "").match(pattern);
        if (!match) break;
        items.push(match[1].trim());
        index += 1;
      }
      blocks.push({ type: "list", ordered: orderedList, items });
      continue;
    }

    const paragraph: string[] = [line.trim()];
    index += 1;
    while (index < lines.length && (lines[index] || "").trim() && !isMarkdownBoundary(lines[index] || "")) {
      paragraph.push((lines[index] || "").trim());
      index += 1;
    }
    blocks.push({ type: "paragraph", text: paragraph.join("\n") });
  }

  return blocks.length ? blocks : [{ type: "paragraph", text: raw }];
}

function safeHref(url: string): string {
  const trimmed = url.trim();
  if (/^(https?:|mailto:)/i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
  return "#";
}

function renderInlineMarkdown(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(`[^`]+`|\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*|__[^_]+__|\*[^*\n]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  const pushText = (value: string, key: string) => {
    const parts = value.split("\n");
    parts.forEach((part, partIndex) => {
      if (part) nodes.push(part);
      if (partIndex < parts.length - 1) nodes.push(<br key={`${key}-br-${partIndex}`} />);
    });
  };

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) pushText(text.slice(lastIndex, match.index), `${keyPrefix}-text-${lastIndex}`);
    const token = match[0];
    const key = `${keyPrefix}-${match.index}`;
    if (token.startsWith("`")) {
      nodes.push(<code key={key} className="rounded-md bg-black/45 px-1.5 py-0.5 font-mono text-[0.92em] text-emerald-200">{token.slice(1, -1)}</code>);
    } else if (token.startsWith("[")) {
      const link = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (link) {
        const href = safeHref(link[2]);
        nodes.push(<a key={key} href={href} target={href.startsWith("http") ? "_blank" : undefined} rel="noreferrer" className="font-medium text-emerald-200 underline underline-offset-4 hover:text-emerald-100">{link[1]}</a>);
      }
    } else if (token.startsWith("**") || token.startsWith("__")) {
      nodes.push(<strong key={key} className="font-semibold text-zinc-50">{token.slice(2, -2)}</strong>);
    } else {
      nodes.push(<em key={key} className="text-zinc-200">{token.slice(1, -1)}</em>);
    }
    lastIndex = pattern.lastIndex;
  }
  if (lastIndex < text.length) pushText(text.slice(lastIndex), `${keyPrefix}-text-end`);
  return nodes;
}

function MarkdownPreview({ text }: { text: string }) {
  const blocks = parseMarkdownBlocks(text);
  return (
    <div className="space-y-3 break-words leading-6 text-zinc-200">
      {blocks.map((block, index) => {
        const key = `detail-md-${index}`;
        if (block.type === "heading") {
          const size = block.level <= 2 ? "text-base" : "text-sm";
          return <div key={key} className={`${size} font-semibold tracking-tight text-white`}>{renderInlineMarkdown(block.text, key)}</div>;
        }
        if (block.type === "paragraph") return <p key={key}>{renderInlineMarkdown(block.text, key)}</p>;
        if (block.type === "quote") return <blockquote key={key} className="border-l-2 border-emerald-500/45 pl-4 italic text-zinc-300">{renderInlineMarkdown(block.text, key)}</blockquote>;
        if (block.type === "code") {
          return (
            <pre key={key} className="scrollbar-soft max-w-full overflow-x-auto rounded-xl border border-zinc-800 bg-black/35 p-3 text-xs leading-6 text-zinc-100">
              {block.language ? <div className="mb-2 text-[10px] uppercase tracking-[0.18em] text-zinc-500">{block.language}</div> : null}
              <code>{block.text}</code>
            </pre>
          );
        }
        if (block.type === "list") {
          const ListTag = block.ordered ? "ol" : "ul";
          return (
            <ListTag key={key} className={`space-y-1 pl-5 ${block.ordered ? "list-decimal" : "list-disc"}`}>
              {block.items.map((item, itemIndex) => <li key={`${key}-${itemIndex}`}>{renderInlineMarkdown(item, `${key}-${itemIndex}`)}</li>)}
            </ListTag>
          );
        }
        return (
          <div key={key} className="scrollbar-soft max-w-full overflow-x-auto rounded-xl border border-zinc-800/70">
            <table className="w-full min-w-[22rem] text-left text-xs">
              <thead className="bg-black/35 text-zinc-400">
                <tr>{block.headers.map((header, headerIndex) => <th key={`${key}-h-${headerIndex}`} className="border-b border-zinc-800/70 px-3 py-2 font-semibold">{renderInlineMarkdown(header, `${key}-h-${headerIndex}`)}</th>)}</tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  <tr key={`${key}-r-${rowIndex}`} className="border-t border-zinc-800/60">
                    {block.headers.map((_, cellIndex) => <td key={`${key}-r-${rowIndex}-${cellIndex}`} className="px-3 py-2 align-top">{renderInlineMarkdown(row[cellIndex] || "", `${key}-r-${rowIndex}-${cellIndex}`)}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })}
    </div>
  );
}

function MiniMetric({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="rounded-xl border border-zinc-800/80 bg-zinc-950/45 p-3">
      <div className="text-[11px] font-semibold uppercase tracking-[0.18em] text-zinc-500">{label}</div>
      <div className="mt-2 truncate text-sm font-semibold text-zinc-100">{value}</div>
    </div>
  );
}

function HeaderMetric({ icon: Icon, label, value }: { icon: typeof Activity; label: string; value: string | number }) {
  return (
    <div className="inline-flex h-10 items-center gap-3 rounded-lg border border-zinc-800 bg-zinc-950/65 px-3">
      <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.16em] text-zinc-500">
        <Icon className="h-3.5 w-3.5 text-emerald-300" />
        {label}
      </div>
      <div className="text-sm font-semibold tracking-tight text-zinc-100">{value}</div>
    </div>
  );
}

function buildSpanTree(spans: SpanRow[]): SpanNode[] {
  const nodes = spans.map((span) => ({ ...span, children: [] as SpanNode[] }));
  const byId = new Map(nodes.map((node) => [node.span_id, node]));
  const roots: SpanNode[] = [];
  for (const node of nodes) {
    const parent = node.parent_span_id ? byId.get(node.parent_span_id) : null;
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  const sortNodes = (items: SpanNode[]) => {
    items.sort((left, right) => Number(left.started_at || left.created_at || 0) - Number(right.started_at || right.created_at || 0));
    items.forEach((item) => sortNodes(item.children));
  };
  sortNodes(roots);
  return roots;
}

function flattenNodes(nodes: SpanNode[]): SpanNode[] {
  return nodes.flatMap((node) => [node, ...flattenNodes(node.children)]);
}
