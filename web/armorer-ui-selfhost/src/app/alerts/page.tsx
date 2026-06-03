"use client";

import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  BellRing,
  CheckCircle2,
  Clock3,
  Radar,
  ShieldAlert,
  Siren,
  Sparkles,
  Waypoints,
} from "lucide-react";
import { writeSeenAlertsTimestamp, writeSeenRecoveryAlertsTimestamp } from "@/lib/alert-state";
import { authorizedFetch } from "@/lib/authed-fetch";
import { loadInitialUiToken } from "@/lib/ui-token";

type AlertItem = {
  id: string;
  ts: number;
  agent: string;
  source: string;
  source_family: string;
  severity: string;
  confidence: number;
  flags: string[];
  primary_flag?: string;
  reasons?: string[];
  status: string;
  input_preview: string;
  output_preview: string;
  incident_marker?: string;
  scan_id?: string;
};

type AlertsPayload = {
  ok?: boolean;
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

const SEVERITY_STYLES: Record<
  string,
  {
    badge: string;
    border: string;
    glow: string;
    text: string;
    pill: string;
  }
> = {
  critical: {
    badge: "bg-red-500/15 text-red-100 border-red-500/30",
    border: "border-red-500/25",
    glow: "from-red-500/18 via-red-500/8 to-transparent",
    text: "text-red-200",
    pill: "bg-red-500/12 text-red-200",
  },
  high: {
    badge: "bg-amber-500/15 text-amber-100 border-amber-500/30",
    border: "border-amber-500/25",
    glow: "from-amber-500/18 via-amber-500/8 to-transparent",
    text: "text-amber-200",
    pill: "bg-amber-500/12 text-amber-200",
  },
  medium: {
    badge: "bg-yellow-500/12 text-yellow-100 border-yellow-500/25",
    border: "border-yellow-500/20",
    glow: "from-yellow-500/15 via-yellow-500/8 to-transparent",
    text: "text-yellow-200",
    pill: "bg-yellow-500/12 text-yellow-200",
  },
  low: {
    badge: "bg-sky-500/12 text-sky-100 border-sky-500/25",
    border: "border-sky-500/20",
    glow: "from-sky-500/15 via-sky-500/8 to-transparent",
    text: "text-sky-200",
    pill: "bg-sky-500/12 text-sky-200",
  },
};

function severityKey(value: string | undefined): string {
  return String(value || "low").trim().toLowerCase();
}

function severityStyle(value: string | undefined) {
  return SEVERITY_STYLES[severityKey(value)] || SEVERITY_STYLES.low;
}

function formatWhen(ts?: number) {
  if (!ts) return "No recent alerts";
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
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function confidenceLabel(value: number) {
  if (value >= 0.9) return "Very high";
  if (value >= 0.75) return "High";
  if (value >= 0.5) return "Moderate";
  return "Low";
}

function trimPreview(value: string, max = 220) {
  const text = String(value || "").trim();
  if (!text) return "No preview captured.";
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function panelClass(extra = "") {
  return `rounded-xl border border-zinc-800/80 bg-zinc-950/45 shadow-[0_12px_36px_rgba(0,0,0,0.18)] ${extra}`;
}

function StatCard({
  label,
  value,
  detail,
  icon: Icon,
  tone = "neutral",
}: {
  label: string;
  value: string;
  detail: string;
  icon: React.ComponentType<{ className?: string }>;
  tone?: "neutral" | "good" | "warn";
}) {
  const toneClass =
    tone === "good"
      ? "border-emerald-500/20 bg-emerald-500/8"
      : tone === "warn"
        ? "border-amber-500/20 bg-amber-500/8"
        : "border-zinc-800/80 bg-zinc-900/60";
  return (
    <div className={`rounded-[24px] border p-5 ${toneClass}`}>
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">{label}</div>
          <div className="mt-4 text-2xl font-semibold tracking-tight text-zinc-50">{value}</div>
          <p className="mt-2 text-sm leading-7 text-zinc-400">{detail}</p>
        </div>
        <div className="rounded-2xl border border-white/10 bg-white/5 p-3">
          <Icon className="h-4 w-4 text-zinc-200" />
        </div>
      </div>
    </div>
  );
}

export default function AlertsPage() {
  const [alerts, setAlerts] = useState<AlertsPayload | null>(null);
  const [activeTab, setActiveTab] = useState<"guard" | "recovery">("guard");
  const [sort, setSort] = useState<"criticality" | "time">("criticality");
  const [feedback, setFeedback] = useState<Record<string, string>>({});
  const [token, setToken] = useState("");

  useEffect(() => {
    loadInitialUiToken().then(setToken).catch(() => setToken(""));
  }, []);

  useEffect(() => {
    const path = activeTab === "recovery" ? "/api/alerts/recovery" : `/api/alerts?sort=${encodeURIComponent(sort)}`;
    authorizedFetch(path, { cache: "no-store" }, { token, onTokenChange: setToken })
      .then((r) => r.json())
      .then((payload) => {
        setAlerts(payload);
        if (activeTab === "recovery") writeSeenRecoveryAlertsTimestamp(payload?.latest_alert_at);
        else writeSeenAlertsTimestamp(payload?.latest_alert_at);
      })
      .catch(() => setAlerts(null));
  }, [activeTab, sort, token]);

  const items = alerts?.items || [];

  const metrics = useMemo(() => {
    const critical = items.filter((item) => severityKey(item.severity) === "critical").length;
    const high = items.filter((item) => severityKey(item.severity) === "high").length;
    const contained = items.filter((item) => String(item.status || "").toLowerCase() !== "open").length;
    const avgConfidence = items.length
      ? Math.round((items.reduce((sum, item) => sum + Number(item.confidence || 0), 0) / items.length) * 100)
      : 0;
    return { critical, high, contained, avgConfidence };
  }, [items]);

  const heroAlert = items[0] || null;

  const sendFeedback = async (item: AlertItem, label: string, desiredAction: string) => {
    setFeedback((current) => ({ ...current, [item.id]: "Recording feedback..." }));
    try {
      const res = await authorizedFetch("/api/alerts/guard-feedback", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          label,
          desired_action: desiredAction,
          scan_id: item.scan_id || item.incident_marker || "",
          sanitized_excerpt: item.input_preview || item.output_preview || "",
          reason: item.primary_flag || item.flags?.[0] || "",
        }),
      }, { token, onTokenChange: setToken });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok || payload.ok === false) throw new Error(payload.message || "Could not record feedback.");
      setFeedback((current) => ({ ...current, [item.id]: "Feedback recorded locally." }));
    } catch (error) {
      setFeedback((current) => ({ ...current, [item.id]: error instanceof Error ? error.message : "Could not record feedback." }));
    }
  };

  return (
    <div className="space-y-6">
      <section className="relative overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950/55 p-6">
        <div className="absolute inset-y-0 left-0 w-1 bg-rose-400/70" />
        <div className="relative grid gap-8 xl:grid-cols-[1.5fr_0.9fr]">
          <div className="pl-2">
            <div className="mb-4 flex flex-wrap gap-2">
              <span className={`rounded-full border px-3 py-1 text-xs font-medium ${alerts?.alerting_enabled ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200" : "border-zinc-700 bg-zinc-900/80 text-zinc-300"}`}>
                {alerts?.alerting_enabled ? "Alerting enabled" : "Alerting muted"}
              </span>
              <span className={`rounded-full border px-3 py-1 text-xs font-medium ${alerts?.proactive_security_enabled ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200" : "border-zinc-700 bg-zinc-900/80 text-zinc-300"}`}>
                {alerts?.proactive_security_enabled ? "Proactive protection on" : "Proactive protection off"}
              </span>
              <span className="rounded-full border border-red-500/25 bg-red-500/10 px-3 py-1 text-xs font-medium text-red-100">
                {metrics.critical} critical events
              </span>
            </div>
            <h1 className="text-3xl font-semibold tracking-tight text-zinc-50 sm:text-4xl">Security events</h1>
            <p className="mt-4 max-w-3xl text-[15px] leading-8 text-zinc-300">
              Review the most important incidents first, see where Armorer intervened, and follow alerts from detection to disposition.
            </p>
            <div className="mt-5 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setActiveTab("guard")}
                className={`rounded-lg border px-3 py-2 text-sm font-medium transition ${activeTab === "guard" ? "border-red-500/30 bg-red-500/10 text-red-100" : "border-zinc-800 bg-zinc-900/70 text-zinc-300 hover:border-zinc-700"}`}
              >
                Guard
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("recovery")}
                className={`rounded-lg border px-3 py-2 text-sm font-medium transition ${activeTab === "recovery" ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-100" : "border-zinc-800 bg-zinc-900/70 text-zinc-300 hover:border-zinc-700"}`}
              >
                Recovery
              </button>
            </div>
            <div className="mt-6 grid gap-3 md:grid-cols-2 xl:grid-cols-4">
              <StatCard
                label="Open incidents"
                value={String(alerts?.recent_alert_count ?? 0)}
                detail={alerts?.latest_alert_at ? `Latest signal ${relativeWhen(alerts.latest_alert_at)}` : "No recent detections"}
                icon={Siren}
                tone={(alerts?.recent_alert_count || 0) > 0 ? "warn" : "good"}
              />
              <StatCard
                label="Critical"
                value={String(metrics.critical)}
                detail={metrics.critical ? "High-risk prompts or exfiltration attempts detected." : "No critical detections in view."}
                icon={ShieldAlert}
                tone={metrics.critical ? "warn" : "good"}
              />
              <StatCard
                label="Contained"
                value={String(metrics.contained)}
                detail="Alerts already handled or moved out of the open queue."
                icon={CheckCircle2}
                tone={metrics.contained ? "good" : "neutral"}
              />
              <StatCard
                label="Avg confidence"
                value={`${metrics.avgConfidence}%`}
                detail="Detection confidence across the loaded alert set."
                icon={Radar}
                tone={metrics.avgConfidence >= 70 ? "good" : "neutral"}
              />
            </div>
          </div>

          <div className={`${panelClass("p-5")} relative`}>
            <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Featured incident</div>
            {heroAlert ? (
              <div className="mt-5 space-y-4">
                <div className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-medium ${severityStyle(heroAlert.severity).badge}`}>
                  <AlertTriangle className="h-3.5 w-3.5" />
                  {heroAlert.severity}
                </div>
                <div className="text-2xl font-semibold tracking-tight text-zinc-50">
                  {heroAlert.primary_flag || heroAlert.flags[0] || "Suspicious behavior"}
                </div>
                <p className="text-sm leading-7 text-zinc-400">
                  {heroAlert.agent || "unknown agent"} via {heroAlert.source_family || heroAlert.source || "runtime"} • {relativeWhen(heroAlert.ts)}
                </p>
                <div className="rounded-[22px] border border-white/10 bg-white/[0.03] p-4">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-xs uppercase tracking-[0.22em] text-zinc-500">Confidence</span>
                    <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${severityStyle(heroAlert.severity).pill}`}>
                      {confidenceLabel(heroAlert.confidence)} • {(heroAlert.confidence * 100).toFixed(0)}%
                    </span>
                  </div>
                  <p className="mt-3 text-sm leading-7 text-zinc-300">{trimPreview(heroAlert.input_preview, 180)}</p>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="rounded-[20px] border border-zinc-800/90 bg-zinc-950/70 p-4">
                    <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Disposition</div>
                    <div className="mt-3 text-base font-medium text-zinc-100">{heroAlert.status || "open"}</div>
                  </div>
                  <div className="rounded-[20px] border border-zinc-800/90 bg-zinc-950/70 p-4">
                    <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Latest event</div>
                    <div className="mt-3 text-base font-medium text-zinc-100">{formatWhen(heroAlert.ts)}</div>
                  </div>
                </div>
              </div>
            ) : (
              <div className="mt-6 rounded-xl border border-dashed border-zinc-800 bg-zinc-950/40 p-6">
                <div className="text-lg font-medium text-zinc-100">No incidents loaded yet</div>
                <p className="mt-2 text-sm leading-7 text-zinc-400">
                  Once alerts exist, this panel will spotlight the strongest detection.
                </p>
              </div>
            )}
          </div>
        </div>
      </section>

      <section className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Queue view</div>
          <h2 className="mt-2 text-2xl font-semibold tracking-tight text-zinc-50">{activeTab === "recovery" ? "Recovery stream" : "Incident stream"}</h2>
          <p className="mt-1 text-sm leading-7 text-zinc-400">
            Sorted for either operator urgency or clean chronological playback.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            className={`rounded-full border px-4 py-2 text-sm font-medium transition ${
              sort === "criticality"
                ? "border-red-500/30 bg-red-500/10 text-red-100"
                : "border-zinc-800 bg-zinc-900/60 text-zinc-300 hover:border-zinc-700"
            }`}
            onClick={() => setSort("criticality")}
          >
            Highest risk first
          </button>
          <button
            className={`rounded-full border px-4 py-2 text-sm font-medium transition ${
              sort === "time"
                ? "border-amber-500/30 bg-amber-500/10 text-amber-100"
                : "border-zinc-800 bg-zinc-900/60 text-zinc-300 hover:border-zinc-700"
            }`}
            onClick={() => setSort("time")}
          >
            Latest first
          </button>
        </div>
      </section>

      <section className="grid gap-5">
        {items.map((item, index) => {
          const style = severityStyle(item.severity);
          const reasons = item.reasons || [];
          return (
            <article
              key={item.id}
              className={`${panelClass("overflow-hidden")} relative border ${style.border}`}
            >
              <div className={`absolute inset-x-0 top-0 h-24 bg-gradient-to-r ${style.glow}`} />
              <div className="relative grid gap-6 p-6 xl:grid-cols-[1.1fr_1.4fr_1fr]">
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`rounded-full border px-3 py-1 text-xs font-medium ${style.badge}`}>{item.severity}</span>
                    <span className="rounded-full border border-zinc-700 bg-zinc-900/80 px-3 py-1 text-xs text-zinc-300">
                      {item.status || "open"}
                    </span>
                    <span className="rounded-full border border-zinc-700 bg-zinc-900/80 px-3 py-1 text-xs text-zinc-300">
                      #{String(index + 1).padStart(2, "0")}
                    </span>
                  </div>
                  <div>
                    <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Incident label</div>
                    <div className="mt-2 text-2xl font-semibold tracking-tight text-zinc-50">
                      {item.primary_flag || item.flags[0] || "Suspicious behavior"}
                    </div>
                    <p className="mt-3 text-sm leading-7 text-zinc-400">
                      {item.agent || "unknown agent"} • {item.source_family || item.source || "runtime"} • {formatWhen(item.ts)}
                    </p>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="rounded-[20px] border border-zinc-800/90 bg-zinc-950/60 p-4">
                      <div className="flex items-center gap-2 text-[11px] uppercase tracking-[0.22em] text-zinc-500">
                        <Sparkles className="h-3.5 w-3.5" />
                        Confidence
                      </div>
                      <div className={`mt-3 text-lg font-semibold ${style.text}`}>{(item.confidence * 100).toFixed(0)}%</div>
                      <div className="mt-1 text-sm text-zinc-400">{confidenceLabel(item.confidence)}</div>
                    </div>
                    <div className="rounded-[20px] border border-zinc-800/90 bg-zinc-950/60 p-4">
                      <div className="flex items-center gap-2 text-[11px] uppercase tracking-[0.22em] text-zinc-500">
                        <Clock3 className="h-3.5 w-3.5" />
                        Time
                      </div>
                      <div className="mt-3 text-lg font-semibold text-zinc-100">{relativeWhen(item.ts)}</div>
                      <div className="mt-1 text-sm text-zinc-400">{new Date(item.ts * 1000).toLocaleTimeString()}</div>
                    </div>
                  </div>
                </div>

                <div className="grid gap-4">
                  <div className="rounded-[24px] border border-zinc-800/90 bg-zinc-950/55 p-5">
                    <div className="flex items-center gap-2 text-[11px] uppercase tracking-[0.22em] text-zinc-500">
                      <Waypoints className="h-3.5 w-3.5" />
                      What Armorer observed
                    </div>
                    <p className="mt-4 whitespace-pre-wrap text-sm leading-7 text-zinc-200">{trimPreview(item.input_preview, 420)}</p>
                  </div>
                  <div className="rounded-[24px] border border-zinc-800/90 bg-zinc-950/55 p-5">
                    <div className="flex items-center gap-2 text-[11px] uppercase tracking-[0.22em] text-zinc-500">
                      <BellRing className="h-3.5 w-3.5" />
                      Runtime response
                    </div>
                    <p className="mt-4 whitespace-pre-wrap text-sm leading-7 text-zinc-300">{trimPreview(item.output_preview, 420)}</p>
                  </div>
                </div>

                <div className="space-y-4">
                  <div className="rounded-[24px] border border-zinc-800/90 bg-zinc-950/60 p-5">
                    <div className="text-[11px] uppercase tracking-[0.22em] text-zinc-500">Signals</div>
                    <div className="mt-4 flex flex-wrap gap-2">
                      {(item.flags || []).length ? (
                        item.flags.map((flag) => (
                          <span
                            key={`${item.id}-${flag}`}
                            className={`rounded-full px-3 py-1 text-xs font-medium ${style.pill}`}
                          >
                            {flag}
                          </span>
                        ))
                      ) : (
                        <span className="rounded-full border border-zinc-700 bg-zinc-900 px-3 py-1 text-xs text-zinc-300">
                          Suspicious behavior
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="rounded-[24px] border border-zinc-800/90 bg-zinc-950/60 p-5">
                    <div className="text-[11px] uppercase tracking-[0.22em] text-zinc-500">Reasoning notes</div>
                    <div className="mt-4 space-y-3">
                      {reasons.length ? (
                        reasons.map((reason) => (
                          <div key={`${item.id}-${reason}`} className="rounded-2xl border border-zinc-800 bg-zinc-900/70 px-4 py-3 text-sm leading-7 text-zinc-300">
                            {reason}
                          </div>
                        ))
                      ) : (
                        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/70 px-4 py-3 text-sm leading-7 text-zinc-400">
                          No extra reasoning was persisted for this alert.
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="rounded-[24px] border border-zinc-800/90 bg-zinc-950/60 p-5">
                    <div className="text-[11px] uppercase tracking-[0.22em] text-zinc-500">Incident marker</div>
                    <div className="mt-4 rounded-2xl border border-dashed border-zinc-800 bg-black/20 px-4 py-3 font-mono text-xs leading-6 text-zinc-400">
                      {item.incident_marker || "No marker persisted"}
                    </div>
                  </div>
                  {activeTab === "guard" ? (
                  <div className="rounded-[24px] border border-zinc-800/90 bg-zinc-950/60 p-5">
                    <div className="text-[11px] uppercase tracking-[0.22em] text-zinc-500">Learning Loop</div>
                    <div className="mt-4 grid gap-2 sm:grid-cols-2">
                      <FeedbackButton label="False positive" onClick={() => sendFeedback(item, "false_positive", "allow")} />
                      <FeedbackButton label="False negative" onClick={() => sendFeedback(item, "false_negative", "block")} />
                      <FeedbackButton label="Correct block" onClick={() => sendFeedback(item, "correct_block", "block")} />
                      <FeedbackButton label="Correct allow" onClick={() => sendFeedback(item, "correct_allow", "allow")} />
                    </div>
                    {feedback[item.id] ? <div className="mt-3 text-xs text-zinc-400">{feedback[item.id]}</div> : null}
                  </div>
                  ) : null}
                </div>
              </div>
            </article>
          );
        })}

        {alerts && !items.length ? (
            <div className={`${panelClass("p-8")} text-center`}>
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full border border-zinc-800 bg-zinc-900/80">
              <Radar className="h-6 w-6 text-zinc-300" />
            </div>
            <h3 className="mt-5 text-2xl font-semibold text-zinc-50">No persisted alerts yet</h3>
            <p className="mx-auto mt-3 max-w-xl text-sm leading-7 text-zinc-400">
              Once detections are recorded, this page will show an incident timeline instead of an empty table.
            </p>
          </div>
        ) : null}
      </section>
    </div>
  );
}

function FeedbackButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded-lg border border-zinc-800 bg-zinc-900/70 px-3 py-2 text-left text-xs font-medium text-zinc-200 transition hover:border-emerald-500/40 hover:text-emerald-100"
    >
      {label}
    </button>
  );
}
