"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { authorizedFetch } from "@/lib/authed-fetch";
import { loadInitialUiToken, persistUiToken } from "@/lib/ui-token";

const CHAT_SESSION_KEY = "armorer.chatSessionId";
const OPENCLAW_SESSION_KEY = "armorer.openclawSessionId";

type ChatMessage = {
  role: "user" | "assistant" | "system";
  text: string;
};

type UiAction = {
  type: string;
  message?: string;
  options?: string[];
};

type ChatResponse = {
  ok: boolean;
  message: string;
  ui_action?: UiAction;
};

type InstalledAgent = {
  alias: string;
  agent_id: string;
  dashboard_url?: string;
  description: string;
  run_commands?: Array<Record<string, string>>;
};

type JobPayload = {
  job_id: string;
  status: string;
  phase: string;
  message: string;
  recent_output?: string[];
};

type AgentThreadState = {
  messages: ChatMessage[];
  pendingCommand: string;
  busy: boolean;
  lastJobId?: string;
  lastJob?: JobPayload | null;
};

const STARTER_PROMPTS = [
  "Show current system status",
  "List installed agents and their health",
  "What alerts need attention right now?",
  "How should I configure OpenClaw safely?",
];

function makeSessionId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function bubbleClass(role: ChatMessage["role"]): string {
  if (role === "user") {
    return "ml-auto max-w-[85%] rounded-[22px] rounded-br-md bg-emerald-600 px-4 py-3 text-sm text-white shadow-lg shadow-emerald-950/30";
  }
  if (role === "assistant") {
    return "max-w-[90%] rounded-[22px] rounded-bl-md border border-zinc-700 bg-zinc-800/90 px-4 py-3 text-sm text-zinc-100";
  }
  return "mx-auto max-w-[92%] rounded-2xl border border-zinc-800 bg-zinc-900/80 px-4 py-3 text-sm text-zinc-300";
}

function newAgentThread(alias: string): AgentThreadState {
  return {
    messages: [
      {
        role: "system",
        text: `${alias} uses Armorer-managed run commands here. If the agent exposes its own web UI, you can open or embed it alongside this command thread.`,
      },
    ],
    pendingCommand: "",
    busy: false,
    lastJobId: undefined,
    lastJob: null,
  };
}

function commandSummary(command: string): string {
  return command.trim() ? command.trim() : "default run";
}

export default function ChatPage() {
  const [token, setToken] = useState("");
  const [sessionId, setSessionId] = useState("");
  const [installedAgents, setInstalledAgents] = useState<InstalledAgent[]>([]);
  const [selectedSurface, setSelectedSurface] = useState("manager");

  const [managerMessages, setManagerMessages] = useState<ChatMessage[]>([
    {
      role: "system",
      text: "Armorer is the manager. Use this thread for orchestration, status, setup, repairs, and cross-agent coordination.",
    },
  ]);
  const [managerPrompt, setManagerPrompt] = useState("");
  const [managerBusy, setManagerBusy] = useState(false);
  const [pendingAction, setPendingAction] = useState<UiAction | null>(null);
  const [openclawSessionId, setOpenclawSessionId] = useState("armorer-ui-chat");
  const [openclawMessages, setOpenclawMessages] = useState<ChatMessage[]>([
    {
      role: "system",
      text: "OpenClaw messages here are backed by the real OpenClaw gateway session store.",
    },
  ]);
  const [openclawPrompt, setOpenclawPrompt] = useState("");
  const [openclawBusy, setOpenclawBusy] = useState(false);
  const [openclawError, setOpenclawError] = useState("");

  const [agentThreads, setAgentThreads] = useState<Record<string, AgentThreadState>>({});
  const [copied, setCopied] = useState(false);
  const feedRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    void loadInitialUiToken().then((value) => setToken(value));
    try {
      const remembered = localStorage.getItem(CHAT_SESSION_KEY) || makeSessionId();
      setSessionId(remembered);
      localStorage.setItem(CHAT_SESSION_KEY, remembered);
      setOpenclawSessionId(localStorage.getItem(OPENCLAW_SESSION_KEY) || "armorer-ui-chat");
    } catch {
      setSessionId(makeSessionId());
    }

    fetch("/api/agents/installed")
      .then((r) => r.json())
      .then((data) => setInstalledAgents(data.agents || []))
      .catch(() => setInstalledAgents([]));
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(OPENCLAW_SESSION_KEY, openclawSessionId);
    } catch {
      // Ignore storage errors and keep the in-memory value.
    }
  }, [openclawSessionId]);

  useEffect(() => {
    setAgentThreads((prev) => {
      const next = { ...prev };
      for (const agent of installedAgents) {
        if (!next[agent.alias]) next[agent.alias] = newAgentThread(agent.alias);
      }
      return next;
    });
  }, [installedAgents]);

  useEffect(() => {
    const node = feedRef.current;
    if (!node) return;
    node.scrollTo({ top: node.scrollHeight, behavior: "smooth" });
  }, [selectedSurface, managerMessages, pendingAction, managerBusy, agentThreads]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1200);
    return () => window.clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    const jobsToWatch = Object.entries(agentThreads)
      .map(([alias, state]) => ({ alias, jobId: state.lastJobId, status: state.lastJob?.status }))
      .filter((entry) => entry.jobId && !["completed", "failed"].includes(String(entry.status || "").toLowerCase()));

    if (!jobsToWatch.length) return;
    let cancelled = false;
    const pollMs = Number(localStorage.getItem("armorer.pollMs") || "1500");

    const poll = async () => {
      for (const entry of jobsToWatch) {
        try {
          const res = await fetch(`/api/jobs/${encodeURIComponent(String(entry.jobId))}`);
          if (!res.ok) continue;
          const payload = (await res.json()) as JobPayload;
          if (cancelled) return;
          setAgentThreads((prev) => {
            const current = prev[entry.alias];
            if (!current) return prev;
            const previousStatus = String(current.lastJob?.status || "").toLowerCase();
            const nextStatus = String(payload.status || "").toLowerCase();
            const shouldAppend = previousStatus !== nextStatus && ["completed", "failed"].includes(nextStatus);
            return {
              ...prev,
              [entry.alias]: {
                ...current,
                busy: !["completed", "failed"].includes(nextStatus),
                lastJob: payload,
                messages: shouldAppend
                  ? [
                      ...current.messages,
                      {
                        role: nextStatus === "completed" ? "assistant" : "system",
                        text: payload.recent_output?.slice(-8).join("\n") || payload.message || `Job ${nextStatus}.`,
                      },
                    ]
                  : current.messages,
              },
            };
          });
        } catch {
          // Ignore transient polling failures.
        }
      }
      if (!cancelled) window.setTimeout(poll, Number.isFinite(pollMs) && pollMs >= 500 ? pollMs : 1500);
    };

    void poll();
    return () => {
      cancelled = true;
    };
  }, [agentThreads]);

  const selectedAgent = useMemo(() => {
    if (!selectedSurface.startsWith("agent:")) return null;
    const alias = selectedSurface.slice("agent:".length);
    return installedAgents.find((agent) => agent.alias === alias) || null;
  }, [installedAgents, selectedSurface]);

  const selectedThread = selectedAgent ? agentThreads[selectedAgent.alias] : null;
  const isOpenClawSurface = String(selectedAgent?.agent_id || "").toLowerCase() === "openclaw";
  const actionLabel = pendingAction ? String(pendingAction.type || "").toLowerCase() : "";
  const actionOptions = pendingAction?.options || [];
  const actionPrompt = pendingAction?.message || "Provide input";

  const sendManagerPrompt = async (nextPrompt: string) => {
    const trimmed = nextPrompt.trim();
    if (!trimmed || managerBusy) return;

    setManagerBusy(true);
    setManagerMessages((prev) => [...prev, { role: "user", text: trimmed }]);
    setManagerPrompt("");

    try {
      const res = await authorizedFetch("/api/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ prompt: trimmed, sessionId }),
      }, {
        token,
        onTokenChange: setToken,
      });
      const data = (await res.json()) as ChatResponse;
      const reply = data?.message || (res.ok ? "No response." : "Chat request failed.");
      setManagerMessages((prev) => [...prev, { role: "assistant", text: reply }]);
      setPendingAction(data?.ui_action || null);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Chat request failed.";
      setManagerMessages((prev) => [...prev, { role: "system", text: detail }]);
    } finally {
      setManagerBusy(false);
    }
  };

  const updateAgentThread = (alias: string, updater: (current: AgentThreadState) => AgentThreadState) => {
    setAgentThreads((prev) => ({
      ...prev,
      [alias]: updater(prev[alias] || newAgentThread(alias)),
    }));
  };

  const sendAgentCommand = async (agent: InstalledAgent, command?: string) => {
    const nextCommand = String(command || "").trim();
    const current = agentThreads[agent.alias] || newAgentThread(agent.alias);
    if (current.busy) return;

    updateAgentThread(agent.alias, (thread) => ({
      ...thread,
      busy: true,
      pendingCommand: "",
      messages: [
        ...thread.messages,
        {
          role: "user",
          text: nextCommand ? nextCommand : "Run default command",
        },
      ],
    }));

    try {
      const res = await authorizedFetch("/api/actions/run", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          agent: agent.alias,
          mode: "background",
          ...(nextCommand ? { command: nextCommand } : {}),
        }),
      }, {
        token,
        onTokenChange: setToken,
      });
      const data = await res.json();
      if (!res.ok) {
        updateAgentThread(agent.alias, (thread) => ({
          ...thread,
          busy: false,
          messages: [
            ...thread.messages,
            {
              role: "system",
              text: data?.detail || data?.message || `Could not run ${commandSummary(nextCommand)}.`,
            },
          ],
        }));
        return;
      }
      const jobId = String(data?.job_id || "");
      if (jobId) {
        try {
          localStorage.setItem("armorer.activeJobId", jobId);
        } catch {
          // Ignore storage errors and keep UI responsive.
        }
      }
      updateAgentThread(agent.alias, (thread) => ({
        ...thread,
        lastJobId: jobId || thread.lastJobId,
        lastJob: jobId
          ? {
              job_id: jobId,
              status: "running",
              phase: "queued",
              message: data?.message || `Started ${commandSummary(nextCommand)}.`,
            }
          : thread.lastJob,
        messages: [
          ...thread.messages,
          {
            role: "assistant",
            text: jobId
              ? `Started ${commandSummary(nextCommand)}. Tracking job ${jobId.slice(0, 8)}.`
              : data?.message || `Requested ${commandSummary(nextCommand)}.`,
          },
        ],
      }));
    } catch (error) {
      const detail = error instanceof Error ? error.message : `Could not run ${commandSummary(nextCommand)}.`;
      updateAgentThread(agent.alias, (thread) => ({
        ...thread,
        busy: false,
        messages: [...thread.messages, { role: "system", text: detail }],
      }));
    }
  };

  const startFresh = () => {
    const next = makeSessionId();
    setSessionId(next);
    setManagerMessages([
      {
        role: "system",
        text: "Started a new manager session. Previous history remains in Armorer Core session storage.",
      },
    ]);
    setPendingAction(null);
    setManagerPrompt("");
    try {
      localStorage.setItem(CHAT_SESSION_KEY, next);
    } catch {
      // Ignore storage errors and keep the in-memory value.
    }
  };

  useEffect(() => {
    if (!token.trim()) return;
    if (selectedSurface !== "agent:openclaw") return;
    let cancelled = false;
    authorizedFetch(`/api/openclaw/chat/history?sessionId=${encodeURIComponent(openclawSessionId)}`, undefined, {
      token,
      onTokenChange: setToken,
    })
      .then((r) => r.json())
      .then((data) => {
        if (cancelled) return;
        const history = Array.isArray(data?.messages) ? (data.messages as ChatMessage[]) : [];
        setOpenclawMessages(
          history.length
            ? history
            : [
                {
                  role: "system",
                  text: "No OpenClaw transcript exists for this session yet. Send a message to start one.",
                },
              ],
        );
        setOpenclawError("");
      })
      .catch((error) => {
        if (cancelled) return;
        const detail = error instanceof Error ? error.message : "Could not load OpenClaw history.";
        setOpenclawError(detail);
      });
    return () => {
      cancelled = true;
    };
  }, [openclawSessionId, selectedSurface, token]);

  const sendOpenClawPrompt = async (nextPrompt: string) => {
    const trimmed = nextPrompt.trim();
    if (!trimmed || openclawBusy) return;
    setOpenclawBusy(true);
    setOpenclawError("");
    setOpenclawMessages((prev) => [...prev, { role: "user", text: trimmed }]);
    setOpenclawPrompt("");
    try {
      const res = await authorizedFetch("/api/openclaw/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ prompt: trimmed, sessionId: openclawSessionId }),
      }, {
        token,
        onTokenChange: setToken,
      });
      const data = await res.json();
      if (!res.ok) {
        setOpenclawError(data?.detail || data?.message || "OpenClaw chat failed.");
        setOpenclawMessages((prev) => [...prev, { role: "system", text: data?.detail || data?.message || "OpenClaw chat failed." }]);
        return;
      }
      const history = Array.isArray(data?.history) ? (data.history as ChatMessage[]) : [];
      if (history.length) {
        setOpenclawMessages(history);
      } else {
        const reply = String(data?.message || "").trim() || "No reply.";
        setOpenclawMessages((prev) => [...prev, { role: "assistant", text: reply }]);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : "OpenClaw chat failed.";
      setOpenclawError(detail);
      setOpenclawMessages((prev) => [...prev, { role: "system", text: detail }]);
    } finally {
      setOpenclawBusy(false);
    }
  };

  const surfaces = [
    { key: "manager", label: "Armorer", subtitle: "Manager" },
    ...installedAgents.map((agent) => ({
      key: `agent:${agent.alias}`,
      label: agent.alias,
      subtitle: String(agent.agent_id || "").toLowerCase() === "openclaw" ? "Real chat + dashboard" : agent.dashboard_url ? "Agent UI + commands" : "Agent commands",
    })),
  ];

  return (
    <div className="grid gap-6 xl:grid-cols-[280px_minmax(0,1fr)]">
      <aside className="space-y-4">
        <section className="overflow-hidden rounded-[28px] border border-zinc-800 bg-zinc-900/70">
          <div className="border-b border-zinc-800 bg-[radial-gradient(circle_at_top_left,_rgba(16,185,129,0.22),_transparent_50%),linear-gradient(180deg,rgba(24,24,27,0.95),rgba(24,24,27,0.7))] p-5">
            <p className="text-xs uppercase tracking-[0.28em] text-emerald-400/80">Control Plane</p>
            <h1 className="mt-2 text-3xl font-semibold tracking-tight">Agent Workspace</h1>
            <p className="mt-2 text-sm text-zinc-300">Switch between Armorer as manager and installed agents without leaving the same workspace.</p>
          </div>
          <div className="space-y-3 p-4">
            {surfaces.map((surface) => (
              <button
                key={surface.key}
                type="button"
                onClick={() => setSelectedSurface(surface.key)}
                className={`w-full rounded-2xl border px-4 py-3 text-left transition ${
                  selectedSurface === surface.key
                    ? "border-emerald-500/60 bg-emerald-950/20 text-white"
                    : "border-zinc-800 bg-zinc-950/70 text-zinc-300 hover:bg-zinc-900"
                }`}
              >
                <div className="text-sm font-semibold">{surface.label}</div>
                <div className="text-xs text-zinc-400">{surface.subtitle}</div>
              </button>
            ))}
          </div>
        </section>

        <section className="rounded-[28px] border border-zinc-800 bg-zinc-900/70 p-5">
          <label className="block text-sm text-zinc-300">
            UI token
            <input
              className="mt-2 w-full rounded-2xl border border-zinc-700 bg-zinc-950 px-4 py-3 text-sm text-zinc-100 outline-none transition focus:border-emerald-500"
              value={token}
              onChange={(e) => {
                const next = e.target.value;
                setToken(next);
                persistUiToken(next, { manual: true });
              }}
              placeholder="Required for chat and run actions"
            />
          </label>
          <div className="mt-4 rounded-2xl border border-zinc-800 bg-zinc-950/80 p-4">
            <p className="text-xs uppercase tracking-[0.22em] text-zinc-500">Manager Session</p>
            <p className="mt-2 break-all font-mono text-xs text-zinc-300">{sessionId || "initializing..."}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => {
                  if (!sessionId) return;
                  void navigator.clipboard.writeText(sessionId);
                  setCopied(true);
                }}
                className="rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
              >
                {copied ? "Copied" : "Copy Session ID"}
              </button>
              <button
                type="button"
                onClick={startFresh}
                className="rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
              >
                New Manager Chat
              </button>
            </div>
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            <Link href="/jobs" className="rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800">
              Jobs
            </Link>
            <Link href="/agents/installed" className="rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800">
              Installed
            </Link>
            <Link href="/alerts" className="rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800">
              Alerts
            </Link>
          </div>
        </section>
      </aside>

      {selectedSurface === "manager" ? (
        <section className="flex min-h-[74vh] flex-col overflow-hidden rounded-[32px] border border-zinc-800 bg-zinc-900/60 shadow-2xl shadow-black/30">
          <div className="border-b border-zinc-800 bg-[linear-gradient(180deg,rgba(39,39,42,0.92),rgba(24,24,27,0.82))] px-5 py-4">
            <div className="flex items-center justify-between gap-4">
              <div>
                <p className="text-xs uppercase tracking-[0.28em] text-zinc-500">Manager</p>
                <p className="mt-1 text-sm text-zinc-300">Armorer coordinates the system and routes you toward the right agent or action.</p>
              </div>
              <div className="flex items-center gap-2 text-xs text-zinc-400">
                <span className={`h-2.5 w-2.5 rounded-full ${managerBusy ? "bg-amber-400" : "bg-emerald-400"}`} />
                {managerBusy ? "Replying" : "Ready"}
              </div>
            </div>
          </div>

          <div ref={feedRef} className="flex-1 space-y-4 overflow-y-auto bg-[linear-gradient(180deg,rgba(10,10,10,0.15),rgba(10,10,10,0.35))] px-5 py-5">
            {managerMessages.map((message, index) => (
              <div key={`${message.role}-${index}`} className={message.role === "user" ? "flex justify-end" : "flex justify-start"}>
                <div className={bubbleClass(message.role)}>
                  <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.24em] text-zinc-400/80">
                    {message.role === "user" ? "You" : message.role === "assistant" ? "Armorer" : "System"}
                  </div>
                  <div className="whitespace-pre-wrap leading-6">{message.text}</div>
                </div>
              </div>
            ))}

            {pendingAction ? (
              <div className="flex justify-start">
                <div className="max-w-[92%] rounded-[22px] rounded-bl-md border border-emerald-700/40 bg-emerald-950/20 px-4 py-4 text-sm text-zinc-100">
                  <div className="mb-2 text-[10px] font-semibold uppercase tracking-[0.24em] text-emerald-300/80">Pending Action</div>
                  <p className="whitespace-pre-wrap text-zinc-200">{actionPrompt}</p>
                  {actionLabel === "select" && actionOptions.length ? (
                    <div className="mt-3 flex flex-wrap gap-2">
                      {actionOptions.map((option) => (
                        <button
                          key={option}
                          type="button"
                          onClick={() => {
                            setPendingAction(null);
                            void sendManagerPrompt(`UI selection: ${option}`);
                          }}
                          className="rounded-full border border-emerald-700/40 bg-zinc-950/70 px-3 py-2 text-xs font-medium text-zinc-100 hover:bg-zinc-900"
                        >
                          {option}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  {actionLabel === "confirm" ? (
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setPendingAction(null);
                          void sendManagerPrompt("UI confirmation: yes");
                        }}
                        className="rounded-full bg-emerald-600 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-500"
                      >
                        Yes
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setPendingAction(null);
                          void sendManagerPrompt("UI confirmation: no");
                        }}
                        className="rounded-full border border-zinc-700 px-4 py-2 text-xs font-medium text-zinc-100 hover:bg-zinc-800"
                      >
                        No
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>

          <div className="border-t border-zinc-800 bg-zinc-950/90 p-4">
            <div className="mb-3 flex flex-wrap gap-2">
              {STARTER_PROMPTS.map((starter) => (
                <button
                  key={starter}
                  type="button"
                  onClick={() => void sendManagerPrompt(starter)}
                  disabled={!token.trim() || managerBusy}
                  className="rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {starter}
                </button>
              ))}
            </div>
            {actionLabel === "text" ? (
              <div className="mb-3 rounded-2xl border border-amber-700/40 bg-amber-950/20 px-4 py-3 text-sm text-amber-100">
                Armorer is waiting for input: {actionPrompt}
              </div>
            ) : null}
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void sendManagerPrompt(managerPrompt);
              }}
              className="flex flex-col gap-3"
            >
              <div className="rounded-[26px] border border-zinc-700 bg-zinc-900 px-4 py-3 shadow-inner shadow-black/20">
                <textarea
                  className="min-h-24 w-full resize-none bg-transparent text-sm leading-6 text-zinc-100 outline-none placeholder:text-zinc-500"
                  value={managerPrompt}
                  onChange={(e) => setManagerPrompt(e.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      if (token.trim() && !managerBusy) void sendManagerPrompt(managerPrompt);
                    }
                  }}
                  placeholder={
                    actionLabel === "text"
                      ? "Type the value Armorer requested and press Enter"
                      : "Ask Armorer to inspect, configure, repair, or coordinate agents."
                  }
                />
              </div>
              <div className="flex justify-end">
                <button
                  disabled={!token.trim() || managerBusy || !managerPrompt.trim()}
                  className="rounded-full bg-emerald-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {managerBusy ? "Sending..." : actionLabel === "text" ? "Submit Reply" : "Send Message"}
                </button>
              </div>
            </form>
          </div>
        </section>
      ) : isOpenClawSurface && selectedAgent ? (
        <section className="grid min-h-[74vh] gap-6 xl:grid-cols-[minmax(0,1.4fr)_360px]">
          <div className="flex flex-col overflow-hidden rounded-[32px] border border-zinc-800 bg-zinc-900/60 shadow-2xl shadow-black/30">
            <div className="border-b border-zinc-800 bg-[linear-gradient(180deg,rgba(39,39,42,0.92),rgba(24,24,27,0.82))] px-5 py-4">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <p className="text-xs uppercase tracking-[0.28em] text-zinc-500">Agent Chat</p>
                  <h2 className="mt-1 text-xl font-semibold text-white">OpenClaw</h2>
                  <p className="mt-1 text-sm text-zinc-300">Real conversation turns executed through OpenClaw’s gateway-backed agent command, with transcript history loaded from the mounted session store.</p>
                </div>
                <div className="flex items-center gap-2 text-xs text-zinc-400">
                  <span className={`h-2.5 w-2.5 rounded-full ${openclawBusy ? "bg-amber-400" : "bg-emerald-400"}`} />
                  {openclawBusy ? "Replying" : "Ready"}
                </div>
              </div>
            </div>

            <div ref={feedRef} className="flex-1 space-y-4 overflow-y-auto bg-[linear-gradient(180deg,rgba(10,10,10,0.15),rgba(10,10,10,0.35))] px-5 py-5">
              {openclawMessages.map((message, index) => (
                <div key={`openclaw-${message.role}-${index}`} className={message.role === "user" ? "flex justify-end" : "flex justify-start"}>
                  <div className={bubbleClass(message.role)}>
                    <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.24em] text-zinc-400/80">
                      {message.role === "user" ? "You" : message.role === "assistant" ? "OpenClaw" : "System"}
                    </div>
                    <div className="whitespace-pre-wrap leading-6">{message.text}</div>
                  </div>
                </div>
              ))}
              {openclawBusy ? (
                <div className="flex justify-start">
                  <div className="rounded-[22px] rounded-bl-md border border-zinc-700 bg-zinc-800/90 px-4 py-3 text-sm text-zinc-200">
                    <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.24em] text-zinc-400/80">OpenClaw</div>
                    <div className="flex items-center gap-2">
                      <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400" />
                      <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400 [animation-delay:160ms]" />
                      <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400 [animation-delay:320ms]" />
                    </div>
                  </div>
                </div>
              ) : null}
            </div>

            <div className="border-t border-zinc-800 bg-zinc-950/90 p-4">
              {openclawError ? (
                <div className="mb-3 rounded-2xl border border-red-900/60 bg-red-950/20 px-4 py-3 text-sm text-red-200">
                  {openclawError}
                </div>
              ) : null}
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void sendOpenClawPrompt(openclawPrompt);
                }}
                className="flex flex-col gap-3"
              >
                <div className="rounded-[26px] border border-zinc-700 bg-zinc-900 px-4 py-3 shadow-inner shadow-black/20">
                  <textarea
                    className="min-h-24 w-full resize-none bg-transparent text-sm leading-6 text-zinc-100 outline-none placeholder:text-zinc-500"
                    value={openclawPrompt}
                    onChange={(e) => setOpenclawPrompt(e.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.shiftKey) {
                        event.preventDefault();
                        if (token.trim() && !openclawBusy) void sendOpenClawPrompt(openclawPrompt);
                      }
                    }}
                    placeholder="Message OpenClaw directly. Press Enter to send, Shift+Enter for a new line."
                  />
                </div>
                <div className="flex justify-end">
                  <button
                    disabled={!token.trim() || openclawBusy || !openclawPrompt.trim()}
                    className="rounded-full bg-emerald-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {openclawBusy ? "Sending..." : "Send Message"}
                  </button>
                </div>
              </form>
            </div>
          </div>

          <div className="space-y-4">
            <section className="rounded-[28px] border border-zinc-800 bg-zinc-900/70 p-5">
              <p className="text-xs uppercase tracking-[0.28em] text-zinc-500">OpenClaw Session</p>
              <label className="mt-3 block text-sm text-zinc-300">
                Session ID
                <input
                  className="mt-2 w-full rounded-2xl border border-zinc-700 bg-zinc-950 px-4 py-3 text-sm text-zinc-100 outline-none transition focus:border-emerald-500"
                  value={openclawSessionId}
                  onChange={(e) => setOpenclawSessionId(e.target.value)}
                  placeholder="armorer-ui-chat"
                />
              </label>
              <p className="mt-3 text-xs text-zinc-500">This maps to OpenClaw’s persisted transcript file, so you can keep or switch sessions explicitly.</p>
            </section>

            <section className="rounded-[28px] border border-zinc-800 bg-zinc-900/70 p-5">
              <p className="text-xs uppercase tracking-[0.28em] text-zinc-500">Native UI</p>
              <p className="mt-2 text-sm text-zinc-300">OpenClaw’s own dashboard stays available as a separate surface. Use it when you want the full native control UI.</p>
              {selectedAgent.dashboard_url ? (
                <Link
                  href={selectedAgent.dashboard_url}
                  target="_blank"
                  className="mt-4 inline-flex rounded-full bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-500"
                >
                  Open OpenClaw Dashboard
                </Link>
              ) : (
                <p className="mt-3 text-sm text-zinc-500">Dashboard URL not available.</p>
              )}
            </section>
          </div>
        </section>
      ) : selectedAgent && selectedThread ? (
        <section className="grid min-h-[74vh] gap-6 xl:grid-cols-[minmax(0,1.1fr)_420px]">
          <div className="overflow-hidden rounded-[32px] border border-zinc-800 bg-zinc-900/60 shadow-2xl shadow-black/30">
            <div className="border-b border-zinc-800 bg-[linear-gradient(180deg,rgba(39,39,42,0.92),rgba(24,24,27,0.82))] px-5 py-4">
              <p className="text-xs uppercase tracking-[0.28em] text-zinc-500">Agent Surface</p>
              <h2 className="mt-1 text-xl font-semibold text-white">{selectedAgent.alias}</h2>
              <p className="mt-1 text-sm text-zinc-300">
                {selectedAgent.dashboard_url
                  ? "Native dashboard on the left, Armorer-managed command thread on the right."
                  : "This agent does not expose a web dashboard. Use the command thread to interact through Armorer."}
              </p>
            </div>

            <div className="flex h-[calc(74vh-90px)] items-center justify-center px-8 text-center text-sm text-zinc-400">
              <div>
                <p>{selectedAgent.dashboard_url ? "Use the agent’s native UI in a separate tab if needed. This workspace keeps generic Armorer-managed commands here." : "No native dashboard was detected for this agent. The command thread remains available for status, doctor, configure, onboarding, and other declared commands."}</p>
                {selectedAgent.dashboard_url ? (
                  <Link
                    href={selectedAgent.dashboard_url}
                    target="_blank"
                    className="mt-4 inline-flex rounded-full border border-zinc-700 px-4 py-2 text-sm font-medium text-zinc-100 hover:bg-zinc-800"
                  >
                    Open In New Tab
                  </Link>
                ) : null}
              </div>
            </div>
          </div>

          <div className="flex flex-col overflow-hidden rounded-[32px] border border-zinc-800 bg-zinc-900/60 shadow-2xl shadow-black/30">
            <div className="border-b border-zinc-800 bg-zinc-950/80 px-5 py-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-xs uppercase tracking-[0.28em] text-zinc-500">Agent Thread</p>
                  <p className="mt-1 text-sm text-zinc-300">Chat-like command history backed by existing `/api/actions/run` jobs.</p>
                </div>
                <div className="flex items-center gap-2 text-xs text-zinc-400">
                  <span className={`h-2.5 w-2.5 rounded-full ${selectedThread.busy ? "bg-amber-400" : "bg-emerald-400"}`} />
                  {selectedThread.busy ? "Running" : "Idle"}
                </div>
              </div>
            </div>

            <div ref={feedRef} className="flex-1 space-y-4 overflow-y-auto px-4 py-4">
              {selectedThread.messages.map((message, index) => (
                <div key={`${selectedAgent.alias}-${message.role}-${index}`} className={message.role === "user" ? "flex justify-end" : "flex justify-start"}>
                  <div className={bubbleClass(message.role)}>
                    <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.24em] text-zinc-400/80">
                      {message.role === "user" ? "You" : message.role === "assistant" ? selectedAgent.alias : "System"}
                    </div>
                    <div className="whitespace-pre-wrap leading-6">{message.text}</div>
                  </div>
                </div>
              ))}

              {selectedThread.lastJob ? (
                <div className="rounded-2xl border border-zinc-800 bg-black/30 p-4 text-xs text-zinc-300">
                  <div className="font-semibold text-zinc-100">
                    Job {selectedThread.lastJob.job_id.slice(0, 8)}: {selectedThread.lastJob.status} • {selectedThread.lastJob.phase}
                  </div>
                  <div className="mt-2">{selectedThread.lastJob.message}</div>
                  {selectedThread.lastJob.recent_output?.length ? (
                    <pre className="mt-3 max-h-48 overflow-auto whitespace-pre-wrap rounded-xl bg-black/60 p-3 text-[11px] text-zinc-300">
                      {selectedThread.lastJob.recent_output.slice(-12).join("\n")}
                    </pre>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="border-t border-zinc-800 bg-zinc-950/90 p-4">
              <div className="mb-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void sendAgentCommand(selectedAgent)}
                  disabled={!token.trim() || selectedThread.busy}
                  className="rounded-full bg-emerald-600 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Run Default
                </button>
                {(selectedAgent.run_commands || []).map((entry) => {
                  const command = String(entry.command || "").trim();
                  const label = String(entry.label || command || "Run").trim();
                  return (
                    <button
                      key={`${selectedAgent.alias}-${label}-${command}`}
                      type="button"
                      onClick={() => void sendAgentCommand(selectedAgent, command)}
                      disabled={!token.trim() || selectedThread.busy}
                      className="rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void sendAgentCommand(selectedAgent, selectedThread.pendingCommand);
                }}
                className="flex flex-col gap-3"
              >
                <div className="rounded-[26px] border border-zinc-700 bg-zinc-900 px-4 py-3 shadow-inner shadow-black/20">
                  <textarea
                    className="min-h-20 w-full resize-none bg-transparent text-sm leading-6 text-zinc-100 outline-none placeholder:text-zinc-500"
                    value={selectedThread.pendingCommand}
                    onChange={(e) =>
                      updateAgentThread(selectedAgent.alias, (thread) => ({
                        ...thread,
                        pendingCommand: e.target.value,
                      }))
                    }
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.shiftKey) {
                        event.preventDefault();
                        if (token.trim() && !selectedThread.busy) void sendAgentCommand(selectedAgent, selectedThread.pendingCommand);
                      }
                    }}
                    placeholder={`Send a command to ${selectedAgent.alias}. Examples: status, doctor, configure, onboard, tui.`}
                  />
                </div>
                <div className="flex justify-end">
                  <button
                    disabled={!token.trim() || selectedThread.busy || !selectedThread.pendingCommand.trim()}
                    className="rounded-full bg-emerald-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {selectedThread.busy ? "Running..." : "Send Command"}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </section>
      ) : (
        <section className="flex min-h-[74vh] items-center justify-center rounded-[32px] border border-zinc-800 bg-zinc-900/60 text-zinc-400">
          Select a surface from the left rail.
        </section>
      )}
    </div>
  );
}
