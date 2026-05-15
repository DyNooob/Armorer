"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Menu, Shield, X } from "lucide-react";
import { normalizeAlertTimestamp, readSeenAlertsTimestamp, writeSeenAlertsTimestamp } from "@/lib/alert-state";

type AlertNavItem = {
  ts?: number;
};

const links = [
  { href: "/", label: "Chat" },
  { href: "/agents/supported", label: "Discover" },
  { href: "/agents/installed", label: "Your Agents" },
  { href: "/alerts", label: "Alerts" },
  { href: "/runtime-events", label: "Operations", activePrefixes: ["/runtime-events", "/jobs"] },
  { href: "/observability", label: "Traces" },
  { href: "/connections", label: "Vault" },
  { href: "/settings", label: "Settings" },
];

export function TopNav() {
  const pathname = usePathname();
  const [unreadCount, setUnreadCount] = useState(0);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [toastVisible, setToastVisible] = useState(false);
  const lastUnreadRef = useRef(0);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isAgentHome = pathname === "/" || pathname === "/chat" || pathname.startsWith("/chat/");

  useEffect(() => {
    let active = true;

    const markSeen = (latestAt?: number) => {
      writeSeenAlertsTimestamp(latestAt);
      if (active) {
        setUnreadCount(0);
        setToastVisible(false);
      }
    };

    const loadAlerts = async () => {
      try {
        const res = await fetch("/api/alerts?sort=time&limit=25", { cache: "no-store" });
        const payload = await res.json();
        const items = Array.isArray(payload?.items) ? payload.items : [];
        const latestAt = normalizeAlertTimestamp(payload?.latest_alert_at);
        if (pathname === "/alerts" || pathname.startsWith("/alerts/")) {
          markSeen(latestAt);
          lastUnreadRef.current = 0;
          return;
        }
        const seenAt = readSeenAlertsTimestamp();
        const unread = items.filter((item: AlertNavItem) => normalizeAlertTimestamp(item?.ts) > seenAt).length;
        if (!active) return;
        setUnreadCount(unread);
        if (unread > lastUnreadRef.current) {
          setToastVisible(true);
          if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
          toastTimerRef.current = setTimeout(() => {
            if (active) setToastVisible(false);
          }, 4500);
        }
        lastUnreadRef.current = unread;
      } catch {
        if (active) setUnreadCount(0);
      }
    };

    void loadAlerts();
    const interval = window.setInterval(loadAlerts, 15000);
    return () => {
      active = false;
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      window.clearInterval(interval);
    };
  }, [pathname]);

  return (
    <nav className={`sticky top-0 z-50 border-b backdrop-blur-md ${isAgentHome ? "border-zinc-800/70 bg-zinc-950/55" : "border-zinc-800 bg-zinc-950/80"}`}>
      <div className="flex h-16 w-full items-center justify-between px-4 lg:px-6">
        <Link href="/" className="flex items-center gap-2 text-lg font-bold" onClick={() => setSidebarOpen(false)}>
          <Shield className="h-6 w-6 text-emerald-500" />
          <span>Armorer Ops</span>
        </Link>
        <div className="hidden items-center gap-1 xl:flex">
          {links.map((link) => {
            const badge = link.href === "/alerts" ? unreadCount : 0;
            return (
              <Link
                key={link.href}
                href={link.href}
                className={`relative rounded-md px-3 py-2 text-sm font-medium transition-colors ${
                  isLinkActive(pathname, link)
                    ? "bg-zinc-800 text-white"
                    : "text-zinc-400 hover:bg-zinc-800/50 hover:text-white"
                }`}
              >
                {link.label}
                {badge > 0 ? (
                  <span className="ml-2 inline-flex min-w-5 items-center justify-center rounded-full bg-red-600 px-1.5 py-0.5 text-[10px] font-bold leading-none text-white">
                    {badge > 99 ? "99+" : badge}
                  </span>
                ) : null}
              </Link>
            );
          })}
        </div>
        <button
          type="button"
          onClick={() => setSidebarOpen(true)}
          className="inline-flex h-10 w-10 items-center justify-center rounded-2xl border border-zinc-800 bg-zinc-900/70 text-zinc-200 shadow-[0_12px_30px_rgba(0,0,0,0.28)] transition hover:border-emerald-500/40 hover:bg-zinc-900 hover:text-white xl:hidden"
          aria-label="Open navigation"
          aria-expanded={sidebarOpen}
        >
          <Menu className="h-5 w-5" />
        </button>
      </div>
      <div
        className={`fixed inset-0 z-50 transition xl:hidden ${
          sidebarOpen ? "pointer-events-auto" : "pointer-events-none"
        }`}
        aria-hidden={!sidebarOpen}
      >
        <button
          type="button"
          className={`absolute inset-0 bg-black/55 backdrop-blur-sm transition-opacity ${
            sidebarOpen ? "opacity-100" : "opacity-0"
          }`}
          onClick={() => setSidebarOpen(false)}
          aria-label="Close navigation"
        />
        <aside
          className={`absolute left-0 top-0 flex h-dvh w-[min(22rem,calc(100vw-2rem))] flex-col border-r border-emerald-500/15 bg-[radial-gradient(circle_at_top_left,rgba(16,185,129,0.16),transparent_32%),linear-gradient(180deg,rgba(24,24,27,0.98),rgba(9,9,11,0.98))] p-4 shadow-[24px_0_80px_rgba(0,0,0,0.42)] transition-transform duration-300 ease-out ${
            sidebarOpen ? "translate-x-0" : "-translate-x-full"
          }`}
        >
          <div className="flex items-center justify-between gap-4">
            <Link href="/" className="flex items-center gap-2 text-lg font-bold" onClick={() => setSidebarOpen(false)}>
              <Shield className="h-6 w-6 text-emerald-400" />
              <span>Armorer Ops</span>
            </Link>
            <button
              type="button"
              onClick={() => setSidebarOpen(false)}
              className="inline-flex h-10 w-10 items-center justify-center rounded-2xl border border-zinc-800 bg-zinc-950/50 text-zinc-300 transition hover:border-zinc-700 hover:text-white"
              aria-label="Close navigation"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
          <div className="mt-8 text-[11px] font-semibold uppercase tracking-[0.26em] text-emerald-300/70">Navigation</div>
          <div className="mt-3 flex flex-1 flex-col gap-1">
            {links.map((link) => {
              const active = isLinkActive(pathname, link);
              const badge = link.href === "/alerts" ? unreadCount : 0;
              return (
                <Link
                  key={link.href}
                  href={link.href}
                  onClick={() => setSidebarOpen(false)}
                  className={`group relative flex items-center justify-between rounded-2xl px-4 py-3 text-sm font-medium transition ${
                    active
                      ? "bg-emerald-400/10 text-emerald-100 ring-1 ring-emerald-400/20"
                      : "text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-100"
                  }`}
                >
                  <span>{link.label}</span>
                  {badge > 0 ? (
                    <span className="inline-flex min-w-6 items-center justify-center rounded-full bg-red-600 px-2 py-1 text-[10px] font-bold leading-none text-white">
                      {badge > 99 ? "99+" : badge}
                    </span>
                  ) : (
                    <span
                      className={`h-1.5 w-1.5 rounded-full transition ${
                        active ? "bg-emerald-300" : "bg-zinc-700 group-hover:bg-zinc-500"
                      }`}
                    />
                  )}
                </Link>
              );
            })}
          </div>
          <div className="rounded-[24px] border border-zinc-800/80 bg-zinc-950/55 p-4 text-xs leading-6 text-zinc-400">
            <div className="font-medium text-zinc-200">Local control plane</div>
            <div className="mt-1">Install, configure, and watch agents from this host.</div>
          </div>
        </aside>
      </div>
      {toastVisible && unreadCount > 0 ? (
        <div className="pointer-events-none absolute right-4 top-20 rounded-xl border border-red-500/30 bg-zinc-950/95 px-4 py-3 text-sm text-zinc-100 shadow-2xl">
          <div className="font-medium text-red-300">New security alerts</div>
          <div className="mt-1 text-zinc-300">
            {unreadCount} unread {unreadCount === 1 ? "alert" : "alerts"} waiting in Alerts.
          </div>
        </div>
      ) : null}
    </nav>
  );
}

function isLinkActive(pathname: string, link: { href: string; activePrefixes?: string[] }) {
  if (pathname === link.href || pathname.startsWith(`${link.href}/`)) return true;
  return (link.activePrefixes || []).some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}
