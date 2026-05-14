"use client";

import { type ComponentType, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Circle, Inbox, Search } from "lucide-react";

export type SurfaceTone = "neutral" | "good" | "warn" | "danger";

export function toneClasses(tone: SurfaceTone = "neutral") {
  if (tone === "good") {
    return {
      border: "border-emerald-500/25",
      bg: "bg-emerald-500/10",
      text: "text-emerald-200",
      dot: "bg-emerald-400",
      soft: "bg-emerald-500/[0.06]",
    };
  }
  if (tone === "warn") {
    return {
      border: "border-amber-500/25",
      bg: "bg-amber-500/10",
      text: "text-amber-200",
      dot: "bg-amber-400",
      soft: "bg-amber-500/[0.06]",
    };
  }
  if (tone === "danger") {
    return {
      border: "border-rose-500/25",
      bg: "bg-rose-500/10",
      text: "text-rose-200",
      dot: "bg-rose-400",
      soft: "bg-rose-500/[0.06]",
    };
  }
  return {
    border: "border-zinc-800",
    bg: "bg-zinc-900/55",
    text: "text-zinc-300",
    dot: "bg-zinc-600",
    soft: "bg-zinc-950/45",
  };
}

export function PageHeader({
  eyebrow,
  title,
  description,
  icon: Icon,
  actions,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  icon?: ComponentType<{ className?: string }>;
  actions?: ReactNode;
}) {
  return (
    <header className="flex flex-col gap-5 border-b border-zinc-800/80 pb-5 lg:flex-row lg:items-end lg:justify-between">
      <div className="min-w-0">
        {eyebrow ? (
          <div className="flex items-center gap-2 text-sm font-medium text-emerald-300">
            {Icon ? <Icon className="h-4 w-4" /> : null}
            {eyebrow}
          </div>
        ) : null}
        <h1 className="mt-2 text-3xl font-semibold tracking-normal text-white">{title}</h1>
        {description ? <p className="mt-2 max-w-3xl text-sm leading-6 text-zinc-400">{description}</p> : null}
      </div>
      {actions ? <div className="shrink-0">{actions}</div> : null}
    </header>
  );
}

export function SectionSurface({
  children,
  className = "",
  tight = false,
}: {
  children: ReactNode;
  className?: string;
  tight?: boolean;
}) {
  return (
    <section
      className={`rounded-xl border border-zinc-800/80 bg-zinc-950/45 shadow-[0_12px_36px_rgba(0,0,0,0.18)] ${tight ? "p-4" : "p-5"} ${className}`}
    >
      {children}
    </section>
  );
}

export function StatusStrip({
  items,
}: {
  items: Array<{ label: string; value: ReactNode; tone?: SurfaceTone; icon?: ComponentType<{ className?: string }> }>;
}) {
  return (
    <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
      {items.map((item) => {
        const tone = toneClasses(item.tone);
        const Icon = item.icon || (item.tone === "warn" || item.tone === "danger" ? AlertTriangle : item.tone === "good" ? CheckCircle2 : Circle);
        return (
          <div key={item.label} className={`rounded-lg border px-3 py-2 ${tone.border} ${tone.bg}`}>
            <div className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.16em] text-zinc-500">
              <Icon className={`h-3.5 w-3.5 ${tone.text}`} />
              {item.label}
            </div>
            <div className={`mt-1 truncate text-sm font-semibold ${tone.text}`}>{item.value}</div>
          </div>
        );
      })}
    </div>
  );
}

export function FilterBar({
  value,
  onChange,
  placeholder,
  children,
}: {
  value?: string;
  onChange?: (value: string) => void;
  placeholder?: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-zinc-800/80 bg-zinc-950/45 p-3 sm:flex-row sm:items-center sm:justify-between">
      {onChange ? (
        <label className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
          <input
            value={value || ""}
            onChange={(event) => onChange(event.target.value)}
            placeholder={placeholder || "Search..."}
            className="h-10 w-full rounded-lg border border-zinc-800 bg-zinc-950 pl-10 pr-3 text-sm text-zinc-100 outline-none transition placeholder:text-zinc-500 focus:border-emerald-500/50 focus:ring-2 focus:ring-emerald-500/15"
          />
        </label>
      ) : null}
      {children ? <div className="flex flex-wrap gap-2">{children}</div> : null}
    </div>
  );
}

export function FilterButton({
  active,
  children,
  onClick,
}: {
  active?: boolean;
  children: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex h-10 shrink-0 items-center rounded-lg border px-3 text-sm font-medium transition ${
        active
          ? "border-emerald-500/40 bg-emerald-500/12 text-emerald-100"
          : "border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-100"
      }`}
    >
      {children}
    </button>
  );
}

export function OpsListRow({
  href,
  title,
  meta,
  detail,
  tone = "neutral",
  left,
  right,
  className = "",
}: {
  href?: string;
  title: ReactNode;
  meta?: ReactNode;
  detail?: ReactNode;
  tone?: SurfaceTone;
  left?: ReactNode;
  right?: ReactNode;
  className?: string;
}) {
  const toneClass = toneClasses(tone);
  const content = (
    <div
      className={`group grid gap-3 rounded-xl border border-zinc-800/80 bg-zinc-950/45 p-4 transition hover:border-zinc-700 hover:bg-zinc-900/45 md:grid-cols-[auto_minmax(0,1fr)_auto] md:items-center ${className}`}
    >
      <div className="flex items-center gap-3">
        {left || <span className={`h-2.5 w-2.5 rounded-full ${toneClass.dot}`} />}
        <div className="min-w-0 md:hidden">
          <div className="truncate text-sm font-semibold text-zinc-100">{title}</div>
          {meta ? <div className="mt-1 text-xs text-zinc-500">{meta}</div> : null}
        </div>
      </div>
      <div className="hidden min-w-0 md:block">
        <div className="truncate text-sm font-semibold text-zinc-100">{title}</div>
        {meta ? <div className="mt-1 truncate text-xs text-zinc-500">{meta}</div> : null}
        {detail ? <div className="mt-2 line-clamp-2 text-sm leading-6 text-zinc-400">{detail}</div> : null}
      </div>
      <div className="md:hidden">{detail ? <div className="text-sm leading-6 text-zinc-400">{detail}</div> : null}</div>
      {right ? <div className="flex shrink-0 flex-wrap items-center gap-2 md:justify-end">{right}</div> : null}
    </div>
  );

  if (!href) return content;
  return (
    <a href={href} className="block">
      {content}
    </a>
  );
}

export function EmptyState({
  icon: Icon = Inbox,
  title,
  body,
}: {
  icon?: ComponentType<{ className?: string }>;
  title: string;
  body: string;
}) {
  return (
    <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-950/40 p-8 text-center">
      <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900/70">
        <Icon className="h-5 w-5 text-zinc-400" />
      </div>
      <div className="mt-4 text-lg font-semibold text-zinc-100">{title}</div>
      <p className="mx-auto mt-2 max-w-lg text-sm leading-6 text-zinc-500">{body}</p>
    </div>
  );
}

export function StatusBadge({ label, tone = "neutral" }: { label: ReactNode; tone?: SurfaceTone }) {
  const toneClass = toneClasses(tone);
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${toneClass.border} ${toneClass.bg} ${toneClass.text}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${toneClass.dot}`} />
      {label}
    </span>
  );
}
