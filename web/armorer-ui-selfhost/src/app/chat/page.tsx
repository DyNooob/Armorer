"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { Brain, Clock3, MessageSquareText, Plus, Wand2 } from "lucide-react";
import { authorizedFetch } from "@/lib/authed-fetch";
import { loadInitialUiToken } from "@/lib/ui-token";

const CHAT_SESSION_KEY = "armorer.chatSessionId";
const OPENCLAW_SESSION_KEY = "armorer.openclawSessionId";
const MANAGER_HISTORY_KEY = "armorer.managerChatHistory";
const OPENCLAW_RECENT_SESSIONS_KEY = "armorer.openclawRecentSessions";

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

type SavedSession = {
  id: string;
  title: string;
  updatedAt: number;
  messages: ChatMessage[];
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
    return "ml-auto max-w-[82%] rounded-[26px] rounded-br-lg bg-zinc-100 px-5 py-3.5 text-sm text-zinc-950 shadow-[0_12px_40px_rgba(0,0,0,0.18)]";
  }
  if (role === "assistant") {
    return "max-w-[90%] rounded-[26px] rounded-bl-lg border border-zinc-800/80 bg-zinc-900/85 px-5 py-4 text-sm text-zinc-100 shadow-[0_8px_28px_rgba(0,0,0,0.22)]";
  }
  return "mx-auto max-w-[92%] rounded-3xl border border-zinc-800/80 bg-zinc-950/85 px-5 py-4 text-sm text-zinc-300";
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

function defaultManagerMessages(): ChatMessage[] {
  return [
    {
      role: "system",
      text: "Armorer is the manager. Use this thread for orchestration, status, setup, repairs, and cross-agent coordination.",
    },
  ];
}

function deriveSessionTitle(messages: ChatMessage[]): string {
  const firstUser = messages.find((message) => message.role === "user" && message.text.trim());
  if (!firstUser) return "New manager chat";
  return firstUser.text.trim().slice(0, 52);
}

function relativeTimeLabel(timestamp: number): string {
  const diff = Math.max(0, Date.now() - timestamp);
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function historyButtonClass(active: boolean) {
  return `w-full rounded-3xl border px-4 py-3.5 text-left transition ${
    active
      ? "border-emerald-500/50 bg-emerald-950/20 text-white shadow-[0_12px_24px_rgba(16,185,129,0.12)]"
      : "border-zinc-800/80 bg-zinc-950/70 text-zinc-300 hover:border-zinc-700 hover:bg-zinc-900"
  }`;
}

function surfaceButtonClass(active: boolean) {
  return `w-full rounded-3xl border px-4 py-3.5 text-left transition ${
    active
      ? "border-emerald-500/50 bg-[linear-gradient(180deg,rgba(6,95,70,0.38),rgba(6,78,59,0.18))] text-white shadow-[0_16px_32px_rgba(16,185,129,0.12)]"
      : "border-zinc-800/80 bg-zinc-950/75 text-zinc-300 hover:border-zinc-700 hover:bg-zinc-900"
  }`;
}

function panelClass() {
  return "rounded-[32px] border border-zinc-800/80 bg-[linear-gradient(180deg,rgba(24,24,27,0.92),rgba(9,9,11,0.92))] shadow-[0_24px_80px_rgba(0,0,0,0.38)]";
}

function composerClass() {
  return "rounded-[28px] border border-zinc-800/80 bg-zinc-950/90 px-5 py-4 shadow-[0_20px_40px_rgba(0,0,0,0.28)]";
}

function extractThinkingSegments(text: string): { thinking: string[]; reply: string } {
  const source = String(text || "");
  const thinking: string[] = [];
  const thinkPattern = /<think>([\s\S]*?)<\/think>/gi;
  let reply = source.replace(thinkPattern, (_, segment: string) => {
    const trimmed = String(segment || "").trim();
    if (trimmed) thinking.push(trimmed);
    return "";
  });
  reply = reply.replace(/\n{3,}/g, "\n\n").trim();
  return { thinking, reply };
}

function MessageBubble({
  role,
  speaker,
  text,
}: {
  role: ChatMessage["role"];
  speaker: string;
  text: string;
}) {
  const { thinking, reply } = extractThinkingSegments(text);
  const showMainBubble = Boolean(reply) || !thinking.length;

  return (
    <div className={`flex flex-col gap-2.5 ${role === "user" ? "items-end" : "items-start"}`}>
      {thinking.map((segment, index) => (
        <div
          key={`${speaker}-thinking-${index}`}
          className="max-w-[88%] rounded-[24px] border border-sky-500/20 bg-sky-950/20 px-5 py-4 text-sm text-sky-50 shadow-lg shadow-sky-950/10"
        >
          <div className="mb-2 inline-flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[0.24em] text-sky-200/80">
            <Brain className="h-3.5 w-3.5" />
            Thinking
          </div>
          <div className="whitespace-pre-wrap leading-6 text-sky-50/90">{segment}</div>
        </div>
      ))}
      {showMainBubble ? (
        <div className={bubbleClass(role)}>
          <div className={`mb-1.5 text-[10px] font-semibold uppercase tracking-[0.24em] ${role === "user" ? "text-zinc-600" : "text-zinc-400/80"}`}>{speaker}</div>
          <div className="whitespace-pre-wrap leading-6">{reply || text}</div>
        </div>
      ) : null}
    </div>
  );
}

export default function ChatPage() {
  const [token, setToken] = useState("");
  const [sessionId, setSessionId] = useState("");
  const [installedAgents, setInstalledAgents] = useState<InstalledAgent[]>([]);
  const [selectedSurface, setSelectedSurface] = useState("manager");

  const [managerMessages, setManagerMessages] = useState<ChatMessage[]>(defaultManagerMessages);
  const [managerSessions, setManagerSessions] = useState<SavedSession[]>([]);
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
  const [openclawRecentSessions, setOpenclawRecentSessions] = useState<string[]>([]);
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
      const rawManagerSessions = JSON.parse(localStorage.getItem(MANAGER_HISTORY_KEY) || "[]");
      const storedManagerSessions = Array.isArray(rawManagerSessions) ? rawManagerSessions as SavedSession[] : [];
      setManagerSessions(storedManagerSessions);
      const matchingManagerSession = storedManagerSessions.find((entry) => entry.id === remembered);
      setManagerMessages(
        matchingManagerSession?.messages?.length ? matchingManagerSession.messages : defaultManagerMessages(),
      );

      const rememberedOpenClaw = localStorage.getItem(OPENCLAW_SESSION_KEY) || "armorer-ui-chat";
      setOpenclawSessionId(rememberedOpenClaw);
      const rawOpenClawSessions = JSON.parse(localStorage.getItem(OPENCLAW_RECENT_SESSIONS_KEY) || "[]");
      const storedOpenClawSessions = Array.isArray(rawOpenClawSessions)
        ? rawOpenClawSessions.map((value) => String(value || "").trim()).filter(Boolean)
        : [];
      const nextRecentSessions = [
        rememberedOpenClaw,
        ...storedOpenClawSessions.filter((value) => value !== rememberedOpenClaw),
      ].slice(0, 10);
      setOpenclawRecentSessions(nextRecentSessions);
      localStorage.setItem(OPENCLAW_RECENT_SESSIONS_KEY, JSON.stringify(nextRecentSessions));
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
      const nextRecentSessions = [
        openclawSessionId,
        ...openclawRecentSessions.filter((value) => value !== openclawSessionId),
      ].filter(Boolean).slice(0, 10);
      setOpenclawRecentSessions(nextRecentSessions);
      localStorage.setItem(OPENCLAW_RECENT_SESSIONS_KEY, JSON.stringify(nextRecentSessions));
    } catch {
      // Ignore storage errors and keep the in-memory value.
    }
  }, [openclawSessionId]);

  useEffect(() => {
    if (!sessionId) return;
    const nextSession: SavedSession = {
      id: sessionId,
      title: deriveSessionTitle(managerMessages),
      updatedAt: Date.now(),
      messages: managerMessages,
    };
    setManagerSessions((current) => {
      const nextSessions = [
        nextSession,
        ...current.filter((entry) => entry.id !== sessionId),
      ].slice(0, 12);
      try {
        localStorage.setItem(MANAGER_HISTORY_KEY, JSON.stringify(nextSessions));
      } catch {
        // Ignore persistence errors and keep the in-memory state.
      }
      return nextSessions;
    });
    try {
      localStorage.setItem(CHAT_SESSION_KEY, sessionId);
    } catch {
      // Ignore persistence errors and keep the in-memory state.
    }
  }, [managerMessages, sessionId]);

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
  }, [selectedSurface, managerMessages, pendingAction, managerBusy, openclawMessages, openclawBusy, agentThreads]);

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

  const switchManagerSession = (nextSessionId: string) => {
    const found = managerSessions.find((entry) => entry.id === nextSessionId);
    setSessionId(nextSessionId);
    setManagerMessages(found?.messages?.length ? found.messages : defaultManagerMessages());
    setPendingAction(null);
    setManagerPrompt("");
    try {
      localStorage.setItem(CHAT_SESSION_KEY, nextSessionId);
    } catch {
      // Ignore storage errors and keep the in-memory value.
    }
  };

  const startFresh = () => {
    const next = makeSessionId();
    setSessionId(next);
    setManagerMessages([
      {
        role: "system",
        text: "Started a new manager session. Previous history remains available in the chat history rail.",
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

  const startFreshOpenClawSession = () => {
    setOpenclawSessionId(`openclaw-${makeSessionId()}`);
    setOpenclawMessages([
      {
        role: "system",
        text: "Started a new OpenClaw chat. The previous transcript remains available in recent sessions.",
      },
    ]);
    setOpenclawError("");
    setOpenclawPrompt("");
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
  const visibleManagerHistory = managerSessions.filter((entry) => entry.messages?.length);
  const viewportPanelClass = "h-[calc(100vh-7.5rem)] min-h-[680px]";

  return (
    <div className="grid gap-6 xl:grid-cols-[320px_minmax(0,1fr)]">
      <aside className="space-y-4 xl:sticky xl:top-6 xl:max-h-[calc(100vh-7.5rem)] xl:self-start xl:overflow-y-auto xl:pr-1">
        <section className={`${panelClass()} overflow-hidden`}>
          <div className="border-b border-zinc-800/80 bg-[radial-gradient(circle_at_top_left,_rgba(16,185,129,0.16),_transparent_44%),linear-gradient(180deg,rgba(24,24,27,0.96),rgba(24,24,27,0.82))] p-6">
            <p className="text-[11px] uppercase tracking-[0.32em] text-emerald-400/80">Armorer Chat</p>
            <h1 className="mt-3 text-[2rem] font-semibold tracking-tight text-white">Conversations</h1>
            <p className="mt-2 max-w-sm text-sm leading-6 text-zinc-300">
              A cleaner shared workspace for orchestration, agent threads, and OpenClaw’s live chat surface.
            </p>
          </div>
          <div className="space-y-3 p-4">
            <button
              type="button"
              onClick={startFresh}
              className="inline-flex w-full items-center justify-center gap-2 rounded-3xl bg-emerald-600 px-4 py-3 text-sm font-medium text-white transition hover:bg-emerald-500"
            >
              <Plus className="h-4 w-4" />
              New Manager Chat
            </button>
            {surfaces.map((surface) => (
              <button
                key={surface.key}
                type="button"
                onClick={() => setSelectedSurface(surface.key)}
                className={surfaceButtonClass(selectedSurface === surface.key)}
              >
                <div className="text-sm font-semibold">{surface.label}</div>
                <div className="mt-1 text-xs text-zinc-400">{surface.subtitle}</div>
              </button>
            ))}
          </div>
        </section>

        <section className={`${panelClass()} p-5`}>
          <div className="rounded-3xl border border-zinc-800/80 bg-zinc-950/80 p-4 text-sm leading-6 text-zinc-400">
            Chat authentication is managed automatically. If you ever need a manual UI token override, use{" "}
            <Link href="/settings?tab=advanced" className="text-emerald-300 hover:text-emerald-200">
              Advanced settings
            </Link>.
          </div>
          <div className="mt-4 rounded-3xl border border-zinc-800/80 bg-zinc-950/80 p-4">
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
            </div>
          </div>
          <div className="mt-4 rounded-3xl border border-zinc-800/80 bg-zinc-950/80 p-4">
            <div className="flex items-center gap-2 text-xs uppercase tracking-[0.22em] text-zinc-500">
              <Clock3 className="h-3.5 w-3.5" />
              Recent Manager Chats
            </div>
            <div className="mt-3 space-y-2">
              {visibleManagerHistory.length ? (
                visibleManagerHistory.slice(0, 6).map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    onClick={() => switchManagerSession(entry.id)}
                    className={historyButtonClass(entry.id === sessionId)}
                  >
                    <div className="truncate text-sm font-medium">{entry.title || "Manager chat"}</div>
                    <div className="mt-1 flex items-center justify-between gap-3 text-xs text-zinc-400">
                      <span className="truncate">{entry.messages.length} messages</span>
                      <span>{relativeTimeLabel(entry.updatedAt)}</span>
                    </div>
                  </button>
                ))
              ) : (
                <div className="rounded-3xl border border-dashed border-zinc-800 px-4 py-5 text-sm text-zinc-500">
                  Your recent manager conversations will appear here.
                </div>
              )}
            </div>
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            <Link href="/jobs" className="rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800">
              Jobs
            </Link>
            <Link href="/agents/installed" className="rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800">
              Your Agents
            </Link>
            <Link href="/alerts" className="rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800">
              Alerts
            </Link>
          </div>
        </section>
      </aside>

      {selectedSurface === "manager" ? (
        <section className={`flex ${viewportPanelClass} flex-col overflow-hidden ${panelClass()}`}>
          <div className="border-b border-zinc-800/80 bg-[linear-gradient(180deg,rgba(39,39,42,0.92),rgba(24,24,27,0.82))] px-6 py-5">
            <div className="flex items-center justify-between gap-4">
              <div>
                <p className="text-xs uppercase tracking-[0.28em] text-zinc-500">Manager</p>
                <h2 className="mt-1 text-2xl font-semibold text-white">Armorer Manager</h2>
                <p className="mt-1 text-sm text-zinc-300">A general-purpose control thread for status, setup, repair, and multi-agent coordination.</p>
              </div>
              <div className="flex items-center gap-3">
                <div className="flex items-center gap-2 text-xs text-zinc-400">
                  <span className={`h-2.5 w-2.5 rounded-full ${managerBusy ? "bg-amber-400" : "bg-emerald-400"}`} />
                  {managerBusy ? "Replying" : "Ready"}
                </div>
              </div>
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-2 text-xs text-zinc-400">
              <span className="inline-flex items-center gap-2 rounded-full border border-zinc-700 bg-zinc-950/50 px-3 py-1.5">
                <MessageSquareText className="h-3.5 w-3.5" />
                Session {sessionId ? sessionId.slice(0, 8) : "loading"}
              </span>
              <span className="inline-flex items-center gap-2 rounded-full border border-zinc-700 bg-zinc-950/50 px-3 py-1.5">
                <Wand2 className="h-3.5 w-3.5" />
                {pendingAction ? "Waiting for your input" : "Free-form orchestration"}
              </span>
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              {STARTER_PROMPTS.map((starter) => (
                <button
                  key={starter}
                  type="button"
                  onClick={() => void sendManagerPrompt(starter)}
                  disabled={managerBusy}
                  className="rounded-full border border-zinc-700 bg-zinc-950/60 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {starter}
                </button>
              ))}
            </div>
          </div>

          <div ref={feedRef} className="flex-1 overflow-y-auto bg-[radial-gradient(circle_at_top,_rgba(16,185,129,0.08),_transparent_26%),linear-gradient(180deg,rgba(10,10,10,0.06),rgba(10,10,10,0.28))] px-4 py-6 sm:px-6">
            <div className="flex w-full flex-col gap-5">
              {managerMessages.map((message, index) => (
                <div key={`${message.role}-${index}`} className={message.role === "user" ? "flex justify-end" : "flex justify-start"}>
                  <MessageBubble
                    role={message.role}
                    speaker={message.role === "user" ? "You" : message.role === "assistant" ? "Armorer" : "System"}
                    text={message.text}
                  />
                </div>
              ))}

              {pendingAction ? (
                <div className="flex justify-start">
                  <div className="max-w-[92%] rounded-[26px] rounded-bl-lg border border-emerald-700/40 bg-emerald-950/20 px-5 py-4 text-sm text-zinc-100">
                    <div className="mb-2 text-[10px] font-semibold uppercase tracking-[0.24em] text-emerald-300/80">Pending Action</div>
                    <p className="whitespace-pre-wrap leading-6 text-zinc-200">{actionPrompt}</p>
                    {actionLabel === "select" && actionOptions.length ? (
                      <div className="mt-4 flex flex-wrap gap-2">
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
                      <div className="mt-4 flex flex-wrap gap-2">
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
          </div>

          <div className="border-t border-zinc-800/80 bg-zinc-950/92 px-4 py-5 sm:px-6">
            <div className="w-full">
              {actionLabel === "text" ? (
                <div className="mb-3 rounded-3xl border border-amber-700/40 bg-amber-950/20 px-4 py-3 text-sm text-amber-100">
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
                <div className={composerClass()}>
                  <textarea
                    className="min-h-28 w-full resize-none bg-transparent text-[15px] leading-7 text-zinc-100 outline-none placeholder:text-zinc-500"
                    value={managerPrompt}
                      onChange={(e) => setManagerPrompt(e.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.shiftKey) {
                          event.preventDefault();
                          if (!managerBusy) void sendManagerPrompt(managerPrompt);
                        }
                      }}
                    placeholder={
                      actionLabel === "text"
                        ? "Type the value Armorer requested and press Enter"
                        : "Message Armorer about setup, repairs, agent coordination, or runtime questions."
                    }
                  />
                  <div className="mt-3 flex items-center justify-between gap-3">
                    <p className="text-xs text-zinc-500">Enter sends. Shift+Enter adds a new line.</p>
                    <button
                      disabled={managerBusy || !managerPrompt.trim()}
                      className="rounded-full bg-emerald-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {managerBusy ? "Sending..." : actionLabel === "text" ? "Submit Reply" : "Send Message"}
                    </button>
                  </div>
                </div>
              </form>
            </div>
          </div>
        </section>
      ) : isOpenClawSurface && selectedAgent ? (
        <section className={`grid ${viewportPanelClass} gap-6 xl:grid-cols-[minmax(0,1.45fr)_340px]`}>
          <div className={`flex min-h-0 flex-col overflow-hidden ${panelClass()}`}>
            <div className="border-b border-zinc-800/80 bg-[linear-gradient(180deg,rgba(39,39,42,0.92),rgba(24,24,27,0.82))] px-6 py-5">
              <div className="flex items-center justify-between gap-4">
                <div>
                  <p className="text-xs uppercase tracking-[0.28em] text-zinc-500">Agent Chat</p>
                  <h2 className="mt-1 text-2xl font-semibold text-white">OpenClaw</h2>
                  <p className="mt-1 text-sm text-zinc-300">A direct live thread backed by OpenClaw’s real session store, with the native dashboard still one click away.</p>
                </div>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={startFreshOpenClawSession}
                    className="inline-flex items-center gap-2 rounded-full border border-zinc-700 bg-zinc-950/70 px-3 py-2 text-xs font-medium text-zinc-100 hover:bg-zinc-800"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    New Chat
                  </button>
                  <div className="flex items-center gap-2 text-xs text-zinc-400">
                    <span className={`h-2.5 w-2.5 rounded-full ${openclawBusy ? "bg-amber-400" : "bg-emerald-400"}`} />
                    {openclawBusy ? "Replying" : "Ready"}
                  </div>
                </div>
              </div>
            </div>

            <div ref={feedRef} className="flex-1 overflow-y-auto bg-[radial-gradient(circle_at_top,_rgba(16,185,129,0.08),_transparent_26%),linear-gradient(180deg,rgba(10,10,10,0.06),rgba(10,10,10,0.28))] px-4 py-6 sm:px-6">
              <div className="flex w-full flex-col gap-5">
                {openclawMessages.map((message, index) => (
                  <div key={`openclaw-${message.role}-${index}`} className={message.role === "user" ? "flex justify-end" : "flex justify-start"}>
                    <MessageBubble
                      role={message.role}
                      speaker={message.role === "user" ? "You" : message.role === "assistant" ? "OpenClaw" : "System"}
                      text={message.text}
                    />
                  </div>
                ))}
                {openclawBusy ? (
                  <div className="flex justify-start">
                    <div className="rounded-[26px] rounded-bl-lg border border-zinc-700 bg-zinc-900/90 px-5 py-4 text-sm text-zinc-200">
                      <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.24em] text-zinc-400/80">OpenClaw</div>
                      <div className="flex items-center gap-2">
                        <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400" />
                        <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400 [animation-delay:160ms]" />
                        <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400 [animation-delay:320ms]" />
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
            </div>

            <div className="border-t border-zinc-800/80 bg-zinc-950/92 px-4 py-5 sm:px-6">
              <div className="w-full">
              {openclawError ? (
                <div className="mb-3 rounded-3xl border border-red-900/60 bg-red-950/20 px-4 py-3 text-sm text-red-200">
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
                <div className={composerClass()}>
                  <textarea
                    className="min-h-28 w-full resize-none bg-transparent text-[15px] leading-7 text-zinc-100 outline-none placeholder:text-zinc-500"
                    value={openclawPrompt}
                    onChange={(e) => setOpenclawPrompt(e.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.shiftKey) {
                        event.preventDefault();
                        if (!openclawBusy) void sendOpenClawPrompt(openclawPrompt);
                      }
                    }}
                    placeholder="Message OpenClaw directly. Press Enter to send, Shift+Enter for a new line."
                  />
                  <div className="mt-3 flex items-center justify-between gap-3">
                    <p className="text-xs text-zinc-500">Enter sends. Shift+Enter adds a new line.</p>
                    <button
                      disabled={openclawBusy || !openclawPrompt.trim()}
                      className="rounded-full bg-emerald-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {openclawBusy ? "Sending..." : "Send Message"}
                    </button>
                  </div>
                </div>
              </form>
              </div>
            </div>
          </div>

          <div className="min-h-0 space-y-4 overflow-y-auto pr-1">
            <section className={`${panelClass()} p-5`}>
              <p className="text-xs uppercase tracking-[0.28em] text-zinc-500">OpenClaw Session</p>
              <label className="mt-3 block text-sm text-zinc-300">
                Session ID
                <input
                  className="mt-2 w-full rounded-3xl border border-zinc-700 bg-zinc-950 px-4 py-3 text-sm text-zinc-100 outline-none transition focus:border-emerald-500"
                  value={openclawSessionId}
                  onChange={(e) => setOpenclawSessionId(e.target.value)}
                  placeholder="armorer-ui-chat"
                />
              </label>
              <p className="mt-3 text-xs text-zinc-500">This maps to OpenClaw’s persisted transcript file, so you can keep or switch sessions explicitly.</p>
            </section>

            <section className={`${panelClass()} p-5`}>
              <div className="flex items-center gap-2 text-xs uppercase tracking-[0.28em] text-zinc-500">
                <Clock3 className="h-3.5 w-3.5" />
                Recent OpenClaw Sessions
              </div>
              <div className="mt-3 space-y-2">
                {openclawRecentSessions.length ? (
                  openclawRecentSessions.map((value) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setOpenclawSessionId(value)}
                      className={historyButtonClass(value === openclawSessionId)}
                    >
                      <div className="truncate text-sm font-medium">{value}</div>
                      <div className="mt-1 text-xs text-zinc-400">Switch transcript</div>
                    </button>
                  ))
                ) : (
                  <div className="rounded-3xl border border-dashed border-zinc-800 px-4 py-5 text-sm text-zinc-500">
                    OpenClaw sessions you use here will be saved for quick switching.
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={startFreshOpenClawSession}
                className="mt-3 inline-flex items-center gap-2 rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
              >
                <Plus className="h-3.5 w-3.5" />
                New OpenClaw Session
              </button>
            </section>

            <section className={`${panelClass()} p-5`}>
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
        <section className={`grid ${viewportPanelClass} gap-6 xl:grid-cols-[minmax(0,1.1fr)_420px]`}>
          <div className={`min-h-0 overflow-hidden ${panelClass()}`}>
            <div className="border-b border-zinc-800/80 bg-[linear-gradient(180deg,rgba(39,39,42,0.92),rgba(24,24,27,0.82))] px-6 py-5">
              <p className="text-xs uppercase tracking-[0.28em] text-zinc-500">Agent Surface</p>
              <h2 className="mt-1 text-2xl font-semibold text-white">{selectedAgent.alias}</h2>
              <p className="mt-1 text-sm text-zinc-300">
                {selectedAgent.dashboard_url
                  ? "Native dashboard on the left, Armorer-managed command thread on the right."
                  : "This agent does not expose a web dashboard. Use the command thread to interact through Armorer."}
              </p>
            </div>

            <div className="flex h-full items-center justify-center px-8 text-center text-sm text-zinc-400">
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

          <div className={`flex min-h-0 flex-col overflow-hidden ${panelClass()}`}>
            <div className="border-b border-zinc-800/80 bg-zinc-950/80 px-5 py-4">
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

            <div ref={feedRef} className="flex-1 overflow-y-auto px-4 py-5 sm:px-5">
              <div className="flex flex-col gap-4">
                {selectedThread.messages.map((message, index) => (
                  <div key={`${selectedAgent.alias}-${message.role}-${index}`} className={message.role === "user" ? "flex justify-end" : "flex justify-start"}>
                    <MessageBubble
                      role={message.role}
                      speaker={message.role === "user" ? "You" : message.role === "assistant" ? selectedAgent.alias : "System"}
                      text={message.text}
                    />
                  </div>
                ))}

                {selectedThread.lastJob ? (
                  <div className="rounded-3xl border border-zinc-800 bg-black/30 p-4 text-xs text-zinc-300">
                    <div className="font-semibold text-zinc-100">
                      Job {selectedThread.lastJob.job_id.slice(0, 8)}: {selectedThread.lastJob.status} • {selectedThread.lastJob.phase}
                    </div>
                    <div className="mt-2">{selectedThread.lastJob.message}</div>
                    {selectedThread.lastJob.recent_output?.length ? (
                      <pre className="mt-3 max-h-48 overflow-auto whitespace-pre-wrap rounded-2xl bg-black/60 p-3 text-[11px] text-zinc-300">
                        {selectedThread.lastJob.recent_output.slice(-12).join("\n")}
                      </pre>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>

            <div className="border-t border-zinc-800 bg-zinc-950/90 p-4">
              <div className="mb-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void sendAgentCommand(selectedAgent)}
                  disabled={selectedThread.busy}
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
                      disabled={selectedThread.busy}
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
                <div className={composerClass()}>
                  <textarea
                    className="min-h-24 w-full resize-none bg-transparent text-[15px] leading-7 text-zinc-100 outline-none placeholder:text-zinc-500"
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
                        if (!selectedThread.busy) void sendAgentCommand(selectedAgent, selectedThread.pendingCommand);
                      }
                    }}
                    placeholder={`Send a command to ${selectedAgent.alias}. Examples: status, doctor, configure, onboard, tui.`}
                  />
                  <div className="mt-3 flex items-center justify-between gap-3">
                    <p className="text-xs text-zinc-500">Enter sends. Shift+Enter adds a new line.</p>
                    <button
                      disabled={selectedThread.busy || !selectedThread.pendingCommand.trim()}
                      className="rounded-full bg-emerald-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {selectedThread.busy ? "Running..." : "Send Command"}
                    </button>
                  </div>
                </div>
              </form>
            </div>
          </div>
        </section>
      ) : (
        <section className={`flex ${viewportPanelClass} items-center justify-center text-zinc-400 ${panelClass()}`}>
          Select a surface from the left rail.
        </section>
      )}
    </div>
  );
}
