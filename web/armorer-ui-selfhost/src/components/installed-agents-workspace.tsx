"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  LoaderCircle,
  MessageSquareShare,
  Settings2,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import { authorizedFetch } from "@/lib/authed-fetch";
import { CodexLoginCard } from "@/components/codex-login-card";
import { loadInitialUiToken } from "@/lib/ui-token";

const PENDING_INSTALL_KEY = "armorer.pendingInstall";

type OpenClawSetupState = {
  requires_setup: boolean;
  provider: string;
  model: string;
  provider_credential_present: boolean;
  enabled_channels: string[];
  enabled_skills: string[];
  telegram_ready: boolean;
  telegram_bot_handle?: string;
  telegram_bot_username?: string;
  telegram_bot_name?: string;
  access_mode?: "local" | "remote_tailscale";
  remote_host?: string;
  remote_magicdns_name?: string;
  dashboard_ready?: boolean;
  tailscale?: TailscaleState;
};

type InstalledAgentSetupState = Partial<OpenClawSetupState> & {
  requires_setup: boolean;
};

type TailscaleState = {
  configured: boolean;
  local_available: boolean;
  local_logged_in: boolean;
  remote_available: boolean;
  remote_logged_in: boolean;
  remote_magicdns_name: string;
  tailnet_name: string;
  reachable: boolean;
  serve_enabled: boolean;
  serve_configured: boolean;
  serve_enable_url: string;
  last_check_error: string;
};

type InstalledAgent = {
  alias: string;
  agent_id: string;
  install_type?: string;
  install_path: string;
  description: string;
  run_commands: Array<Record<string, string>>;
  channels_enabled: string[];
  skills_enabled: string[];
  status?: {
    state?: string;
    summary?: string;
    health?: string;
    container_statuses?: string[];
    child_containers?: Array<{
      id?: string;
      name?: string;
      status?: string;
      confident?: boolean;
      reason?: string;
    }>;
  };
  dashboard_url?: string;
  dashboard_ready?: boolean;
  dashboard_secure?: boolean;
  dashboard_requires_secure_context?: boolean;
  dashboard_block_reason?: string;
  access_mode?: "local" | "remote_tailscale";
  remote_host?: string;
  remote_magicdns_name?: string;
  tailscale?: TailscaleState | null;
  guard?: {
    available?: boolean;
    enabled?: boolean;
    mcp_proxy_enabled?: boolean;
    binary_path?: string;
    version?: string;
    last_error?: string;
  };
  setup?: InstalledAgentSetupState;
};

type InstalledAgentsPayload = {
  count: number;
  agents: InstalledAgent[];
};

type JobPayload = {
  job_id: string;
  status: string;
  phase: string;
  message: string;
  recent_output?: string[];
  result?: {
    stdout_tail?: string;
  };
};

type PendingInstall = {
  jobId: string;
  agentId: string;
  alias: string;
  autoSetup?: boolean;
  setupJobId?: string;
  stage?: "install" | "setup";
};

type PendingUninstall = {
  jobId: string;
  alias: string;
};

type OpenClawSetupContext = {
  current_config: {
    primary_provider: string;
    default_model: string;
    enabled_channels: string[];
    enabled_skills: string[];
    web_search_provider: string;
    access_mode?: "local" | "remote_tailscale";
    remote_host?: string;
    remote_magicdns_name?: string;
  };
  options: {
    providers: string[];
    provider_default_models: Record<string, string>;
    provider_models: Record<string, string[]>;
    provider_discovery_error?: string;
    skills: Array<{
      key: string;
      name: string;
      description: string;
      ready: boolean;
      missing_env: string[];
      missing_bins: string[];
      install_help: string[];
    }>;
    access_modes?: Array<"local" | "remote_tailscale">;
  };
};

type OpenClawSetupPayload = {
  ok: boolean;
  setup: OpenClawSetupState;
  context: OpenClawSetupContext;
  armorer_telegram_identity: {
    available: boolean;
    alert_chat_id: string;
    admin_chat_ids: string[];
    admin_user_ids: string[];
  };
  pending_pairings: Array<{
    code?: string;
  }>;
  tailscale?: TailscaleState;
};

type OpenClawSetupForm = {
  provider: string;
  model: string;
  providerApiKey: string;
  telegramEnabled: boolean;
  telegramBotToken: string;
  reuseArmorerTelegramIdentity: boolean;
  enabledSkills: string[];
  webSearchProvider: string;
  webSearchApiKey: string;
  pairingCode: string;
  accessMode: "local" | "remote_tailscale";
  remoteHost: string;
};

type NanoClawSetupPayload = {
  ok: boolean;
  agent: string;
  install_path: string;
  runtime: {
    state?: string;
    summary?: string;
    started_at?: number | null;
  };
  docker: {
    available: boolean;
    running: boolean;
    message: string;
  };
  database: {
    present: boolean;
    users: number;
    agent_groups: number;
    messaging_group_agents: number;
    cli_display_name?: string;
    error?: string;
  };
  model_config: {
    provider: string;
    model: string;
    assistant_name: string;
    provider_credential_present: boolean;
  };
  channels: {
    enabled: string[];
    options: Array<{
      key: string;
      name: string;
      description: string;
      configured: boolean;
      setup_mode: string;
    }>;
  };
  options: {
    providers: string[];
    provider_default_models: Record<string, string>;
    provider_models: Record<string, string[]>;
  };
  environment: {
    env_file_present: boolean;
    timezone: string;
    credential_gateway?: string;
    vault_provider?: string;
  };
  setup: {
    requires_setup: boolean;
    cli_agent_ready: boolean;
    container_ready: boolean;
    service_managed_by_armorer: boolean;
    child_containers: Array<{
      id?: string;
      name?: string;
      status?: string;
      confident?: boolean;
      reason?: string;
    }>;
  };
  defaults: {
    display_name: string;
    agent_name: string;
    provider: string;
    model: string;
    enabled_channels: string[];
    timezone: string;
    build_container: boolean;
    init_cli_agent: boolean;
    setup_service: boolean;
  };
};

type NanoClawSetupForm = {
  displayName: string;
  agentName: string;
  provider: string;
  model: string;
  providerApiKey: string;
  anthropicApiKey: string;
  anthropicBaseUrl: string;
  enabledChannels: string[];
  telegramBotToken: string;
  slackBotToken: string;
  slackSigningSecret: string;
  discordBotToken: string;
  discordApplicationId: string;
  discordPublicKey: string;
  timezone: string;
  buildContainer: boolean;
  initCliAgent: boolean;
  setupService: boolean;
};

type InstalledAgentsWorkspaceProps = {
  detailAlias?: string;
};

function panelClass() {
  return "rounded-xl border border-zinc-800/80 bg-zinc-950/45 shadow-[0_12px_36px_rgba(0,0,0,0.18)]";
}

const setupLoadStages = [
  {
    title: "Connect",
    detail: "Loading the installed agent and UI session.",
  },
  {
    title: "Runtime",
    detail: "Checking OpenClaw and Docker health.",
  },
  {
    title: "Models",
    detail: "Preparing provider and model choices.",
  },
  {
    title: "Secrets",
    detail: "Checking saved credentials and channels.",
  },
  {
    title: "Ready",
    detail: "Building the guided setup form.",
  },
];

function SetupLoadingCard({
  alias,
  stageIndex,
  message,
}: {
  alias: string;
  stageIndex: number;
  message?: string;
}) {
  const clampedStage = Math.min(Math.max(stageIndex, 0), setupLoadStages.length - 1);
  const progress = `${((clampedStage + 1) / setupLoadStages.length) * 100}%`;
  return (
    <div className="mt-6 rounded-[24px] border border-zinc-800/80 bg-zinc-950/55 p-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">OpenClaw setup</div>
          <h3 className="mt-2 text-[1.15rem] font-semibold tracking-tight text-zinc-50">Preparing setup for {alias}</h3>
          <p className="mt-2 max-w-2xl text-sm leading-7 text-zinc-400">
            Armorer is doing a live setup read before showing editable settings. Fresh installs can take a moment while OpenClaw warms up.
          </p>
        </div>
        <LoaderCircle className="h-5 w-5 animate-spin text-emerald-300" />
      </div>
      <div className="mt-5 h-1.5 overflow-hidden rounded-full bg-zinc-900">
        <div
          className="h-full rounded-full bg-[linear-gradient(90deg,#34d399,#a7f3d0)] transition-all duration-500"
          style={{ width: progress }}
        />
      </div>
      <div className="mt-5 grid gap-2 md:grid-cols-5">
        {setupLoadStages.map((stage, index) => {
          const done = index < clampedStage;
          const active = index === clampedStage;
          return (
            <div
              key={stage.title}
              className={`rounded-2xl border p-3 ${
                active
                  ? "border-emerald-400/30 bg-emerald-400/10"
                  : done
                    ? "border-emerald-500/15 bg-emerald-500/[0.04]"
                    : "border-zinc-800 bg-black/20"
              }`}
            >
              <div className="flex items-center gap-2">
                {done ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-300" />
                ) : active ? (
                  <LoaderCircle className="h-4 w-4 animate-spin text-emerald-300" />
                ) : (
                  <span className="h-2 w-2 rounded-full bg-zinc-700" />
                )}
                <span className="text-xs font-semibold text-zinc-200">{stage.title}</span>
              </div>
              <p className="mt-2 text-xs leading-5 text-zinc-500">{stage.detail}</p>
            </div>
          );
        })}
      </div>
      {message ? (
        <div className="mt-4 rounded-2xl border border-amber-500/20 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
          {message}
        </div>
      ) : null}
    </div>
  );
}

function statusPill(label: string, tone: "good" | "warn" | "neutral" = "neutral") {
  const toneClass =
    tone === "good"
      ? "border-emerald-500/20 bg-emerald-500/10 text-emerald-200"
      : tone === "warn"
        ? "border-amber-500/20 bg-amber-500/10 text-amber-200"
        : "border-zinc-700 bg-zinc-900/80 text-zinc-300";
  return <span className={`rounded-full border px-3 py-1 text-xs font-medium ${toneClass}`}>{label}</span>;
}

function agentStatusTone(status?: InstalledAgent["status"]): "good" | "warn" | "neutral" {
  const health = String(status?.health || "").toLowerCase();
  const state = String(status?.state || "").toLowerCase();
  if (["healthy", "running"].includes(health) || state === "running") return "good";
  if (["starting", "degraded", "partial", "stopped", "down", "unhealthy", "not_running"].includes(health) || ["partial", "stopped", "not_running"].includes(state)) {
    return "warn";
  }
  return "neutral";
}

function agentStatusLabel(status?: InstalledAgent["status"]): string {
  const state = String(status?.state || "").toLowerCase();
  const health = String(status?.health || "").toLowerCase();
  if (state === "running") return "Running";
  if (state === "partial") return "Needs attention";
  if (state === "stopped" || state === "not_running") return "Offline";
  if (health === "starting") return "Starting";
  return "Status unavailable";
}

function agentIsRunning(status?: InstalledAgent["status"]): boolean {
  const state = String(status?.state || "").toLowerCase();
  const health = String(status?.health || "").toLowerCase();
  return state === "running" || health === "running" || health === "healthy";
}

function installStepState(activePhase: string, step: "prepare" | "install" | "verify" | "setup"): "done" | "current" | "pending" {
  const order = ["prepare", "install", "verify", "setup"];
  const currentIndex = Math.max(order.indexOf(activePhase), 0);
  const stepIndex = order.indexOf(step);
  if (stepIndex < currentIndex) return "done";
  if (stepIndex === currentIndex) return "current";
  return "pending";
}

function installPhaseKey(job?: JobPayload | null): "prepare" | "install" | "verify" | "setup" {
  const phase = String(job?.phase || "").toLowerCase();
  const message = String(job?.message || "").toLowerCase();
  if (phase.includes("verify") || message.includes("verify")) return "verify";
  if (phase.includes("install") || phase.includes("clone") || message.includes("install")) return "install";
  if (phase.includes("setup") || message.includes("setup")) return "setup";
  return "prepare";
}

function installHeadline(job?: JobPayload | null, agentId?: string): string {
  const phase = installPhaseKey(job);
  if (phase === "install") return "Installing files and managed services";
  if (phase === "verify") return "Checking runtime health";
  if (phase === "setup") return "Finishing setup handoff";
  return `Preparing ${agentId || "agent"} for managed install`;
}

function installSummary(job?: JobPayload | null, alias?: string): string {
  const failure = installFailureSummary(job);
  if (failure) return failure;
  const phase = installPhaseKey(job);
  if (phase === "install") return `${alias || "This agent"} is being installed by Armorer. You can keep browsing while this runs in the background.`;
  if (phase === "verify") return "Armorer is verifying that the install completed cleanly before it appears as ready.";
  if (phase === "setup") return "Install is almost done. Armorer will bring you into setup automatically when it is ready.";
  return "Armorer is preparing the environment and starting the install job.";
}

function installFailureSummary(job?: JobPayload | null): string {
  const status = String(job?.status || "").toLowerCase();
  if (status !== "failed") return "";

  const lines = [
    ...(job?.recent_output || []),
    String(job?.result?.stdout_tail || ""),
    String(job?.message || ""),
  ]
    .flatMap((entry) => String(entry || "").split("\n"))
    .map((line) => line.trim())
    .filter(Boolean);

  const memoryLine = lines.find((line) => /memory is too low/i.test(line));
  if (memoryLine) {
    return memoryLine.replace(/^[\u2502\s]+|[\u2502\s]+$/g, "");
  }

  const diskLine = lines.find((line) => /free disk/i.test(line) && /required/i.test(line));
  if (diskLine) {
    return diskLine.replace(/^[\u2502\s]+|[\u2502\s]+$/g, "");
  }

  const preflightIndex = lines.findIndex((line) => /openclaw preflight/i.test(line));
  if (preflightIndex >= 0) {
    const detail = lines
      .slice(preflightIndex + 1)
      .map((line) => line.replace(/^[\u2502\s]+|[\u2502\s]+$/g, ""))
      .find((line) => line && !/^fix:/i.test(line) && !/^override thresholds/i.test(line));
    if (detail) return detail;
  }

  return "";
}

function installFailureDetails(job?: JobPayload | null): string[] {
  const status = String(job?.status || "").toLowerCase();
  if (status !== "failed") return [];
  const lines = [
    ...(job?.recent_output || []),
    String(job?.result?.stdout_tail || ""),
  ]
    .flatMap((entry) => String(entry || "").split("\n"))
    .map((line) => line.replace(/^[\u2502\s]+|[\u2502\s]+$/g, "").trim())
    .filter(Boolean);

  const picked = lines.filter(
    (line) =>
      /detected memory:/i.test(line) ||
      /detected free disk:/i.test(line) ||
      /memory is too low/i.test(line) ||
      /free disk/i.test(line) && /required/i.test(line) ||
      /increase docker memory/i.test(line) ||
      /retry the install/i.test(line),
  );
  return [...new Set(picked)].slice(0, 5);
}

function installStepPill(label: string, state: "done" | "current" | "pending") {
  const klass =
    state === "done"
      ? "border-emerald-500/20 bg-emerald-500/10 text-emerald-200"
      : state === "current"
        ? "border-amber-500/20 bg-amber-500/10 text-amber-200"
        : "border-zinc-800 bg-zinc-950/70 text-zinc-500";
  return <span className={`rounded-full border px-3 py-1 text-xs font-medium ${klass}`}>{label}</span>;
}

function newSetupForm(payload: OpenClawSetupPayload): OpenClawSetupForm {
  const current = payload.context.current_config || {
    primary_provider: "openai",
    default_model: "",
    enabled_channels: [],
    enabled_skills: [],
    web_search_provider: "disabled",
  };
  const provider = current.primary_provider || "openai";
  const defaultModel =
    current.default_model ||
    payload.context.options.provider_default_models?.[provider] ||
    "";
  return {
    provider,
    model: defaultModel,
    providerApiKey: "",
    telegramEnabled: current.enabled_channels?.includes("telegram") || !current.enabled_channels?.length,
    telegramBotToken: "",
    reuseArmorerTelegramIdentity: Boolean(payload.armorer_telegram_identity?.available),
    enabledSkills: current.enabled_skills || [],
    webSearchProvider: current.web_search_provider || "disabled",
    webSearchApiKey: "",
    pairingCode: String(payload.pending_pairings?.[0]?.code || ""),
    accessMode: current.access_mode === "remote_tailscale" ? "remote_tailscale" : "local",
    remoteHost: String(current.remote_host || ""),
  };
}

function newNanoClawSetupForm(payload: NanoClawSetupPayload): NanoClawSetupForm {
  const defaults = payload.defaults || {
    display_name: "Operator",
    agent_name: "Terminal Agent",
    timezone: "UTC",
    build_container: true,
    init_cli_agent: true,
    setup_service: false,
  };
  return {
    displayName: defaults.display_name || "Operator",
    agentName: defaults.agent_name || "Terminal Agent",
    provider: defaults.provider || payload.model_config?.provider || "claude",
    model: defaults.model || payload.model_config?.model || "claude-sonnet-4-5-20250514",
    providerApiKey: "",
    anthropicApiKey: "",
    anthropicBaseUrl: "",
    enabledChannels: Array.isArray(defaults.enabled_channels)
      ? defaults.enabled_channels
      : payload.channels?.enabled?.length
        ? payload.channels.enabled
        : [],
    telegramBotToken: "",
    slackBotToken: "",
    slackSigningSecret: "",
    discordBotToken: "",
    discordApplicationId: "",
    discordPublicKey: "",
    timezone: defaults.timezone || "UTC",
    buildContainer: true,
    initCliAgent: true,
    setupService: false,
  };
}

function automaticNanoClawSetupForm(payload: NanoClawSetupPayload): NanoClawSetupForm {
  const form = newNanoClawSetupForm(payload);
  const providerOptions = payload.options?.providers || [];
  const configuredProvider = form.provider || payload.model_config?.provider || "claude";
  const providerCredentialPresent = Boolean(payload.model_config?.provider_credential_present);
  const provider =
    providerCredentialPresent || configuredProvider === "codex"
      ? configuredProvider
      : providerOptions.includes("codex")
        ? "codex"
        : configuredProvider;
  const model =
    payload.options?.provider_default_models?.[provider] ||
    payload.options?.provider_models?.[provider]?.[0] ||
    form.model;

  return {
    ...form,
    provider,
    model,
    timezone:
      form.timezone ||
      (() => {
        try {
          return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
        } catch {
          return "UTC";
        }
      })(),
    enabledChannels: form.enabledChannels,
    buildContainer: true,
    initCliAgent: true,
    setupService: false,
  };
}

function dashboardAccessLabel(agent: InstalledAgent): string {
  return agent.access_mode === "remote_tailscale" ? "Remote via Tailscale" : "Local";
}

function agentSettingsUrl(agent: InstalledAgent): string {
  const agentId = String(agent.agent_id || "").trim().toLowerCase();
  if (agentId === "openclaw") {
    return `/agents/installed/${encodeURIComponent(String(agent.alias || "").trim())}/setup`;
  }
  if (agentId === "nanoclaw") {
    return `/agents/installed/${encodeURIComponent(String(agent.alias || "").trim())}/setup`;
  }
  if (agentId === "influencerpy") {
    const dashboardUrl = String(agent.dashboard_url || "").trim();
    if (!dashboardUrl) return "";
    const normalized = dashboardUrl.endsWith("/") ? dashboardUrl : `${dashboardUrl}/`;
    return `${normalized}settings`;
  }
  return "";
}

function tailscaleChecklist(state?: TailscaleState | null): string[] {
  const items: string[] = [];
  if (!state?.local_available) items.push("Install Tailscale on this machine.");
  if (state?.local_available && !state.local_logged_in) items.push("Sign in to Tailscale on this machine.");
  if (state?.local_available && state.local_logged_in && !state.serve_enabled) {
    items.push("Enable Tailscale Serve for this tailnet before using remote OpenClaw access.");
  }
  if (state?.local_available && state.local_logged_in && !state.remote_magicdns_name) {
    items.push("Finish Tailscale setup on the remote OpenClaw host.");
  }
  return items;
}

export function InstalledAgentsWorkspace({ detailAlias = "" }: InstalledAgentsWorkspaceProps) {
  const router = useRouter();
  const [payload, setPayload] = useState<InstalledAgentsPayload | null>(null);
  const [token, setToken] = useState("");
  const [busyAgent, setBusyAgent] = useState("");
  const [message, setMessage] = useState("");
  const [pendingInstall, setPendingInstall] = useState<PendingInstall | null>(null);
  const [pendingInstallJob, setPendingInstallJob] = useState<JobPayload | null>(null);
  const [pendingUninstall, setPendingUninstall] = useState<PendingUninstall | null>(null);
  const [pendingUninstallJob, setPendingUninstallJob] = useState<JobPayload | null>(null);
  const [confirmUninstallAlias, setConfirmUninstallAlias] = useState("");
  const [setupAgentAlias, setSetupAgentAlias] = useState("");
  const [setupPayload, setSetupPayload] = useState<OpenClawSetupPayload | null>(null);
  const [setupForm, setSetupForm] = useState<OpenClawSetupForm | null>(null);
  const [setupBusy, setSetupBusy] = useState(false);
  const [setupMessage, setSetupMessage] = useState("");
  const [setupLoadingStageIndex, setSetupLoadingStageIndex] = useState(0);
  const [nanoSetupAgentAlias, setNanoSetupAgentAlias] = useState("");
  const [nanoSetupPayload, setNanoSetupPayload] = useState<NanoClawSetupPayload | null>(null);
  const [nanoSetupForm, setNanoSetupForm] = useState<NanoClawSetupForm | null>(null);
  const [nanoSetupBusy, setNanoSetupBusy] = useState(false);
  const [nanoSetupMessage, setNanoSetupMessage] = useState("");
  const [nanoCodexLoginJobId, setNanoCodexLoginJobId] = useState("");
  const [openingNativeUiAlias, setOpeningNativeUiAlias] = useState("");

  const fetchInstalled = async (activeToken = token) => {
    try {
      const res = await authorizedFetch("/api/agents/installed", { cache: "no-store" }, { token: activeToken, onTokenChange: setToken });
      const data = (await res.json()) as InstalledAgentsPayload;
      setPayload(data);
      return data;
    } catch {
      const fallback = { count: 0, agents: [] };
      setPayload(fallback);
      return fallback;
    }
  };

  useEffect(() => {
    void loadInitialUiToken().then((value) => {
      setToken(value);
      void fetchInstalled(value);
    });
    try {
      const raw = localStorage.getItem(PENDING_INSTALL_KEY);
      if (raw) {
        setPendingInstall(JSON.parse(raw) as PendingInstall);
        return;
      }
      const params = new URLSearchParams(window.location.search);
      const jobId = String(params.get("job") || "").trim();
      if (detailAlias && jobId) {
        const pending = {
          jobId,
          agentId: detailAlias,
          alias: detailAlias,
          autoSetup: true,
          stage: "install" as const,
        };
        localStorage.setItem(PENDING_INSTALL_KEY, JSON.stringify(pending));
        setPendingInstall(pending);
      }
    } catch {
      setPendingInstall(null);
    }
  }, [detailAlias]);

  useEffect(() => {
    setSetupPayload(null);
    setSetupForm(null);
    setSetupMessage("");
  }, [setupAgentAlias]);

  useEffect(() => {
    setNanoSetupPayload(null);
    setNanoSetupForm(null);
    setNanoSetupMessage("");
  }, [nanoSetupAgentAlias]);

  useEffect(() => {
    if (!pendingInstall?.jobId) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const activeJobId = pendingInstall.setupJobId || pendingInstall.jobId;
        const res = await authorizedFetch(`/api/jobs/${encodeURIComponent(activeJobId)}`, { cache: "no-store" }, { token, onTokenChange: setToken });
        if (!res.ok) return;
        const job = (await res.json()) as JobPayload;
        if (cancelled) return;
        setPendingInstallJob(job);
        const latest = await fetchInstalled();
        const installedAgent = (latest.agents || []).find((agent) => agent.alias === pendingInstall.alias);
        const status = String(job.status || "").toLowerCase();
        const setupStage = Boolean(pendingInstall.setupJobId || pendingInstall.stage === "setup");
        if (setupStage && status === "completed") {
          try {
            localStorage.removeItem(PENDING_INSTALL_KEY);
          } catch {
            // Ignore storage errors.
          }
          setPendingInstall(null);
          setMessage(`${pendingInstall.alias} is installed and initial setup is complete. Finish pairing if a channel needs it.`);
          if (installedAgent && ["openclaw", "nanoclaw"].includes((installedAgent.agent_id || "").toLowerCase())) {
            router.replace(`/agents/installed/${encodeURIComponent(installedAgent.alias)}/setup?flow=auto-setup&setupJob=${encodeURIComponent(activeJobId)}`);
          }
          return;
        }
        if (setupStage && status === "failed") {
          try {
            localStorage.removeItem(PENDING_INSTALL_KEY);
          } catch {
            // Ignore storage errors.
          }
          setMessage(job.message || `${pendingInstall.alias} installed, but automatic setup failed. Open setup to finish it manually.`);
          setPendingInstall(null);
          if (installedAgent && ["openclaw", "nanoclaw"].includes((installedAgent.agent_id || "").toLowerCase())) {
            router.replace(`/agents/installed/${encodeURIComponent(installedAgent.alias)}/setup`);
          }
          return;
        }
        if (installedAgent && status === "completed") {
          const agentId = String(installedAgent.agent_id || pendingInstall.agentId || "").toLowerCase();
          if (pendingInstall.autoSetup !== false && agentId === "nanoclaw") {
            if (cancelled) return;
            setPendingInstallJob({
              ...job,
              phase: "setup",
              message: "Install complete. Armorer is loading NanoClaw defaults and starting setup.",
            });
            const setupRes = await authorizedFetch(`/api/nanoclaw/setup?agent=${encodeURIComponent(installedAgent.alias)}`, {
              method: "GET",
            }, {
              token,
              onTokenChange: setToken,
            });
            const setupPayload = await setupRes.json().catch(() => null) as NanoClawSetupPayload | null;
            if (!setupRes.ok || !setupPayload) {
              try {
                localStorage.removeItem(PENDING_INSTALL_KEY);
              } catch {
                // Ignore storage errors.
              }
              setPendingInstall(null);
              setMessage(setupPayload?.ok === false ? "NanoClaw installed, but Armorer could not load setup defaults." : "NanoClaw installed. Open setup to finish configuration.");
              router.replace(`/agents/installed/${encodeURIComponent(installedAgent.alias)}/setup`);
              return;
            }
            const applyRes = await authorizedFetch(`/api/nanoclaw/setup?agent=${encodeURIComponent(installedAgent.alias)}`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(automaticNanoClawSetupForm(setupPayload)),
            }, {
              token,
              onTokenChange: setToken,
            });
            const applyPayload = await applyRes.json().catch(() => null) as { job_id?: string; message?: string; detail?: string } | null;
            if (!applyRes.ok || !applyPayload?.job_id) {
              try {
                localStorage.removeItem(PENDING_INSTALL_KEY);
              } catch {
                // Ignore storage errors.
              }
              setPendingInstall(null);
              setMessage(applyPayload?.detail || applyPayload?.message || "NanoClaw installed, but automatic setup could not start.");
              router.replace(`/agents/installed/${encodeURIComponent(installedAgent.alias)}/setup`);
              return;
            }
            const nextPending: PendingInstall = {
              ...pendingInstall,
              alias: installedAgent.alias,
              agentId,
              setupJobId: applyPayload.job_id,
              stage: "setup",
            };
            try {
              localStorage.setItem(PENDING_INSTALL_KEY, JSON.stringify(nextPending));
              localStorage.setItem("armorer.activeJobId", applyPayload.job_id);
            } catch {
              // Ignore storage errors.
            }
            setPendingInstall(nextPending);
            setPendingInstallJob({
              job_id: applyPayload.job_id,
              status: "running",
              phase: "setup",
              message: applyPayload.message || "NanoClaw setup started. Armorer is configuring the agent now.",
            });
            return;
          }
          try {
            localStorage.removeItem(PENDING_INSTALL_KEY);
          } catch {
            // Ignore storage errors.
          }
          setPendingInstall(null);
          if (["openclaw", "nanoclaw"].includes(agentId)) {
            router.replace(`/agents/installed/${encodeURIComponent(installedAgent.alias)}/setup`);
          }
          return;
        }
        if (!["completed", "failed"].includes(status)) {
          window.setTimeout(poll, 1500);
          return;
        }
        if (status === "failed") {
          try {
            localStorage.removeItem(PENDING_INSTALL_KEY);
          } catch {
            // Ignore storage errors.
          }
          setMessage(installFailureSummary(job) || job.message || "Install failed.");
          setPendingInstall(null);
        }
      } catch {
        window.setTimeout(poll, 2000);
      }
    };
    void poll();
    return () => {
      cancelled = true;
    };
  }, [pendingInstall]);

  useEffect(() => {
    if (!pendingUninstall?.jobId) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await authorizedFetch(`/api/jobs/${encodeURIComponent(pendingUninstall.jobId)}`, { cache: "no-store" }, { token, onTokenChange: setToken });
        if (!res.ok) return;
        const job = (await res.json()) as JobPayload;
        if (cancelled) return;
        setPendingUninstallJob(job);
        const latest = await fetchInstalled();
        const stillInstalled = (latest.agents || []).some((agent) => agent.alias === pendingUninstall.alias);
        const status = String(job.status || "").toLowerCase();
        if (!stillInstalled && status === "completed") {
          setPendingUninstall(null);
          setPendingUninstallJob(null);
          setMessage(`${pendingUninstall.alias} was removed.`);
          if (setupAgentAlias === pendingUninstall.alias) {
            setSetupAgentAlias("");
            router.replace("/agents/installed");
          }
          return;
        }
        if (!["completed", "failed"].includes(status)) {
          window.setTimeout(poll, 1500);
          return;
        }
        if (status === "completed") {
          setPendingUninstall(null);
          setPendingUninstallJob(null);
          setMessage(job.message || `${pendingUninstall.alias} was removed.`);
          if (setupAgentAlias === pendingUninstall.alias) {
            setSetupAgentAlias("");
            router.replace("/agents/installed");
          }
          return;
        }
        setPendingUninstall(null);
        setPendingUninstallJob(null);
        setMessage(job.message || `Uninstall ${pendingUninstall.alias} failed.`);
      } catch {
        window.setTimeout(poll, 2000);
      }
    };
    void poll();
    return () => {
      cancelled = true;
    };
  }, [pendingUninstall, router, setupAgentAlias]);

  const agents = useMemo(() => payload?.agents || [], [payload]);
  const visibleAgents = useMemo(
    () => (detailAlias ? agents.filter((agent) => agent.alias === detailAlias) : agents),
    [agents, detailAlias],
  );
  const setupAgent = useMemo(
    () => agents.find((agent) => agent.alias === setupAgentAlias && String(agent.agent_id || "").toLowerCase() === "openclaw") || null,
    [agents, setupAgentAlias],
  );
  const nanoSetupAgent = useMemo(
    () => agents.find((agent) => agent.alias === nanoSetupAgentAlias && String(agent.agent_id || "").toLowerCase() === "nanoclaw") || null,
    [agents, nanoSetupAgentAlias],
  );

  useEffect(() => {
    if (!setupAgentAlias || !token || !setupAgent) return;
    let cancelled = false;
    const loadSetup = async () => {
      try {
        const res = await authorizedFetch(`/api/openclaw/setup?agent=${encodeURIComponent(setupAgentAlias)}`, {
          method: "GET",
        }, {
          token,
          onTokenChange: setToken,
        });
        const data = (await res.json()) as OpenClawSetupPayload;
        if (!res.ok || cancelled) return;
        setSetupPayload(data);
        setSetupForm((current) => current || newSetupForm(data));
      } catch {
        if (!cancelled) {
          setSetupMessage("Armorer could not load the OpenClaw setup context.");
        }
      }
    };
    void loadSetup();
    return () => {
      cancelled = true;
    };
  }, [setupAgentAlias, setupAgent, token]);

  useEffect(() => {
    if (!nanoSetupAgentAlias || !token || !nanoSetupAgent) return;
    let cancelled = false;
    const loadSetup = async () => {
      try {
        const res = await authorizedFetch(`/api/nanoclaw/setup?agent=${encodeURIComponent(nanoSetupAgentAlias)}`, {
          method: "GET",
        }, {
          token,
          onTokenChange: setToken,
        });
        const data = (await res.json()) as NanoClawSetupPayload;
        if (!res.ok || cancelled) {
          if (!cancelled) setNanoSetupMessage((data as any)?.detail || "Armorer could not load the NanoClaw setup context.");
          return;
        }
        setNanoSetupPayload(data);
        setNanoSetupForm((current) => current || newNanoClawSetupForm(data));
      } catch {
        if (!cancelled) {
          setNanoSetupMessage("Armorer could not load the NanoClaw setup context.");
        }
      }
    };
    void loadSetup();
    return () => {
      cancelled = true;
    };
  }, [nanoSetupAgentAlias, nanoSetupAgent, token]);

  useEffect(() => {
    const setupLoading = Boolean(setupAgentAlias && setupAgent && !setupPayload);
    if (!setupLoading) {
      setSetupLoadingStageIndex(0);
      return;
    }
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      const nextStage = Math.min(
        setupLoadStages.length - 1,
        Math.floor((Date.now() - startedAt) / 3500),
      );
      setSetupLoadingStageIndex(nextStage);
    }, 500);
    return () => window.clearInterval(timer);
  }, [setupAgentAlias, setupAgent, setupPayload]);

  const triggerJob = async (
    alias: string,
    path: string,
    body: Record<string, unknown>,
    successLabel: string,
    options?: { redirectToJob?: boolean },
  ) => {
    setBusyAgent(alias);
    setMessage("");
    try {
      const res = await authorizedFetch(path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }, {
        token,
        onTokenChange: setToken,
      });
      const data = await res.json();
      if (!res.ok) {
        setMessage(data?.detail || data?.message || `${successLabel} failed.`);
        return;
      }
      if (data?.job_id) {
        localStorage.setItem("armorer.activeJobId", data.job_id);
        setMessage(`${successLabel} started. Tracking job ${String(data.job_id).slice(0, 8)}.`);
        if (options?.redirectToJob) {
          router.push(`/jobs/${encodeURIComponent(data.job_id)}`);
        }
        return;
      }
      setMessage(data?.message || `${successLabel} requested.`);
      await fetchInstalled();
    } catch (error) {
      const detail = error instanceof Error ? error.message : `${successLabel} failed.`;
      setMessage(detail);
    } finally {
      setBusyAgent("");
    }
  };

  const startUninstall = async (alias: string) => {
    setBusyAgent(alias);
    setMessage("");
    setConfirmUninstallAlias("");
    try {
      const res = await authorizedFetch("/api/actions/uninstall", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ agent: alias, force: true }),
      }, {
        token,
        onTokenChange: setToken,
      });
      const data = await res.json();
      if (!res.ok) {
        setMessage(data?.detail || data?.message || `Uninstall ${alias} failed.`);
        return;
      }
      if (data?.job_id) {
        setPendingUninstall({ alias, jobId: data.job_id });
        setPendingUninstallJob(null);
        setMessage(`Uninstall ${alias} started. Removing it once the job completes.`);
        return;
      }
      const latest = await fetchInstalled();
      if (!(latest.agents || []).some((agent) => agent.alias === alias)) {
        setMessage(`${alias} was removed.`);
      } else {
        setMessage(data?.message || `Uninstall ${alias} requested.`);
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : `Uninstall ${alias} failed.`);
    } finally {
      setBusyAgent("");
    }
  };

  const applySetup = async () => {
    if (!setupAgentAlias || !setupForm) return;
    setSetupBusy(true);
    setSetupMessage("");
    try {
      const res = await authorizedFetch(`/api/openclaw/setup?agent=${encodeURIComponent(setupAgentAlias)}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(setupForm),
      }, {
        token,
        onTokenChange: setToken,
      });
      const data = await res.json();
      if (!res.ok) {
        setSetupMessage(data?.detail || data?.message || "OpenClaw setup failed.");
        return;
      }
      const warnings = Array.isArray(data?.warnings) && data.warnings.length ? ` ${data.warnings[0]}` : "";
      setSetupMessage(`${data?.message || "OpenClaw setup applied."}${warnings}`);
      await fetchInstalled();
      const setupRes = await authorizedFetch(`/api/openclaw/setup?agent=${encodeURIComponent(setupAgentAlias)}`, {
        method: "GET",
      }, {
        token,
        onTokenChange: setToken,
      });
      if (setupRes.ok) {
        const nextPayload = (await setupRes.json()) as OpenClawSetupPayload;
        setSetupPayload(nextPayload);
        setSetupForm(newSetupForm(nextPayload));
      }
    } catch (error) {
      setSetupMessage(error instanceof Error ? error.message : "OpenClaw setup failed.");
    } finally {
      setSetupBusy(false);
    }
  };

  const applyNanoSetup = async () => {
    if (!nanoSetupAgentAlias || !nanoSetupForm) return;
    setNanoSetupBusy(true);
    setNanoSetupMessage("");
    try {
      const res = await authorizedFetch(`/api/nanoclaw/setup?agent=${encodeURIComponent(nanoSetupAgentAlias)}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(nanoSetupForm),
      }, {
        token,
        onTokenChange: setToken,
      });
      const data = await res.json();
      if (!res.ok) {
        setNanoSetupMessage(data?.detail || data?.message || "NanoClaw setup failed.");
        return;
      }
      if (data?.job_id) {
        localStorage.setItem("armorer.activeJobId", data.job_id);
        setNanoSetupMessage(data?.message || "NanoClaw setup started.");
        router.push(`/jobs/${encodeURIComponent(data.job_id)}`);
        return;
      }
      setNanoSetupMessage(data?.message || "NanoClaw setup requested.");
      await fetchInstalled();
    } catch (error) {
      setNanoSetupMessage(error instanceof Error ? error.message : "NanoClaw setup failed.");
    } finally {
      setNanoSetupBusy(false);
    }
  };

  const startNanoCodexLogin = async () => {
    setNanoSetupBusy(true);
    setNanoSetupMessage("");
    try {
      const res = await authorizedFetch("/api/settings/codex-login/start", { method: "POST" }, { token, onTokenChange: setToken });
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.ok === false || !data?.job_id) {
        setNanoSetupMessage(data?.detail || data?.message || "Could not start Codex login.");
        return;
      }
      localStorage.setItem("armorer.activeJobId", data.job_id);
      setNanoCodexLoginJobId(String(data.job_id));
      setNanoSetupMessage(data?.message || "Codex login started. Open the job output for the device code.");
    } catch (error) {
      setNanoSetupMessage(error instanceof Error ? error.message : "Could not start Codex login.");
    } finally {
      setNanoSetupBusy(false);
    }
  };

  const openNativeUi = async (agent: InstalledAgent) => {
    const dashboardUrl = String(agent.dashboard_url || "").trim();
    if (!dashboardUrl) return;
    const alias = String(agent.alias || "").trim();
    const agentId = String(agent.agent_id || "").trim().toLowerCase();
    const displayName = agentId === "openclaw" ? "OpenClaw" : alias || "dashboard";
    if (agent.access_mode === "remote_tailscale") {
      if (!agent.dashboard_ready) {
        const blockers = tailscaleChecklist(agent.tailscale);
        setMessage(blockers[0] || agent.tailscale?.last_check_error || `Remote ${displayName} needs Tailscale before the dashboard can open.`);
        if (agentId === "openclaw") {
          router.push(`/agents/installed/${encodeURIComponent(alias)}/setup`);
        }
        return;
      }
      const popup = window.open(dashboardUrl, "_blank", "noopener,noreferrer");
      if (!popup) {
        setMessage("Browser popup was blocked. Allow popups for Armorer and try Open dashboard again.");
        return;
      }
      setMessage(`Opening the private ${displayName} dashboard through Tailscale.`);
      return;
    }
    if (agentId !== "openclaw") {
      const popup = window.open(dashboardUrl, "_blank", "noopener,noreferrer");
      if (!popup) {
        setMessage("Browser popup was blocked. Allow popups for Armorer and try Open dashboard again.");
        return;
      }
      setMessage(`Opening ${displayName} dashboard.`);
      return;
    }
    const openedAtMs = Date.now();
    setOpeningNativeUiAlias(alias);
    setMessage("Opening OpenClaw native UI and preparing browser access.");
    try {
      const initialApproval = await authorizedFetch(
        `/api/openclaw/native-ui/approve?agent=${encodeURIComponent(alias)}&openedAtMs=${openedAtMs}`,
        {
          method: "POST",
        },
        {
          token,
          onTokenChange: setToken,
        },
      );
      const initialPayload = await initialApproval.json();
      if (!initialApproval.ok) {
        setMessage(initialPayload?.detail || initialPayload?.message || "Armorer could not prepare OpenClaw browser access.");
        return;
      }
      const popup = window.open(dashboardUrl, "_blank", "noopener,noreferrer");
      if (!popup) {
        setMessage("Browser popup was blocked. Allow popups for Armorer and try Open native UI again.");
        return;
      }
      for (let attempt = 0; attempt < 12; attempt += 1) {
        await new Promise((resolve) => window.setTimeout(resolve, attempt === 0 ? 800 : 1200));
        const res = await authorizedFetch(
          `/api/openclaw/native-ui/approve?agent=${encodeURIComponent(alias)}&openedAtMs=${openedAtMs}`,
          {
            method: "POST",
          },
          {
            token,
            onTokenChange: setToken,
          },
        );
        const data = await res.json();
        if (!res.ok) {
          setMessage(data?.detail || data?.message || "Armorer could not prepare OpenClaw browser access.");
          return;
        }
        const status = String(data?.status || "").toLowerCase();
        if (status === "approved") {
          setMessage("OpenClaw approved browser access. The native UI should connect now.");
          return;
        }
        if (status === "already_paired") {
          setMessage("OpenClaw browser access was already approved for this machine.");
          return;
        }
      }
      setMessage("OpenClaw is still waiting for the browser pairing request. Keep the native UI tab open and try again in a moment.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Armorer could not open the native UI.");
    } finally {
      setOpeningNativeUiAlias("");
    }
  };

  const selectedProviderDefaultModel =
    setupForm && setupPayload
      ? (setupPayload.context.options.provider_default_models?.[setupForm.provider] || "")
      : "";
  const selectedProviderModels =
    setupForm && setupPayload
      ? [
          ...new Set(
            [
              ...(setupPayload.context.options.provider_models?.[setupForm.provider] || []),
              selectedProviderDefaultModel,
              setupForm.model,
            ].filter(Boolean),
          ),
        ]
      : [];

  const pendingInstallCardVisible = Boolean(
    pendingInstall &&
    !["completed", "failed", "cancelled"].includes(String(pendingInstallJob?.status || "").toLowerCase()) &&
    (pendingInstall.stage === "setup" ||
      Boolean(pendingInstall.setupJobId) ||
      !agents.some((agent) => agent.alias === pendingInstall.alias)),
  );
  const detailPendingInstallVisible = Boolean(
    detailAlias &&
      pendingInstallCardVisible &&
      pendingInstall &&
      pendingInstall.alias === detailAlias,
  );

  return (
    <main className="min-h-[calc(100vh-4rem)] bg-[#070708] px-4 py-6 text-zinc-100 sm:px-6 lg:px-8">
    <div className="mx-auto flex w-full max-w-[1680px] flex-col gap-5">
      <section className="space-y-2">
        <h1 className="text-3xl font-semibold tracking-tight text-zinc-50">Your Agents</h1>
        <p className="max-w-3xl text-sm leading-7 text-zinc-400">
          Managed agents live here. Install jobs land here automatically, and OpenClaw setup stays inside Armorer’s guided flow instead of dropping you into OpenClaw-native onboarding.
        </p>
      </section>

      <section className={`${panelClass()} p-4`}>
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <div className="text-sm leading-7 text-zinc-400">
            Authentication is handled automatically. Use{" "}
            <Link href="/settings?tab=advanced" className="text-emerald-300 hover:text-emerald-200">
              Advanced settings
            </Link>{" "}
            only if you need to override the internal UI token manually.
          </div>
          <button
            className="rounded-2xl border border-zinc-700 px-4 py-2 text-sm text-zinc-200 hover:bg-zinc-800"
            onClick={() => {
              void fetchInstalled();
              router.refresh();
            }}
          >
            Refresh
          </button>
        </div>
        {message ? <p className="mt-3 text-sm text-emerald-300">{message}</p> : null}
      </section>

      {pendingInstallCardVisible && pendingInstall ? (
        <section className={`${panelClass()} p-6`}>
          {(() => {
            const activePhase = installPhaseKey(pendingInstallJob);
            const failureDetails = installFailureDetails(pendingInstallJob);
            const failed = String(pendingInstallJob?.status || "").toLowerCase() === "failed";
            const setupStage = pendingInstall.stage === "setup" || Boolean(pendingInstall.setupJobId);
            const liveLines = (pendingInstallJob?.recent_output || [])
              .flatMap((entry) => String(entry || "").split("\n"))
              .map((line) => line.trim())
              .filter(Boolean)
              .slice(-8);
            return (
              <>
          <div className="flex items-start justify-between gap-4">
            <div>
              <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">{failed ? "Setup failed" : setupStage ? "Setting up now" : "Installing now"}</div>
              <h2 className="mt-2 text-[1.35rem] font-semibold tracking-tight text-zinc-50">{pendingInstall.alias}</h2>
              <p className="mt-2 text-sm leading-7 text-zinc-400">
                {setupStage
                  ? "Armorer finished installation and is now applying the first working setup for this agent. If Telegram is enabled, pairing comes next."
                  : installSummary(pendingInstallJob, pendingInstall.alias)}
              </p>
            </div>
            <div className={`rounded-2xl border p-3 ${failed ? "border-amber-500/20 bg-amber-500/10" : "border-emerald-500/20 bg-emerald-500/10"}`}>
              <LoaderCircle className={`h-5 w-5 ${failed ? "text-amber-200" : "animate-spin text-emerald-200"}`} />
            </div>
          </div>
          <div className={`mt-5 rounded-[24px] border p-5 ${failed ? "border-amber-500/20 bg-amber-500/5" : "border-zinc-800/80 bg-zinc-950/55"}`}>
            <div className="text-sm font-medium text-zinc-100">
              {setupStage ? "Applying agent setup and reusable credentials" : installHeadline(pendingInstallJob, pendingInstall.agentId)}
            </div>
            <div className="mt-2 text-sm text-zinc-400">
              {pendingInstallJob?.message || "Queued"}
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              {installStepPill("Prepare", installStepState(activePhase, "prepare"))}
              {installStepPill("Install", installStepState(activePhase, "install"))}
              {installStepPill("Verify", installStepState(activePhase, "verify"))}
              {installStepPill("Setup", installStepState(activePhase, "setup"))}
            </div>
            {liveLines.length ? (
              <div className="mt-4 overflow-hidden rounded-2xl border border-zinc-800 bg-black/35">
                <div className="border-b border-zinc-800 px-4 py-2 text-[11px] uppercase tracking-[0.24em] text-zinc-500">
                  Live activity
                </div>
                <pre className="max-h-44 overflow-auto whitespace-pre-wrap px-4 py-3 text-xs leading-5 text-zinc-300">
                  {liveLines.join("\n")}
                </pre>
              </div>
            ) : null}
            {failureDetails.length ? (
              <div className="mt-4 rounded-2xl border border-amber-500/20 bg-black/20 p-4">
                <div className="text-[11px] uppercase tracking-[0.24em] text-amber-200/80">Why it failed</div>
                <div className="mt-2 space-y-1 text-sm text-amber-100/90">
                  {failureDetails.map((line) => (
                    <div key={line}>{line}</div>
                  ))}
                </div>
              </div>
            ) : null}
            {(pendingInstall.setupJobId || pendingInstall.jobId) ? (
              <div className="mt-4">
                <Link
                  href={`/jobs/${encodeURIComponent(pendingInstall.setupJobId || pendingInstall.jobId)}`}
                  className="inline-flex items-center gap-2 rounded-2xl border border-zinc-700 px-4 py-2 text-sm text-zinc-200 hover:bg-zinc-800"
                >
                  View full job log
                </Link>
              </div>
            ) : null}
          </div>
              </>
            );
          })()}
        </section>
      ) : null}

      <section className="grid gap-3">
        {visibleAgents.map((agent) => {
          const runCommands = (agent.run_commands || [])
            .map((entry) => String(entry?.label || entry?.command || "").trim())
            .filter(Boolean);
          const isBusy = busyAgent === agent.alias;
          const isOpenClaw = String(agent.agent_id || "").toLowerCase() === "openclaw";
          const isNanoClaw = String(agent.agent_id || "").toLowerCase() === "nanoclaw";
          const isInfluencerPy = String(agent.agent_id || "").toLowerCase() === "influencerpy";
          const isHostProcess = String(agent.install_type || "").toLowerCase() === "host-process";
          const nativeSetupCommand = (agent.run_commands || []).find((cmd) => {
            const category = String(cmd?.category || "").toLowerCase();
            const label = String(cmd?.label || "").toLowerCase();
            return category === "setup" || label.includes("setup");
          });
          const setup = agent.setup;
          const setupRequired = Boolean(setup?.requires_setup);
          const isInstalling = Boolean(
            pendingInstall &&
              pendingInstall.alias === agent.alias &&
              !["completed", "failed"].includes(String(pendingInstallJob?.status || "").toLowerCase()),
          );
          const isUninstalling = Boolean(
            pendingUninstall &&
              pendingUninstall.alias === agent.alias &&
              !["completed", "failed"].includes(String(pendingUninstallJob?.status || "").toLowerCase()),
          );
          const runBlockedBySetup = Boolean(setupRequired);
          const isExpanded = setupAgentAlias === agent.alias && isOpenClaw;
          const isNanoExpanded = nanoSetupAgentAlias === agent.alias && isNanoClaw;
          const accessLabel = dashboardAccessLabel(agent);
          const remoteTailscale = agent.access_mode === "remote_tailscale";
          const settingsUrl = agentSettingsUrl(agent);
          const canEditSetup = Boolean(
            settingsUrl &&
              !isInstalling &&
              !isUninstalling &&
              (isOpenClaw || isNanoClaw || (isInfluencerPy && agent.dashboard_url)),
          );
          const canRunNativeSetup = Boolean(
            isHostProcess &&
              !isNanoClaw &&
              nativeSetupCommand?.command &&
              !isInstalling &&
              !isUninstalling,
          );
          const remoteChecklist = tailscaleChecklist(agent.tailscale);
          const showDashboardButton = Boolean(
            agent.dashboard_url &&
              (!isOpenClaw || (!setupRequired && (agent.access_mode !== "remote_tailscale" || agent.dashboard_ready))),
          );
          const statusTone = isInstalling || isUninstalling ? "warn" : agentStatusTone(agent.status);
          const statusLabel = isUninstalling ? "Uninstalling" : isInstalling ? "Installing" : agentStatusLabel(agent.status);
          const statusSummary = isUninstalling
            ? (pendingUninstallJob?.message || `Removing ${agent.alias}...`)
            : isInstalling
            ? (pendingInstallJob?.message || `Installing ${agent.agent_id}...`)
            : (agent.status?.summary || "No runtime status available yet.");
          const isRunning = agentIsRunning(agent.status);
          const runtimeActionLabel = isRunning ? "Stop" : "Run";
          const runtimeActionPath = isRunning ? "/api/actions/stop" : "/api/actions/run";
          const runtimeActionBody: Record<string, unknown> = isRunning
            ? { agent: agent.alias }
            : { agent: agent.alias, mode: "background" };
          const runtimeActionSuccessLabel = `${runtimeActionLabel} ${agent.alias}`;
          const awaitingUninstallConfirmation = confirmUninstallAlias === agent.alias;
          const nanoProviderModels =
            nanoSetupPayload && nanoSetupForm
              ? [
                  ...new Set(
                    [
                      ...(nanoSetupPayload.options.provider_models?.[nanoSetupForm.provider] || []),
                      nanoSetupPayload.options.provider_default_models?.[nanoSetupForm.provider] || "",
                      nanoSetupForm.model,
                    ].filter(Boolean),
                  ),
                ]
              : [];
          return (
            <article key={agent.alias} className={`${panelClass()} p-4`}>
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Managed agent</div>
                  <h2 className="mt-2 text-[1.25rem] font-semibold tracking-tight text-zinc-50">{agent.alias}</h2>
                  <p className="mt-1 text-sm text-zinc-400">{agent.agent_id}</p>
                </div>
                <div className="flex flex-wrap justify-end gap-2">
                  {statusPill(statusLabel, statusTone)}
                  {agent.guard?.available && agent.guard?.enabled ? statusPill("Guard active", "good") : null}
                  {agent.guard?.available && agent.guard?.mcp_proxy_enabled ? statusPill("MCP proxy active", "good") : null}
                  {agent.guard && !agent.guard.available ? statusPill("Guard missing", "warn") : null}
                  {agent.guard?.available && agent.guard.enabled === false ? statusPill("Guard disabled", "warn") : null}
                  {isOpenClaw || isNanoClaw
                    ? statusPill(
                        isUninstalling ? "Removing" : isInstalling ? "Install in progress" : setupRequired ? "Setup required" : "Configured",
                        isUninstalling ? "warn" : isInstalling ? "warn" : setupRequired ? "warn" : "good",
                      )
                    : statusPill("Managed", "good")}
                </div>
              </div>

              <p className="mt-4 text-sm leading-7 text-zinc-300">{agent.description || "No description available."}</p>

              <dl className="mt-4 grid gap-3 text-sm text-zinc-300 sm:grid-cols-2 xl:grid-cols-4">
                <div>
                  <dt className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Runtime</dt>
                  <dd className="mt-1">{statusSummary}</dd>
                </div>
                <div>
                  <dt className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Health</dt>
                  <dd className="mt-1">{statusLabel}</dd>
                </div>
                {isHostProcess ? (
                  <>
                    <div>
                      <dt className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Runtime kind</dt>
                      <dd className="mt-1">Host process</dd>
                    </div>
                    <div>
                      <dt className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Observed containers</dt>
                      <dd className="mt-1">
                        {agent.status?.child_containers?.length
                          ? `${agent.status.child_containers.length} child container${agent.status.child_containers.length === 1 ? "" : "s"}`
                          : "none"}
                      </dd>
                    </div>
                  </>
                ) : null}
                {isOpenClaw || isInfluencerPy ? (
                  <div>
                    <dt className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Dashboard access</dt>
                    <dd className="mt-1">{accessLabel}</dd>
                  </div>
                ) : null}
                <div>
                  <dt className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Channels</dt>
                  <dd className="mt-1">
                    {(agent.setup?.enabled_channels?.length ? agent.setup.enabled_channels : agent.channels_enabled)?.length
                      ? (agent.setup?.enabled_channels?.length ? agent.setup.enabled_channels : agent.channels_enabled).join(", ")
                      : "none"}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Skills</dt>
                  <dd className="mt-1">
                    {(agent.setup?.enabled_skills?.length ? agent.setup.enabled_skills : agent.skills_enabled)?.length
                      ? (agent.setup?.enabled_skills?.length ? agent.setup.enabled_skills : agent.skills_enabled).join(", ")
                      : "none"}
                  </dd>
                </div>
                {isOpenClaw && setup && !setupRequired ? (
                  <>
                    <div>
                      <dt className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Provider</dt>
                      <dd className="mt-1">{setup.provider || "not configured"}</dd>
                    </div>
                    <div>
                      <dt className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Model</dt>
                      <dd className="mt-1 break-all">{setup.model || "not configured"}</dd>
                    </div>
                    {setup.telegram_bot_handle ? (
                      <div>
                        <dt className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Telegram bot</dt>
                        <dd className="mt-1">{setup.telegram_bot_handle}</dd>
                      </div>
                    ) : null}
                    {remoteTailscale && agent.remote_magicdns_name ? (
                      <div>
                        <dt className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Tailnet address</dt>
                        <dd className="mt-1 break-all">{agent.remote_magicdns_name}</dd>
                      </div>
                    ) : null}
                  </>
                ) : null}
                {remoteTailscale ? (
                  <div className="sm:col-span-2 xl:col-span-4">
                    <dt className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Remote access</dt>
                    <dd className="mt-1 text-zinc-300">
                      Accessible from any of your tailnet devices. Private access, not public internet exposure.
                    </dd>
                    {!agent.tailscale?.serve_enabled && agent.tailscale?.serve_enable_url ? (
                      <div className="mt-3">
                        <a
                          href={agent.tailscale.serve_enable_url}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center rounded-full border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-100 hover:bg-amber-500/15"
                        >
                          Enable Tailscale Serve
                        </a>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {(isOpenClaw || isNanoClaw) && setupRequired && !isInstalling && !isUninstalling ? (
                  <div className="sm:col-span-2 xl:col-span-4">
                    <dt className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Next step</dt>
                    <dd className="mt-1 text-amber-200">Finish {isNanoClaw ? "NanoClaw" : "OpenClaw"} setup before starting the agent.</dd>
                  </div>
                ) : null}
              </dl>

              <div className="mt-5 flex flex-wrap items-end gap-2">
                {canEditSetup ? (
                  <button
                    type="button"
                    onClick={() => {
                      if (isOpenClaw || isNanoClaw) {
                        router.push(settingsUrl);
                        return;
                      }
                      const popup = window.open(settingsUrl, "_blank", "noopener,noreferrer");
                      if (!popup) {
                        setMessage("Browser popup was blocked. Allow popups for Armorer and try Edit setup again.");
                        return;
                      }
                      setMessage(`Opening ${agent.alias} settings.`);
                    }}
                    className={`inline-flex items-center gap-2 rounded-2xl px-4 py-2 text-sm font-medium ${
                      setupRequired || isNanoClaw ? "bg-emerald-400 text-zinc-950" : "border border-zinc-700 text-zinc-200 hover:bg-zinc-800"
                    }`}
                  >
                    <Settings2 className="h-4 w-4" />
                    {isNanoClaw ? "Setup" : setupRequired ? "Continue setup" : "Edit setup"}
                  </button>
                ) : null}
                {canRunNativeSetup ? (
                  <button
                    type="button"
                    disabled={isBusy || isInstalling || isUninstalling}
                    onClick={() =>
                      triggerJob(
                        agent.alias,
                        "/api/actions/run",
                        {
                          agent: agent.alias,
                          mode: "interactive",
                          command: nativeSetupCommand?.command,
                        },
                        `Setup ${agent.alias}`,
                        { redirectToJob: true },
                      )
                    }
                    title="Runs the app's native setup command and opens the live job output."
                    className="inline-flex min-h-10 items-center gap-2 rounded-2xl border border-zinc-700 px-4 py-2 text-sm text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <Settings2 className="h-4 w-4" />
                    Setup
                  </button>
                ) : null}
                <button
                  disabled={isBusy || isInstalling || isUninstalling || (!isRunning && runBlockedBySetup)}
                  onClick={() =>
                    triggerJob(
                      agent.alias,
                      runtimeActionPath,
                      runtimeActionBody,
                      runtimeActionSuccessLabel,
                    )
                  }
                  className={`inline-flex min-h-10 items-center justify-center rounded-2xl px-4 py-2 text-sm font-medium text-white disabled:cursor-not-allowed disabled:opacity-60 ${
                    isRunning ? "bg-zinc-700 hover:bg-zinc-600" : "bg-emerald-600 hover:bg-emerald-500"
                  }`}
                  title={!isRunning && runBlockedBySetup ? "Finish setup first" : undefined}
                >
                  {runtimeActionLabel}
                </button>
                {showDashboardButton ? (
                  <button
                    type="button"
                    disabled={openingNativeUiAlias === agent.alias}
                    onClick={() => void openNativeUi(agent)}
                    className="inline-flex min-h-10 items-center gap-2 rounded-2xl border border-zinc-700 px-4 py-2 text-sm text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {openingNativeUiAlias === agent.alias ? (
                      <>
                        <LoaderCircle className="h-4 w-4 animate-spin" />
                        Preparing native UI
                      </>
                    ) : (
                      remoteTailscale ? "Open dashboard" : "Open native UI"
                    )}
                  </button>
                ) : null}
                {isUninstalling ? (
                  <div className="inline-flex items-center gap-2 rounded-2xl border border-rose-500/20 bg-rose-500/10 px-4 py-2 text-sm text-rose-200">
                    <LoaderCircle className="h-4 w-4 animate-spin" />
                    Uninstalling
                  </div>
                ) : (
                  <button
                    disabled={isBusy || isInstalling}
                    onClick={() => setConfirmUninstallAlias(agent.alias)}
                    className="inline-flex min-h-10 items-center gap-2 rounded-2xl border border-rose-500/20 bg-rose-500/10 px-4 py-2 text-sm text-rose-200 hover:bg-rose-500/15 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <Trash2 className="h-4 w-4" />
                    Uninstall
                  </button>
                )}
              </div>

              {awaitingUninstallConfirmation ? (
                <div className="mt-4 rounded-[22px] border border-rose-500/20 bg-rose-500/10 p-4">
                  <div className="text-sm font-medium text-rose-100">Uninstall {agent.alias}?</div>
                  <p className="mt-2 text-sm leading-7 text-rose-200/90">
                    This removes the managed agent from Armorer and stops tracking it here. The uninstall may take a moment while Armorer shuts down containers and cleans up the install.
                  </p>
                  <div className="mt-4 flex flex-wrap gap-3">
                    <button
                      type="button"
                      onClick={() => void startUninstall(agent.alias)}
                      className="inline-flex items-center gap-2 rounded-2xl bg-rose-500 px-4 py-2 text-sm font-medium text-white hover:bg-rose-400"
                    >
                      <Trash2 className="h-4 w-4" />
                      Yes, uninstall
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmUninstallAlias("")}
                      className="rounded-2xl border border-zinc-700 px-4 py-2 text-sm text-zinc-200 hover:bg-zinc-800"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : null}

              {isNanoExpanded && !nanoSetupPayload ? (
                <div className="mt-6 rounded-[24px] border border-zinc-800/80 bg-zinc-950/55 p-5">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">NanoClaw setup</div>
                      <h3 className="mt-2 text-[1.15rem] font-semibold tracking-tight text-zinc-50">Reading setup state for {agent.alias}</h3>
                      <p className="mt-2 max-w-2xl text-sm leading-7 text-zinc-400">
                        Armorer is checking Docker, NanoClaw local storage, existing CLI wiring, and runtime state before showing setup choices.
                      </p>
                    </div>
                    <LoaderCircle className="h-5 w-5 animate-spin text-emerald-300" />
                  </div>
                  {nanoSetupMessage ? (
                    <div className="mt-4 rounded-2xl border border-amber-500/20 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
                      {nanoSetupMessage}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {isNanoExpanded && nanoSetupPayload && nanoSetupForm ? (
                <div className="mt-6 rounded-[24px] border border-zinc-800/80 bg-zinc-950/55 p-5">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">NanoClaw setup</div>
                      <h3 className="mt-2 text-[1.15rem] font-semibold tracking-tight text-zinc-50">Local host process, Docker image, CLI agent</h3>
                      <p className="mt-2 text-sm leading-7 text-zinc-400">
                        Armorer configures NanoClaw with non-interactive setup steps. NanoClaw still owns its per-agent containers; Armorer manages the host process and observes child containers.
                      </p>
                    </div>
                    <Sparkles className="h-5 w-5 text-zinc-500" />
                  </div>

                  <div className="mt-5 grid gap-3 md:grid-cols-4">
                    <div className="rounded-2xl border border-zinc-800 bg-black/20 p-4">
                      <div className="text-[11px] uppercase tracking-[0.22em] text-zinc-500">Docker</div>
                      <div className="mt-2">{statusPill(nanoSetupPayload.docker.running ? "Running" : "Needs attention", nanoSetupPayload.docker.running ? "good" : "warn")}</div>
                      <p className="mt-3 text-xs leading-5 text-zinc-500">{nanoSetupPayload.docker.message}</p>
                    </div>
                    <div className="rounded-2xl border border-zinc-800 bg-black/20 p-4">
                      <div className="text-[11px] uppercase tracking-[0.22em] text-zinc-500">CLI agent</div>
                      <div className="mt-2">{statusPill(nanoSetupPayload.setup.cli_agent_ready ? "Configured" : "Missing", nanoSetupPayload.setup.cli_agent_ready ? "good" : "warn")}</div>
                      <p className="mt-3 text-xs leading-5 text-zinc-500">
                        {nanoSetupPayload.database.agent_groups || 0} agent group{nanoSetupPayload.database.agent_groups === 1 ? "" : "s"} wired.
                      </p>
                    </div>
                    <div className="rounded-2xl border border-zinc-800 bg-black/20 p-4">
                      <div className="text-[11px] uppercase tracking-[0.22em] text-zinc-500">Runtime</div>
                      <div className="mt-2">{statusPill(nanoSetupPayload.runtime.state === "running" ? "Running" : "Stopped", nanoSetupPayload.runtime.state === "running" ? "good" : "neutral")}</div>
                      <p className="mt-3 text-xs leading-5 text-zinc-500">Managed by Armorer as a host process.</p>
                    </div>
                    <div className="rounded-2xl border border-zinc-800 bg-black/20 p-4">
                      <div className="text-[11px] uppercase tracking-[0.22em] text-zinc-500">Containers</div>
                      <div className="mt-2">{statusPill(`${nanoSetupPayload.setup.child_containers.length} observed`, nanoSetupPayload.setup.child_containers.length ? "good" : "neutral")}</div>
                      <p className="mt-3 text-xs leading-5 text-zinc-500">Armorer observes NanoClaw-owned children conservatively.</p>
                    </div>
                  </div>

                  <div className="mt-6 grid gap-5 xl:grid-cols-2">
                    <div className="space-y-4">
                      <div className="rounded-[22px] border border-emerald-500/20 bg-emerald-500/[0.06] p-4">
                        <div className="text-sm font-medium text-zinc-100">Model provider</div>
                        <p className="mt-1 text-sm leading-7 text-zinc-400">
                          These provider and model choices come from the NanoClaw setup payload served by Armorer, including any supported hosted providers such as MiniMax.
                        </p>
                        <div className="mt-4 grid gap-3 sm:grid-cols-2">
                          <div>
                            <label className="text-xs font-medium uppercase tracking-[0.2em] text-zinc-500">Provider</label>
                            <select
                              value={nanoSetupForm.provider}
                              onChange={(event) =>
                                setNanoSetupForm((current) =>
                                  current
                                    ? {
                                        ...current,
                                        provider: event.target.value,
                                        model: nanoSetupPayload.options.provider_default_models?.[event.target.value] || current.model,
                                      }
                                    : current,
                                )
                              }
                              className="mt-2 w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100"
                            >
                              {nanoSetupPayload.options.providers.map((provider) => (
                                <option key={provider} value={provider}>{provider}</option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label className="text-xs font-medium uppercase tracking-[0.2em] text-zinc-500">Model</label>
                            <select
                              value={nanoSetupForm.model}
                              onChange={(event) => setNanoSetupForm((current) => current ? { ...current, model: event.target.value } : current)}
                              className="mt-2 w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100"
                            >
                              {nanoProviderModels.map((model) => (
                                <option key={model} value={model}>{model}</option>
                              ))}
                            </select>
                          </div>
                        </div>
                        {nanoSetupForm.provider === "claude" ? (
                          <div className="mt-4 space-y-3">
                            <input
                              type="password"
                              value={nanoSetupForm.anthropicApiKey}
                              onChange={(event) => setNanoSetupForm((current) => current ? { ...current, anthropicApiKey: event.target.value } : current)}
                              className="w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100"
                              placeholder={nanoSetupPayload.model_config.provider_credential_present ? "Leave blank to keep existing Claude/Anthropic credential" : "Anthropic API key or Claude-compatible token"}
                            />
                            <input
                              value={nanoSetupForm.anthropicBaseUrl}
                              onChange={(event) => setNanoSetupForm((current) => current ? { ...current, anthropicBaseUrl: event.target.value } : current)}
                              className="w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100"
                              placeholder="Optional Anthropic-compatible base URL"
                            />
                          </div>
                        ) : nanoSetupForm.provider === "codex" ? (
                          <div className="mt-4 rounded-2xl border border-emerald-500/25 bg-emerald-500/10 px-4 py-3 text-sm leading-6 text-emerald-100">
                            <div>Codex uses device auth on this machine, not an OpenAI API key.</div>
                            <div className="mt-3 flex flex-wrap gap-2">
                              <button
                                type="button"
                                onClick={() => void startNanoCodexLogin()}
                                disabled={nanoSetupBusy}
                                className="inline-flex h-9 items-center justify-center rounded-lg border border-emerald-300/25 bg-emerald-300/10 px-3 text-xs font-semibold text-emerald-100 transition hover:bg-emerald-300/15 disabled:cursor-not-allowed disabled:opacity-60"
                              >
                                {nanoSetupBusy ? "Starting..." : "Start Codex login"}
                              </button>
                            </div>
                            {nanoCodexLoginJobId ? <CodexLoginCard jobId={nanoCodexLoginJobId} /> : null}
                          </div>
                        ) : nanoSetupForm.provider !== "ollama" ? (
                          <div className="mt-4">
                            <input
                              type="password"
                              value={nanoSetupForm.providerApiKey}
                              onChange={(event) => setNanoSetupForm((current) => current ? { ...current, providerApiKey: event.target.value } : current)}
                              className="w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100"
                              placeholder={nanoSetupPayload.model_config.provider_credential_present ? "Leave blank to keep existing provider credential" : "Provider API key"}
                            />
                          </div>
                        ) : null}
                      </div>

                      <div>
                        <label className="text-sm font-medium text-zinc-100">Your display name</label>
                        <input
                          value={nanoSetupForm.displayName}
                          onChange={(event) => setNanoSetupForm((current) => current ? { ...current, displayName: event.target.value } : current)}
                          className="mt-2 w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100"
                          placeholder="Cristian"
                        />
                        <p className="mt-2 text-xs text-zinc-500">Used by NanoClaw when creating the local CLI identity.</p>
                      </div>
                      <div>
                        <label className="text-sm font-medium text-zinc-100">CLI agent name</label>
                        <input
                          value={nanoSetupForm.agentName}
                          onChange={(event) => setNanoSetupForm((current) => current ? { ...current, agentName: event.target.value } : current)}
                          className="mt-2 w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100"
                          placeholder="Terminal Agent"
                        />
                      </div>
                      <div>
                        <label className="text-sm font-medium text-zinc-100">Timezone</label>
                        <input
                          value={nanoSetupForm.timezone}
                          onChange={(event) => setNanoSetupForm((current) => current ? { ...current, timezone: event.target.value } : current)}
                          className="mt-2 w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100"
                          placeholder="America/New_York"
                        />
                      </div>
                    </div>

                    <div className="space-y-4">
                    <div className="rounded-[22px] border border-zinc-800/80 bg-zinc-900/70 p-4">
                      <div className="text-sm font-medium text-zinc-100">Channels</div>
                      <p className="mt-1 text-sm leading-7 text-zinc-400">
                        Pick the channels this NanoClaw agent should use, or start without messaging and add a channel later.
                      </p>
                      <div className="mt-4 space-y-3">
                        <button
                          type="button"
                          onClick={() => setNanoSetupForm((current) => current ? { ...current, enabledChannels: [] } : current)}
                          className={`w-full rounded-2xl border p-3 text-left text-sm transition ${
                            nanoSetupForm.enabledChannels.length === 0
                              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-100"
                              : "border-zinc-800/70 bg-zinc-950/60 text-zinc-200 hover:border-zinc-700"
                          }`}
                        >
                          <span className="flex items-start justify-between gap-3">
                            <span>
                              <span className="block font-medium text-zinc-100">No channels for now</span>
                              <span className="mt-1 block text-xs leading-5 text-zinc-500">Configure NanoClaw for local use without Telegram, Slack, or Discord.</span>
                            </span>
                            {statusPill(nanoSetupForm.enabledChannels.length === 0 ? "Selected" : "Optional", nanoSetupForm.enabledChannels.length === 0 ? "good" : "neutral")}
                          </span>
                        </button>
                        {nanoSetupPayload.channels.options.map((channel) => {
                          const selected = nanoSetupForm.enabledChannels.includes(channel.key);
                          return (
                            <label key={channel.key} className="flex items-start gap-3 rounded-2xl border border-zinc-800/70 bg-zinc-950/60 p-3 text-sm text-zinc-200">
                              <input
                                type="checkbox"
                                checked={selected}
                                onChange={(event) =>
                                  setNanoSetupForm((current) =>
                                    current
                                      ? {
                                          ...current,
                                          enabledChannels: event.target.checked
                                            ? [...new Set([...current.enabledChannels, channel.key])]
                                            : current.enabledChannels.filter((value) => value !== channel.key),
                                        }
                                      : current,
                                  )
                                }
                              />
                              <span className="min-w-0">
                                <span className="block font-medium text-zinc-100">{channel.name}</span>
                                <span className="mt-1 block text-xs leading-5 text-zinc-500">{channel.description}</span>
                                <span className="mt-2 flex flex-wrap gap-2">
                                  {statusPill(channel.configured ? "Configured" : "Needs setup", channel.configured ? "good" : "warn")}
                                  {statusPill(channel.setup_mode.replace("_", " "), "neutral")}
                                </span>
                              </span>
                            </label>
                          );
                        })}
                      </div>
                      {nanoSetupForm.enabledChannels.length === 0 ? (
                        <div className="mt-4 rounded-2xl border border-emerald-500/20 bg-emerald-500/[0.07] px-4 py-3 text-sm leading-6 text-emerald-100/85">
                          No channel credentials are needed for this setup.
                        </div>
                      ) : null}
                      {nanoSetupForm.enabledChannels.includes("telegram") ? (
                        <input
                          type="password"
                          value={nanoSetupForm.telegramBotToken}
                          onChange={(event) => setNanoSetupForm((current) => current ? { ...current, telegramBotToken: event.target.value } : current)}
                          className="mt-4 w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100"
                          placeholder="Telegram bot token for NanoClaw"
                        />
                      ) : null}
                      {nanoSetupForm.enabledChannels.includes("slack") ? (
                        <div className="mt-4 grid gap-3 sm:grid-cols-2">
                          <input type="password" value={nanoSetupForm.slackBotToken} onChange={(event) => setNanoSetupForm((current) => current ? { ...current, slackBotToken: event.target.value } : current)} className="rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100" placeholder="Slack bot token" />
                          <input type="password" value={nanoSetupForm.slackSigningSecret} onChange={(event) => setNanoSetupForm((current) => current ? { ...current, slackSigningSecret: event.target.value } : current)} className="rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100" placeholder="Slack signing secret" />
                        </div>
                      ) : null}
                      {nanoSetupForm.enabledChannels.includes("discord") ? (
                        <div className="mt-4 grid gap-3">
                          <input type="password" value={nanoSetupForm.discordBotToken} onChange={(event) => setNanoSetupForm((current) => current ? { ...current, discordBotToken: event.target.value } : current)} className="rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100" placeholder="Discord bot token" />
                          <div className="grid gap-3 sm:grid-cols-2">
                            <input value={nanoSetupForm.discordApplicationId} onChange={(event) => setNanoSetupForm((current) => current ? { ...current, discordApplicationId: event.target.value } : current)} className="rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100" placeholder="Discord application id" />
                            <input type="password" value={nanoSetupForm.discordPublicKey} onChange={(event) => setNanoSetupForm((current) => current ? { ...current, discordPublicKey: event.target.value } : current)} className="rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100" placeholder="Discord public key" />
                          </div>
                        </div>
                      ) : null}
                    </div>

                    <div className="rounded-[22px] border border-zinc-800/80 bg-zinc-900/70 p-4">
                      <div className="text-sm font-medium text-zinc-100">Runtime prep</div>
                      <p className="mt-1 text-sm leading-7 text-zinc-400">
                        Armorer automatically builds/verifies the NanoClaw container image and creates default local routing during apply. Native service install stays off so Armorer remains the runtime manager.
                      </p>
                    </div>
                    </div>
                  </div>

                  <div className="mt-6 rounded-[22px] border border-zinc-800/80 bg-zinc-900/70 p-4">
                    <div className="flex items-start gap-3">
                      <ShieldCheck className="mt-0.5 h-4 w-4 text-emerald-300" />
                      <div className="text-sm leading-7 text-zinc-300">
                        Review: Armorer will configure provider <span className="font-medium text-zinc-100">{nanoSetupForm.provider}</span>, model <span className="font-medium text-zinc-100">{nanoSetupForm.model}</span>, {nanoSetupForm.enabledChannels.length ? `${nanoSetupForm.enabledChannels.length} channel${nanoSetupForm.enabledChannels.length === 1 ? "" : "s"}` : "no channels"}, write timezone <span className="font-medium text-zinc-100">{nanoSetupForm.timezone}</span>, then automatically prepare NanoClaw runtime and local routing.
                      </div>
                    </div>
                  </div>

                  {nanoSetupMessage ? (
                    <div className="mt-4 rounded-2xl border border-emerald-500/20 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200">
                      {nanoSetupMessage}
                    </div>
                  ) : null}

                  <div className="mt-5 flex flex-wrap gap-3">
                    <button
                      type="button"
                      onClick={() => void applyNanoSetup()}
                      disabled={nanoSetupBusy || !nanoSetupForm.displayName.trim()}
                      className="inline-flex items-center gap-2 rounded-2xl bg-emerald-400 px-5 py-3 text-sm font-semibold text-zinc-950 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {nanoSetupBusy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                      Apply NanoClaw setup
                    </button>
                    <button
                      type="button"
                      onClick={() => setNanoSetupAgentAlias("")}
                      className="rounded-2xl border border-zinc-700 px-5 py-3 text-sm text-zinc-200 hover:bg-zinc-800"
                    >
                      Close
                    </button>
                    <Link
                      href={`/jobs`}
                      className="rounded-2xl border border-zinc-700 px-5 py-3 text-sm text-zinc-200 hover:bg-zinc-800"
                    >
                      View jobs
                    </Link>
                  </div>
                </div>
              ) : null}

              {isExpanded && !setupPayload ? (
                <SetupLoadingCard
                  alias={setupAgentAlias}
                  stageIndex={setupLoadingStageIndex}
                  message={setupMessage}
                />
              ) : null}

              {isExpanded && setupPayload && setupForm ? (
                <div className="mt-6 rounded-[24px] border border-zinc-800/80 bg-zinc-950/55 p-5">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">OpenClaw setup</div>
                      <h3 className="mt-2 text-[1.15rem] font-semibold tracking-tight text-zinc-50">Model, Telegram, skills, review</h3>
                      <p className="mt-2 text-sm leading-7 text-zinc-400">
                        Armorer applies this configuration for OpenClaw directly. Your Telegram identity can be reused for allowlists, but the bot token below is specific to this agent.
                      </p>
                    </div>
                    <Sparkles className="h-5 w-5 text-zinc-500" />
                  </div>

                  <div className="mt-6 grid gap-6 xl:grid-cols-2">
                    <div className="space-y-4">
                      <div>
                        <label className="text-sm font-medium text-zinc-100">Provider</label>
                        <select
                          value={setupForm.provider}
                          onChange={(event) =>
                            setSetupForm((current) =>
                              current
                                ? {
                                    ...current,
                                    provider: event.target.value,
                                    model: setupPayload.context.options.provider_default_models?.[event.target.value] || current.model,
                                  }
                                : current,
                            )
                          }
                          className="mt-2 w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100"
                        >
                          {setupPayload.context.options.providers.map((provider) => (
                            <option key={provider} value={provider}>
                              {provider}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="text-sm font-medium text-zinc-100">Model ID</label>
                        <select
                          value={setupForm.model}
                          onChange={(event) => setSetupForm((current) => current ? { ...current, model: event.target.value } : current)}
                          className="mt-2 w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100"
                        >
                          {selectedProviderModels.map((model) => (
                            <option key={model} value={model}>
                              {model}
                            </option>
                          ))}
                        </select>
                        {selectedProviderDefaultModel ? (
                          <p className="mt-2 text-xs text-zinc-500">Recommended default: {selectedProviderDefaultModel}</p>
                        ) : null}
                        {setupPayload.context.options.provider_discovery_error ? (
                          <p className="mt-2 text-xs text-amber-300">
                            OpenClaw model discovery fell back to defaults: {setupPayload.context.options.provider_discovery_error}
                          </p>
                        ) : null}
                      </div>

                      <div>
                        <label className="text-sm font-medium text-zinc-100">Provider API credential</label>
                        <input
                          type="password"
                          value={setupForm.providerApiKey}
                          onChange={(event) => setSetupForm((current) => current ? { ...current, providerApiKey: event.target.value } : current)}
                          className="mt-2 w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100"
                          placeholder={setupPayload.setup.provider_credential_present ? "Leave blank to keep the current credential" : "Paste the credential for this provider"}
                        />
                      </div>
                    </div>

                    <div className="space-y-4">
                      <div className="rounded-[22px] border border-zinc-800/80 bg-zinc-900/70 p-4">
                        <div className="flex items-start justify-between gap-3">
                          <div>
                            <div className="text-sm font-medium text-zinc-100">Telegram channel</div>
                            <p className="mt-1 text-sm leading-7 text-zinc-400">OpenClaw uses its own Telegram bot token. Armorer can seed the OpenClaw allowlist from your existing Armorer Telegram identity.</p>
                          </div>
                          {statusPill(setupForm.telegramEnabled ? "Enabled" : "Disabled", setupForm.telegramEnabled ? "good" : "neutral")}
                        </div>
                        <label className="mt-4 flex items-center gap-3 text-sm text-zinc-200">
                          <input
                            type="checkbox"
                            checked={setupForm.telegramEnabled}
                            onChange={(event) => setSetupForm((current) => current ? { ...current, telegramEnabled: event.target.checked } : current)}
                          />
                          Enable Telegram for this agent
                        </label>
                        {setupForm.telegramEnabled ? (
                          <>
                            <input
                              type="password"
                              value={setupForm.telegramBotToken}
                              onChange={(event) => setSetupForm((current) => current ? { ...current, telegramBotToken: event.target.value } : current)}
                              className="mt-4 w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100"
                              placeholder="Bot token for this OpenClaw agent"
                            />
                            <label className="mt-3 flex items-start gap-3 text-sm text-zinc-200">
                              <input
                                type="checkbox"
                                checked={setupForm.reuseArmorerTelegramIdentity}
                                onChange={(event) =>
                                  setSetupForm((current) => current ? { ...current, reuseArmorerTelegramIdentity: event.target.checked } : current)
                                }
                              />
                              <span>
                                Reuse my existing Armorer Telegram identity for OpenClaw allowlists.
                                {setupPayload.armorer_telegram_identity.available ? (
                                  <span className="mt-1 block text-xs text-zinc-500">
                                    Armorer can seed OpenClaw from chat/user IDs like {setupPayload.armorer_telegram_identity.alert_chat_id || setupPayload.armorer_telegram_identity.admin_user_ids[0]}.
                                  </span>
                                ) : (
                                  <span className="mt-1 block text-xs text-zinc-500">Armorer Telegram identity is not available yet.</span>
                                )}
                              </span>
                            </label>
                            <input
                              value={setupForm.pairingCode}
                              onChange={(event) => setSetupForm((current) => current ? { ...current, pairingCode: event.target.value } : current)}
                              className="mt-4 w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm uppercase tracking-[0.2em] text-zinc-100"
                              placeholder="Optional pairing code"
                            />
                          </>
                        ) : null}
                      </div>

                      <div className="rounded-[22px] border border-zinc-800/80 bg-zinc-900/70 p-4">
                        <div className="text-sm font-medium text-zinc-100">Skills</div>
                        <p className="mt-1 text-sm leading-7 text-zinc-400">Only ready skills should be enabled here. Armorer will skip anything that is missing credentials or runtime dependencies.</p>
                        <div className="mt-4 space-y-3">
                          {setupPayload.context.options.skills.map((skill) => {
                            const selected = setupForm.enabledSkills.includes(skill.key);
                            return (
                              <label key={skill.key} className="flex items-start gap-3 rounded-2xl border border-zinc-800/70 bg-zinc-950/60 p-3 text-sm text-zinc-200">
                                <input
                                  type="checkbox"
                                  checked={selected}
                                  onChange={(event) =>
                                    setSetupForm((current) =>
                                      current
                                        ? {
                                            ...current,
                                            enabledSkills: event.target.checked
                                              ? [...current.enabledSkills, skill.key]
                                              : current.enabledSkills.filter((value) => value !== skill.key),
                                          }
                                        : current,
                                    )
                                  }
                                />
                                <span className="min-w-0">
                                  <span className="block font-medium text-zinc-100">{skill.name || skill.key}</span>
                                  {skill.description ? <span className="mt-1 block text-xs leading-6 text-zinc-500">{skill.description}</span> : null}
                                  <span className="mt-2 flex flex-wrap gap-2">
                                    {statusPill(skill.ready ? "Ready" : "Needs attention", skill.ready ? "good" : "warn")}
                                    {skill.missing_env?.length ? statusPill(`Missing ${skill.missing_env.join(", ")}`, "warn") : null}
                                    {skill.missing_bins?.length ? statusPill(`Runtime ${skill.missing_bins.join(", ")}`, "warn") : null}
                                  </span>
                                </span>
                              </label>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="mt-6 rounded-[22px] border border-zinc-800/80 bg-zinc-900/70 p-4">
                    <div className="flex items-start gap-3">
                      <ShieldCheck className="mt-0.5 h-4 w-4 text-emerald-300" />
                      <div className="text-sm leading-7 text-zinc-300">
                        Review: Armorer will configure OpenClaw with provider <span className="font-medium text-zinc-100">{setupForm.provider}</span>, model <span className="font-medium text-zinc-100">{setupForm.model}</span>, Telegram <span className="font-medium text-zinc-100">{setupForm.telegramEnabled ? "enabled" : "disabled"}</span>, and {setupForm.enabledSkills.length || 0} selected skill{setupForm.enabledSkills.length === 1 ? "" : "s"}.
                      </div>
                    </div>
                  </div>

                  {setupMessage ? (
                    <div className="mt-4 rounded-2xl border border-emerald-500/20 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200">
                      {setupMessage}
                    </div>
                  ) : null}

                  <div className="mt-5 flex flex-wrap gap-3">
                    <button
                      type="button"
                      onClick={() => void applySetup()}
                      disabled={setupBusy}
                      className="inline-flex items-center gap-2 rounded-2xl bg-emerald-400 px-5 py-3 text-sm font-semibold text-zinc-950 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {setupBusy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                      Apply setup
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setSetupAgentAlias("");
                        router.push("/agents/installed");
                      }}
                      className="rounded-2xl border border-zinc-700 px-5 py-3 text-sm text-zinc-200 hover:bg-zinc-800"
                    >
                      Close
                    </button>
                    {setupPayload.pending_pairings?.length ? (
                      <div className="inline-flex items-center gap-2 rounded-2xl border border-amber-500/20 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
                        <MessageSquareShare className="h-4 w-4" />
                        Pending pairing detected. Paste the code above to approve it during setup.
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </article>
          );
        })}
      </section>

      {detailAlias && payload && !visibleAgents.length && !detailPendingInstallVisible ? (
        <section className={`${panelClass()} p-6`}>
          <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Agent detail</div>
          <h2 className="mt-2 text-[1.2rem] font-semibold tracking-tight text-zinc-50">Agent not found</h2>
          <p className="mt-2 text-sm leading-7 text-zinc-400">
            Armorer does not currently have an installed agent named <span className="text-zinc-200">{detailAlias}</span>.
          </p>
          <div className="mt-4">
            <Link href="/agents/installed" className="rounded-2xl border border-zinc-700 px-4 py-2 text-sm text-zinc-200 hover:bg-zinc-800">
              Back to Your Agents
            </Link>
          </div>
        </section>
      ) : null}

      {!visibleAgents.length && !pendingInstallCardVisible && !detailAlias ? (
        <section className="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/30 p-6 text-sm text-zinc-400">
          No managed agents were returned by Armorer.
        </section>
      ) : null}
    </div>
    </main>
  );
}
