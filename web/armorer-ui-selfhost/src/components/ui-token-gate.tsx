"use client";

import { type FormEvent, type ReactNode, useEffect, useMemo, useState } from "react";
import { KeyRound, Shield } from "lucide-react";
import { usePathname } from "next/navigation";
import { TopNav } from "@/components/top-nav";
import { UI_TOKEN_EVENT, loadInitialUiToken, persistUiToken } from "@/lib/ui-token";

type UiTokenGateProps = {
  children: ReactNode;
};

type GateState = "loading" | "ready" | "prompt";

export function UiTokenGate({ children }: UiTokenGateProps) {
  const pathname = usePathname();
  const [gateState, setGateState] = useState<GateState>("loading");
  const [tokenInput, setTokenInput] = useState("");
  const [error, setError] = useState("");
  const isWorkspaceRoute =
    pathname === "/" ||
    pathname === "/chat" ||
    pathname.startsWith("/chat/") ||
    pathname === "/jobs" ||
    pathname.startsWith("/jobs/") ||
    pathname === "/observability" ||
    pathname.startsWith("/observability/") ||
    pathname === "/runtime-events" ||
    pathname.startsWith("/runtime-events/") ||
    pathname === "/agents/installed" ||
    pathname.startsWith("/agents/installed/");

  useEffect(() => {
    let active = true;
    void loadInitialUiToken().then((token) => {
      if (!active) return;
      setGateState(token ? "ready" : "prompt");
    });

    const handleTokenChange = (event: Event) => {
      const token = String((event as CustomEvent<{ token?: string }>).detail?.token || "").trim();
      setGateState(token ? "ready" : "prompt");
      if (token) {
        setTokenInput("");
        setError("");
      }
    };

    window.addEventListener(UI_TOKEN_EVENT, handleTokenChange as EventListener);
    return () => {
      active = false;
      window.removeEventListener(UI_TOKEN_EVENT, handleTokenChange as EventListener);
    };
  }, []);

  const hostLabel = useMemo(() => {
    if (typeof window === "undefined") return "this host";
    return window.location.host || "this host";
  }, []);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const normalized = tokenInput.trim();
    if (!normalized) {
      setError("Enter the UI token from the Armorer host first.");
      return;
    }
    persistUiToken(normalized, { manual: true });
    setError("");
  };

  if (gateState === "loading") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-zinc-950 text-zinc-200">
        <div className="rounded-[28px] border border-zinc-800 bg-zinc-900/80 px-8 py-6 shadow-[0_20px_60px_rgba(0,0,0,0.3)]">
          <div className="flex items-center gap-3">
            <div className="h-3 w-3 animate-pulse rounded-full bg-emerald-400" />
            <span className="text-sm text-zinc-300">Checking Armorer access…</span>
          </div>
        </div>
      </div>
    );
  }

  if (gateState === "prompt") {
    return (
      <div className="min-h-screen bg-zinc-950 text-zinc-50">
        <main className="mx-auto flex min-h-screen max-w-6xl items-center px-4 py-10">
          <div className="grid w-full gap-6 lg:grid-cols-[1.1fr_0.9fr]">
            <section className="rounded-[32px] border border-zinc-800 bg-[radial-gradient(circle_at_top_left,_rgba(16,185,129,0.18),_transparent_28%),linear-gradient(180deg,rgba(24,24,27,0.92),rgba(9,9,11,0.96))] p-8 shadow-[0_20px_80px_rgba(0,0,0,0.35)]">
              <div className="inline-flex items-center gap-2 rounded-full border border-emerald-500/20 bg-emerald-500/10 px-3 py-1 text-[11px] font-medium uppercase tracking-[0.18em] text-emerald-200">
                <Shield className="h-3.5 w-3.5" />
                Headless Access
              </div>
              <h1 className="mt-5 text-4xl font-semibold tracking-tight text-zinc-50 sm:text-5xl">
                Unlock this Armorer dashboard.
              </h1>
              <p className="mt-4 max-w-2xl text-[15px] leading-8 text-zinc-300">
                This server did not auto-bootstrap a browser session. Enter the UI token from the Armorer host to continue.
              </p>
              <div className="mt-8 rounded-[26px] border border-zinc-800/80 bg-zinc-950/70 p-5">
                <div className="text-sm font-medium text-zinc-100">How to get the token on {hostLabel}</div>
                <div className="mt-3 space-y-3 text-sm leading-7 text-zinc-400">
                  <p>SSH into the host and run <code className="rounded bg-zinc-900 px-1.5 py-0.5 text-zinc-200">armorer ui-token show</code>.</p>
                  <p>Fallback file: <code className="rounded bg-zinc-900 px-1.5 py-0.5 text-zinc-200">~/.armorer/ui-api-token</code></p>
                </div>
              </div>
            </section>

            <section className="rounded-[32px] border border-zinc-800 bg-zinc-900/85 p-8 shadow-[0_18px_50px_rgba(0,0,0,0.25)]">
              <div className="flex items-center gap-3">
                <div className="rounded-2xl border border-white/10 bg-white/5 p-3">
                  <KeyRound className="h-5 w-5 text-zinc-100" />
                </div>
                <div>
                  <div className="text-sm font-medium text-zinc-100">UI token required</div>
                  <div className="text-sm text-zinc-400">Use the token from the Armorer host to open this dashboard.</div>
                </div>
              </div>

              <form className="mt-8 space-y-4" onSubmit={handleSubmit}>
                <label className="block space-y-2">
                  <span className="text-sm font-medium text-zinc-100">Armorer UI token</span>
                  <input
                    type="password"
                    value={tokenInput}
                    onChange={(event) => setTokenInput(event.target.value)}
                    className="w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100 outline-none transition placeholder:text-zinc-500 focus:border-emerald-500/50 focus:ring-2 focus:ring-emerald-500/20"
                    placeholder="Paste the token from the Armorer host"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
                {error ? <p className="text-sm text-rose-300">{error}</p> : null}
                <button
                  type="submit"
                  className="w-full rounded-2xl bg-emerald-400 px-4 py-3 text-sm font-semibold text-zinc-950 shadow-[0_10px_24px_rgba(16,185,129,0.25)] transition hover:bg-emerald-300"
                >
                  Unlock dashboard
                </button>
              </form>
            </section>
          </div>
        </main>
      </div>
    );
  }

  return (
    <>
      <TopNav />
      <main
        className={
          isWorkspaceRoute
            ? "min-h-[calc(100vh-4rem)] overflow-hidden"
            : "mx-auto min-h-[calc(100vh-4rem)] max-w-7xl px-4 py-8"
        }
      >
        {children}
      </main>
    </>
  );
}
