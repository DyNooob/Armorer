"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Bot,
  CheckCircle2,
  CircleAlert,
  CircleDot,
  MessageSquare,
  Radar,
  Server,
  Shield,
  Sparkles,
  Workflow,
} from "lucide-react";
import { JobProgressCard } from "@/components/job-progress-card";

type StatusPayload = {
  runtime_mode: string;
  llm: { provider: string; model: string; configured: boolean; credential_present: boolean };
  core_running: boolean;
  telegram_gateway_running: boolean;
  telegram?: {
    enabled: boolean;
    bot_token_configured: boolean;
    routing_configured: boolean;
    setup_complete: boolean;
  };
};

type AlertsPayload = {
  alerting_enabled: boolean;
  proactive_security_enabled: boolean;
  recent_alert_count: number;
};

function Pill({
  label,
  tone = "neutral",
}: {
  label: string;
  tone?: "neutral" | "good" | "warn";
}) {
  const toneClass =
    tone === "good"
      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
      : tone === "warn"
        ? "border-amber-500/30 bg-amber-500/10 text-amber-200"
        : "border-zinc-700 bg-zinc-900/80 text-zinc-300";
  return <span className={`rounded-full border px-3 py-1 text-xs font-medium ${toneClass}`}>{label}</span>;
}

function panelClass() {
  return "rounded-[28px] border border-zinc-800/70 bg-[linear-gradient(180deg,rgba(24,24,27,0.82),rgba(9,9,11,0.9))] shadow-[0_18px_50px_rgba(0,0,0,0.22)]";
}

function MetricCard({
  href,
  icon: Icon,
  eyebrow,
  title,
  value,
  detail,
  tone = "neutral",
  statusLabel,
}: {
  href: string;
  icon: React.ComponentType<{ className?: string }>;
  eyebrow: string;
  title: string;
  value: string;
  detail?: string;
  tone?: "neutral" | "good" | "warn";
  statusLabel?: string;
}) {
  const accent =
    tone === "good"
      ? "from-emerald-500/18 to-emerald-400/5 border-emerald-500/20"
      : tone === "warn"
        ? "from-amber-500/18 to-amber-400/5 border-amber-500/20"
        : "from-zinc-800/70 to-zinc-900/85 border-zinc-800/80";
  const StatusIcon = tone === "good" ? CheckCircle2 : tone === "warn" ? CircleAlert : CircleDot;
  const statusClass =
    tone === "good"
      ? "bg-emerald-500/12 text-emerald-200"
      : tone === "warn"
        ? "bg-amber-500/12 text-amber-200"
        : "bg-zinc-800 text-zinc-300";

  return (
    <Link href={href} className={`block rounded-[26px] border bg-gradient-to-br p-5 shadow-[0_10px_32px_rgba(0,0,0,0.18)] transition hover:-translate-y-0.5 hover:border-zinc-700 ${accent}`}>
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <p className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">{eyebrow}</p>
          <h3 className="text-[15px] font-medium text-zinc-200">{title}</h3>
        </div>
        <div className="rounded-2xl border border-white/10 bg-white/5 p-2.5">
          <Icon className="h-4 w-4 text-zinc-200" />
        </div>
      </div>
      <div className="mt-4">
        <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium ${statusClass}`}>
          <StatusIcon className="h-3.5 w-3.5" />
          {statusLabel || (tone === "good" ? "Healthy" : tone === "warn" ? "Attention" : "Info")}
        </span>
      </div>
      <div className="mt-6">
        <div className="text-[1.15rem] font-semibold tracking-tight text-zinc-50">{value}</div>
        {detail ? <p className="mt-2 text-[13px] leading-6 text-zinc-400">{detail}</p> : null}
      </div>
    </Link>
  );
}

function ActionCard({
  href,
  icon: Icon,
  title,
  body,
  emphasis = false,
}: {
  href: string;
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  body: string;
  emphasis?: boolean;
}) {
  return (
    <Link
      href={href}
      className={`group rounded-[24px] border p-5 transition hover:-translate-y-0.5 ${
        emphasis
          ? "border-emerald-500/30 bg-emerald-500/10 shadow-[0_10px_24px_rgba(16,185,129,0.08)] hover:bg-emerald-500/15"
          : "border-zinc-800/80 bg-zinc-900/50 hover:border-zinc-700 hover:bg-zinc-900/80"
      }`}
    >
      <div className="flex items-start justify-between gap-4">
        <div className="rounded-2xl border border-white/10 bg-white/5 p-2.5">
          <Icon className="h-4 w-4 text-zinc-100" />
        </div>
        <ArrowRight className="h-4 w-4 text-zinc-500 transition group-hover:text-zinc-200" />
      </div>
      <div className="mt-5">
        <div className="text-[15px] font-semibold text-zinc-50">{title}</div>
        <p className="mt-2 text-sm leading-7 text-zinc-400">{body}</p>
      </div>
    </Link>
  );
}

export default function HomePage() {
  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [alerts, setAlerts] = useState<AlertsPayload | null>(null);
  const [activeJobId, setActiveJobId] = useState<string>("");

  useEffect(() => {
    fetch("/api/status", { cache: "no-store", signal: AbortSignal.timeout(5000) })
      .then((r) => r.json())
      .then((payload) => setStatus(payload))
      .catch(() => null);
    fetch("/api/alerts", { cache: "no-store", signal: AbortSignal.timeout(5000) }).then((r) => r.json()).then(setAlerts).catch(() => null);
    const remembered = localStorage.getItem("armorer.activeJobId") || "";
    if (remembered) setActiveJobId(remembered);
  }, []);

  const llmSummary = useMemo(() => {
    if (!status?.llm?.configured) return "No provider configured";
    return `${status.llm.provider}${status.llm.model ? ` / ${status.llm.model}` : ""}`;
  }, [status]);

  const systemTone = useMemo<"neutral" | "good" | "warn">(() => {
    if (!status) return "neutral";
    if (!status?.core_running) return "warn";
    return "good";
  }, [status]);

  const alertTone = (alerts?.recent_alert_count || 0) > 0 ? "warn" : "good";
  const telegramReady = Boolean(status?.telegram?.setup_complete);
  const telegramProcessRunning = Boolean(status?.telegram_gateway_running);
  const telegramTone: "good" | "warn" =
    telegramReady || !status?.telegram?.enabled ? "good" : "warn";
  const telegramValue = telegramProcessRunning && telegramReady
    ? "Telegram online"
    : telegramReady
      ? "Configured"
      : status?.telegram?.enabled
        ? "Setup required"
        : "Gateway disabled";
  const telegramDetail = telegramProcessRunning && telegramReady
    ? "Inbound channel is available for remote control."
    : telegramReady
      ? "Telegram is fully configured. Start the gateway to receive live messages."
      : status?.telegram?.enabled
        ? "Telegram is enabled, but the bot token or routing is still missing. Finish setup in Channels."
        : "Telegram access is disabled in settings.";
  const telegramStatusLabel = telegramProcessRunning && telegramReady
    ? "Connected"
    : telegramReady
      ? "Configured"
      : status?.telegram?.enabled
        ? "Set up Telegram"
        : "Disabled";

  return (
    <div className="space-y-8">
      <section className="relative overflow-hidden rounded-[32px] border border-zinc-800 bg-[radial-gradient(circle_at_top_left,_rgba(16,185,129,0.2),_transparent_28%),linear-gradient(180deg,rgba(24,24,27,0.92),rgba(9,9,11,0.96))] p-8 shadow-[0_20px_80px_rgba(0,0,0,0.35)]">
        <div className="absolute inset-y-0 right-0 hidden w-1/3 bg-[radial-gradient(circle_at_center,_rgba(255,255,255,0.06),_transparent_60%)] lg:block" />
        <div className="relative max-w-3xl">
          <div className="max-w-2xl">
            <div className="mb-4 flex flex-wrap gap-2">
              <Pill label={status?.runtime_mode || "Loading runtime"} tone={status ? "good" : "neutral"} />
              <Pill
                label={!status ? "Checking credentials" : status.llm?.credential_present ? "Credential ready" : "Credential missing"}
                tone={!status ? "neutral" : status.llm?.credential_present ? "good" : "warn"}
              />
              <Pill
                label={alerts?.proactive_security_enabled ? "Proactive security on" : "Proactive security off"}
                tone={alerts?.proactive_security_enabled ? "good" : "neutral"}
              />
            </div>
            <h1 className="text-4xl font-semibold tracking-tight text-zinc-50 sm:text-5xl">
              Armorer operations, at a glance.
            </h1>
            <p className="mt-4 max-w-2xl text-[15px] leading-8 text-zinc-300">
              Monitor runtime health, model readiness, security posture, and current work from one calmer control surface designed for quick scanning.
            </p>
          </div>
        </div>
      </section>

      <section className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <MetricCard
          href="/jobs"
          icon={Server}
          eyebrow="Runtime"
          title="Execution environment"
          value={status?.runtime_mode || "Loading..."}
          detail={!status ? "Checking Core service status." : status.core_running ? "Core service is active and ready to route jobs." : "Core is stopped or still starting."}
          tone={systemTone}
          statusLabel={!status ? "Checking" : status.core_running ? "Healthy" : "Core offline"}
        />
        <MetricCard
          href="/settings"
          icon={Bot}
          eyebrow="Model"
          title="Primary LLM"
          value={llmSummary}
          detail={status?.llm?.credential_present ? "Credential present for the selected provider." : "The selected provider is missing its required credential."}
          tone={status?.llm?.credential_present ? "good" : "warn"}
          statusLabel={status?.llm?.credential_present ? "Credential ready" : "Credential missing"}
        />
        <MetricCard
          href="/settings?tab=channels"
          icon={MessageSquare}
          eyebrow="Gateway"
          title="Messaging channel"
          value={telegramValue}
          detail={telegramDetail}
          tone={telegramTone}
          statusLabel={telegramStatusLabel}
        />
        <MetricCard
          href="/alerts"
          icon={Shield}
          eyebrow="Security"
          title="Alerting posture"
          value={alerts?.alerting_enabled ? "Alerting enabled" : "Alerting disabled"}
          detail={`Recent alerts: ${alerts?.recent_alert_count ?? 0}${alerts?.proactive_security_enabled ? " • proactive monitoring on" : ""}`}
          tone={alertTone}
          statusLabel={alerts?.alerting_enabled ? ((alerts?.recent_alert_count || 0) > 0 ? "Review alerts" : "Healthy") : "Muted"}
        />
      </section>

      <section className={`${panelClass()} p-6`}>
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Workspace</div>
              <h2 className="mt-2 text-[1.35rem] font-semibold tracking-tight text-zinc-50">Command Center</h2>
              <p className="mt-2 text-sm leading-7 text-zinc-400">Start the next operation without hunting through navigation.</p>
            </div>
            <Sparkles className="h-5 w-5 text-zinc-500" />
          </div>
          <div className="mt-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            <ActionCard
              href="/chat"
              icon={MessageSquare}
              title="Open Chat"
              body="Talk to Armorer directly, manage setup flows, and inspect runtime guidance."
              emphasis
            />
            <ActionCard
              href="/agents/supported"
              icon={Bot}
              title="Install Agent"
              body="Browse supported agents and kick off a managed install."
            />
            <ActionCard
              href="/agents/installed"
              icon={Workflow}
              title="Manage Agents"
              body="Run, reconfigure, or uninstall the agents already registered here."
            />
            <ActionCard
              href="/alerts"
              icon={AlertTriangle}
              title="Review Alerts"
              body="Inspect recent security signals, alert routing, and proactive monitoring state."
            />
            <ActionCard
              href="/jobs"
              icon={Activity}
              title="Track Jobs"
              body="Follow installs, runs, and background operations with live progress."
            />
            <ActionCard
              href="/settings"
              icon={Radar}
              title="Tune Settings"
              body="Adjust providers, telemetry, security policies, and channels from a cleaner settings UI."
            />
          </div>
      </section>

      {activeJobId ? (
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Live work</div>
              <h2 className="mt-2 text-[1.35rem] font-semibold tracking-tight text-zinc-50">Active Job</h2>
              <p className="mt-1 text-sm leading-7 text-zinc-400">Current background activity preserved from your last operation.</p>
            </div>
          </div>
          <JobProgressCard jobId={activeJobId} />
        </section>
      ) : null}
    </div>
  );
}
