"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Shield } from "lucide-react";
import { normalizeAlertTimestamp, readSeenAlertsTimestamp, writeSeenAlertsTimestamp } from "@/lib/alert-state";

type AlertNavItem = {
  ts?: number;
};

const links = [
  { href: "/", label: "Overview" },
  { href: "/chat", label: "Chat" },
  { href: "/agents/supported", label: "Discover" },
  { href: "/agents/installed", label: "Your Agents" },
  { href: "/alerts", label: "Alerts" },
  { href: "/runtime-events", label: "Runtime" },
  { href: "/jobs", label: "Jobs" },
  { href: "/settings", label: "Settings" },
];

export function TopNav() {
  const pathname = usePathname();
  const [unreadCount, setUnreadCount] = useState(0);
  const [toastVisible, setToastVisible] = useState(false);
  const lastUnreadRef = useRef(0);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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
    <nav className="sticky top-0 z-50 border-b border-zinc-800 bg-zinc-950/80 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-7xl items-center justify-between px-4">
        <Link href="/" className="flex items-center gap-2 text-lg font-bold">
          <Shield className="h-6 w-6 text-emerald-500" />
          <span>Armorer Ops</span>
        </Link>
        <div className="hidden items-center gap-1 md:flex">
          {links.map((link) => {
            const badge = link.href === "/alerts" ? unreadCount : 0;
            return (
              <Link
                key={link.href}
                href={link.href}
                className={`relative rounded-md px-3 py-2 text-sm font-medium transition-colors ${
                  pathname === link.href || pathname.startsWith(`${link.href}/`)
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
