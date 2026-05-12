"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Bot,
  CheckCircle2,
  ChevronRight,
  Container,
  LoaderCircle,
  MessageSquareShare,
  RadioTower,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { authorizedFetch } from "@/lib/authed-fetch";
import { loadInitialUiToken } from "@/lib/ui-token";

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
      paired?: boolean;
      paired_groups?: number;
      setup_mode: string;
    }>;
  };
  options: {
    providers: string[];
    installed_providers?: string[];
    provider_default_models: Record<string, string>;
    provider_models: Record<string, string[]>;
    provider_addons?: Array<{
      key: string;
      name: string;
      skill: string;
      summary: string;
      credential_hint: string;
      installed: boolean;
      available: boolean;
    }>;
  };
  environment: {
    env_file_present: boolean;
    timezone: string;
    credential_gateway?: string;
    onecli_api_host: string;
    onecli_token_present: boolean;
    anthropic_token_present: boolean;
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
    credential_gateway?: string;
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
  anthropicApiKey: string;
  anthropicBaseUrl: string;
  credentialGateway: string;
  onecliApiHost: string;
  onecliApiToken: string;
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

type WizardStep = 1 | 2 | 3 | 4 | 5 | 6;
type Tone = "good" | "warn" | "neutral" | "error";

type JobPayload = {
  job_id: string;
  status: string;
  phase: string;
  message: string;
  recent_output?: string[];
};

type ProviderAddonJob = {
  provider: string;
  jobId: string;
};

type InlineJob = {
  jobId: string;
};

const wizardSteps: Array<{ id: WizardStep; label: string }> = [
  { id: 1, label: "Model" },
  { id: 2, label: "Channels" },
  { id: 3, label: "Identity" },
  { id: 4, label: "Runtime" },
  { id: 5, label: "Review" },
  { id: 6, label: "Pairing" },
];

const setupLoadStages = [
  { title: "Connect", detail: "Loading the installed NanoClaw agent." },
  { title: "Runtime", detail: "Checking Docker and host process state." },
  { title: "Models", detail: "Reading provider and model choices." },
  { title: "Channels", detail: "Checking available messaging adapters." },
  { title: "Ready", detail: "Building the guided setup flow." },
];

function panelClass() {
  return "rounded-[28px] border border-zinc-800/70 bg-[linear-gradient(180deg,rgba(24,24,27,0.82),rgba(9,9,11,0.9))] shadow-[0_18px_50px_rgba(0,0,0,0.22)]";
}

function tonePill(label: string, tone: Tone = "neutral") {
  const toneClass =
    tone === "good"
      ? "border-emerald-500/20 bg-emerald-500/10 text-emerald-200"
      : tone === "warn"
        ? "border-amber-500/20 bg-amber-500/10 text-amber-200"
        : tone === "error"
          ? "border-rose-500/20 bg-rose-500/10 text-rose-200"
          : "border-zinc-700 bg-zinc-900/80 text-zinc-300";
  return <span className={`rounded-full border px-3 py-1 text-xs font-medium ${toneClass}`}>{label}</span>;
}

function extractTelegramPairingCode(job: JobPayload | null): string {
  let inCodeBlock = false;
  let code = "";
  for (const rawLine of job?.recent_output || []) {
    const line = String(rawLine || "").trim();
    if (line === "=== NANOCLAW SETUP: PAIR_TELEGRAM_CODE ===") {
      inCodeBlock = true;
      continue;
    }
    if (inCodeBlock && line.startsWith("CODE:")) {
      code = line.slice("CODE:".length).trim();
      continue;
    }
    if (inCodeBlock && line === "=== END ===") {
      inCodeBlock = false;
    }
  }
  return code;
}

function isTerminalJobStatus(status?: string) {
  const normalized = String(status || "").toLowerCase();
  return normalized === "completed" || normalized === "failed" || normalized === "cancelled";
}

function newNanoClawSetupForm(payload: NanoClawSetupPayload): NanoClawSetupForm {
  const defaults = payload.defaults || {};
  const provider = defaults.provider || payload.model_config?.provider || "claude";
  const model =
    defaults.model ||
    payload.model_config?.model ||
    payload.options.provider_default_models?.[provider] ||
    "";
  return {
    displayName: defaults.display_name || payload.database?.cli_display_name || "Operator",
    agentName: defaults.agent_name || payload.model_config?.assistant_name || "Terminal Agent",
    provider,
    model,
    anthropicApiKey: "",
    anthropicBaseUrl: "",
    credentialGateway: defaults.credential_gateway || payload.environment?.credential_gateway || "local",
    onecliApiHost: payload.environment?.onecli_api_host || "https://app.onecli.sh",
    onecliApiToken: "",
    enabledChannels: defaults.enabled_channels?.length
      ? defaults.enabled_channels
      : payload.channels?.enabled?.length
        ? payload.channels.enabled
        : ["telegram"],
    telegramBotToken: "",
    slackBotToken: "",
    slackSigningSecret: "",
    discordBotToken: "",
    discordApplicationId: "",
    discordPublicKey: "",
    timezone: defaults.timezone || payload.environment?.timezone || "UTC",
    buildContainer: defaults.build_container !== false,
    initCliAgent: defaults.init_cli_agent !== false,
    setupService: Boolean(defaults.setup_service),
  };
}

function SetupLoadingPanel({ alias, stageIndex, message }: { alias: string; stageIndex: number; message?: string }) {
  const clampedStage = Math.min(Math.max(stageIndex, 0), setupLoadStages.length - 1);
  const progress = `${((clampedStage + 1) / setupLoadStages.length) * 100}%`;
  return (
    <div className="space-y-6">
      <Link href={`/agents/installed/${encodeURIComponent(alias)}`} className="inline-flex items-center gap-2 text-sm text-zinc-400 hover:text-zinc-200">
        <ArrowLeft className="h-4 w-4" />
        Back to {alias}
      </Link>
      <section className={`${panelClass()} p-7`}>
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">NanoClaw setup</div>
            <h1 className="mt-2 text-[1.7rem] font-semibold tracking-tight text-zinc-50">Preparing setup for {alias}</h1>
            <p className="mt-2 max-w-2xl text-sm leading-7 text-zinc-400">
              Armorer is reading NanoClaw local state before showing editable settings. Fresh installs can take a moment while dependencies settle.
            </p>
          </div>
          <LoaderCircle className="h-5 w-5 animate-spin text-emerald-300" />
        </div>
        <div className="mt-6 h-1.5 overflow-hidden rounded-full bg-zinc-900">
          <div className="h-full rounded-full bg-[linear-gradient(90deg,#34d399,#a7f3d0)] transition-all duration-500" style={{ width: progress }} />
        </div>
        <div className="mt-6 grid gap-2 md:grid-cols-5">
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
        {message ? <div className="mt-4 rounded-2xl border border-amber-500/20 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">{message}</div> : null}
      </section>
    </div>
  );
}

function FieldLabel({ children }: { children: React.ReactNode }) {
  return <label className="text-sm font-medium text-zinc-100">{children}</label>;
}

export function NanoClawSetupWorkspace({ alias }: { alias: string }) {
  const [token, setToken] = useState("");
  const [payload, setPayload] = useState<NanoClawSetupPayload | null>(null);
  const [form, setForm] = useState<NanoClawSetupForm | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingStageIndex, setLoadingStageIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [messageTone, setMessageTone] = useState<Tone>("neutral");
  const [currentStep, setCurrentStep] = useState<WizardStep>(1);
  const [installingProvider, setInstallingProvider] = useState("");
  const [providerAddonJob, setProviderAddonJob] = useState<ProviderAddonJob | null>(null);
  const [providerAddonJobPayload, setProviderAddonJobPayload] = useState<JobPayload | null>(null);
  const [setupJob, setSetupJob] = useState<InlineJob | null>(null);
  const [setupJobPayload, setSetupJobPayload] = useState<JobPayload | null>(null);
  const [pairingJob, setPairingJob] = useState<InlineJob | null>(null);
  const [pairingJobPayload, setPairingJobPayload] = useState<JobPayload | null>(null);
  const [pairingMessage, setPairingMessage] = useState("");
  const [pairingMessageTone, setPairingMessageTone] = useState<Tone>("neutral");

  const reloadSetup = async (activeToken: string) => {
    const res = await authorizedFetch(`/api/nanoclaw/setup?agent=${encodeURIComponent(alias)}`, { method: "GET" }, {
      token: activeToken,
      onTokenChange: setToken,
    });
    const data = (await res.json().catch(() => null)) as NanoClawSetupPayload | { detail?: string; message?: string } | null;
    if (!res.ok || !data || !("ok" in data)) {
      const errorData = data as { detail?: string; message?: string } | null;
      throw new Error(String(errorData?.detail || errorData?.message || "Armorer could not load NanoClaw setup."));
    }
    setPayload(data);
    setForm((current) => current || newNanoClawSetupForm(data));
    return data;
  };

  useEffect(() => {
    void loadInitialUiToken().then((value) => setToken(value));
  }, []);

  useEffect(() => {
    if (!token || !alias) return;
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      try {
        await reloadSetup(token);
        if (!cancelled) {
          setMessage("");
          setMessageTone("neutral");
        }
      } catch (error) {
        if (!cancelled) {
          setMessage(error instanceof Error ? error.message : "NanoClaw setup is unavailable.");
          setMessageTone("error");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [alias, token]);

  useEffect(() => {
    if (!loading) {
      setLoadingStageIndex(0);
      return;
    }
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setLoadingStageIndex(Math.min(setupLoadStages.length - 1, Math.floor((Date.now() - startedAt) / 3000)));
    }, 500);
    return () => window.clearInterval(timer);
  }, [loading]);

  useEffect(() => {
    if (!providerAddonJob?.jobId) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetch(`/api/jobs/${encodeURIComponent(providerAddonJob.jobId)}`, { cache: "no-store" });
        if (!res.ok) {
          window.setTimeout(poll, 1800);
          return;
        }
        const data = (await res.json()) as JobPayload;
        if (cancelled) return;
        setProviderAddonJobPayload(data);
        const status = String(data.status || "").toLowerCase();
        if (status === "completed") {
          setInstallingProvider((current) => current === providerAddonJob.provider ? "" : current);
          setMessage(`${providerAddonJob.provider} provider installed. Refresh this setup page to load the new provider option.`);
          setMessageTone("good");
          return;
        }
        if (status === "failed") {
          setInstallingProvider((current) => current === providerAddonJob.provider ? "" : current);
          setMessage(data.message || `${providerAddonJob.provider} provider install failed. Open job details for the terminal output.`);
          setMessageTone("error");
          return;
        }
        window.setTimeout(poll, 1800);
      } catch {
        window.setTimeout(poll, 2200);
      }
    };
    void poll();
    return () => {
      cancelled = true;
    };
  }, [providerAddonJob]);

  useEffect(() => {
    if (!setupJob?.jobId) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetch(`/api/jobs/${encodeURIComponent(setupJob.jobId)}`, { cache: "no-store" });
        if (!res.ok) {
          window.setTimeout(poll, 1800);
          return;
        }
        const data = (await res.json()) as JobPayload;
        if (cancelled) return;
        setSetupJobPayload(data);
        const status = String(data.status || "").toLowerCase();
        if (status === "completed") {
          setMessage("NanoClaw setup applied. If Telegram is enabled, pair the bot from the Telegram card on this page.");
          setMessageTone("good");
          try {
            const nextPayload = await reloadSetup(token);
            if (!cancelled) setForm(newNanoClawSetupForm(nextPayload));
            if (!cancelled && form?.enabledChannels.includes("telegram")) setCurrentStep(6);
          } catch {
            // The visible job completion is still useful; the next manual refresh will reload setup state.
          }
          return;
        }
        if (status === "failed") {
          setMessage(data.message || "NanoClaw setup failed. Open job details for the terminal output.");
          setMessageTone("error");
          return;
        }
        window.setTimeout(poll, 1800);
      } catch {
        window.setTimeout(poll, 2200);
      }
    };
    void poll();
    return () => {
      cancelled = true;
    };
  }, [setupJob, token]);

  useEffect(() => {
    if (!pairingJob?.jobId) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetch(`/api/jobs/${encodeURIComponent(pairingJob.jobId)}`, { cache: "no-store" });
        if (!res.ok) {
          window.setTimeout(poll, 1800);
          return;
        }
        const data = (await res.json()) as JobPayload;
        if (cancelled) return;
        setPairingJobPayload(data);
        const status = String(data.status || "").toLowerCase();
        if (status === "completed") {
          setMessage("Telegram pairing completed. NanoClaw can now receive messages from the paired chat.");
          setMessageTone("good");
          try {
            await reloadSetup(token);
          } catch {
            // Non-fatal; the next refresh will pick up paired state.
          }
          return;
        }
        if (status === "failed") {
          setMessage(data.message || "Telegram pairing failed. Open job details for the terminal output.");
          setMessageTone("error");
          return;
        }
        window.setTimeout(poll, 1800);
      } catch {
        window.setTimeout(poll, 2200);
      }
    };
    void poll();
    return () => {
      cancelled = true;
    };
  }, [pairingJob, token]);

  const providerModels = useMemo(() => {
    if (!payload || !form) return [];
    return [
      ...new Set(
        [
          ...(payload.options.provider_models?.[form.provider] || []),
          payload.options.provider_default_models?.[form.provider] || "",
          form.model,
        ].filter(Boolean),
      ),
    ];
  }, [payload, form]);

  const installedProviders = useMemo(() => {
    if (!payload) return new Set<string>();
    return new Set(payload.options.installed_providers?.length ? payload.options.installed_providers : payload.options.providers);
  }, [payload]);

  if (loading) {
    return <SetupLoadingPanel alias={alias} stageIndex={loadingStageIndex} message={message} />;
  }

  if (!payload || !form) {
    return (
      <div className="space-y-6">
        <Link href="/agents/installed" className="inline-flex items-center gap-2 text-sm text-zinc-400 hover:text-zinc-200">
          <ArrowLeft className="h-4 w-4" />
          Back to Your Agents
        </Link>
        <section className={`${panelClass()} p-8`}>
          <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">NanoClaw setup</div>
          <h1 className="mt-2 text-[1.7rem] font-semibold tracking-tight text-zinc-50">Setup unavailable</h1>
          <p className="mt-2 text-sm leading-7 text-zinc-400">
            Armorer could not find an installed NanoClaw agent named <span className="text-zinc-200">{alias}</span>.
          </p>
          {message ? <p className="mt-4 text-sm text-amber-200">{message}</p> : null}
        </section>
      </div>
    );
  }

  const channelConfigured = (key: string) => Boolean(payload.channels.options.find((option) => option.key === key)?.configured);
  const telegramChannel = payload.channels.options.find((option) => option.key === "telegram");
  const telegramTokenDrafted = Boolean(form.telegramBotToken.trim());
  const telegramConfigured = Boolean(telegramChannel?.configured);
  const telegramPaired = Boolean(telegramChannel?.paired);
  const setupJobRunning = Boolean(setupJob && !isTerminalJobStatus(setupJobPayload?.status));
  const pairingJobRunning = Boolean(pairingJob && !isTerminalJobStatus(pairingJobPayload?.status));
  const selectedProviderInstalled = installedProviders.has(form.provider);
  const selectedProviderAddon = payload.options.provider_addons?.find((addon) => addon.key === form.provider);
  const selectedProviderDisplayName = selectedProviderAddon?.name || form.provider;
  const providerAddonRunning = Boolean(providerAddonJob && !isTerminalJobStatus(providerAddonJobPayload?.status));
  const selectedProviderAddonInstalling = Boolean(
    selectedProviderAddon && (installingProvider === selectedProviderAddon.key || (providerAddonRunning && providerAddonJob?.provider === selectedProviderAddon.key)),
  );
  const oneCliSelected = form.credentialGateway === "onecli";
  const oneCliReady = Boolean(payload.environment.onecli_token_present || form.onecliApiToken.trim());
  const credentialGatewayReady = !oneCliSelected || oneCliReady;
  const channelHasCredential = (key: string) => {
    if (key === "telegram") return channelConfigured(key) || Boolean(form.telegramBotToken.trim());
    if (key === "slack") return channelConfigured(key) || Boolean(form.slackBotToken.trim());
    if (key === "discord") return channelConfigured(key) || Boolean(form.discordBotToken.trim());
    return channelConfigured(key);
  };
  const selectedChannelsReady = form.enabledChannels.every(channelHasCredential);
  const telegramSelected = form.enabledChannels.includes("telegram");
  const setupApplied = Boolean(!payload.setup.requires_setup || setupJobPayload?.status === "completed");
  const stepCompletion: Record<WizardStep, boolean> = {
    1: Boolean(form.provider && form.model && selectedProviderInstalled && credentialGatewayReady),
    2: form.enabledChannels.length > 0 && selectedChannelsReady,
    3: Boolean(form.displayName.trim() && form.agentName.trim() && form.timezone.trim()),
    4: Boolean(payload.docker.running || !form.buildContainer),
    5: false,
    6: !telegramSelected || telegramPaired,
  };
  stepCompletion[5] = stepCompletion[1] && stepCompletion[2] && stepCompletion[3] && stepCompletion[4];
  const completedVisibleSteps = wizardSteps.filter((step) => stepCompletion[step.id]).length;
  const firstIncompleteStep = wizardSteps.find((step) => !stepCompletion[step.id])?.id || 5;
  const feedbackBoxClass =
    messageTone === "error"
      ? "border-amber-500/20 bg-amber-500/10 text-amber-200"
      : "border-emerald-500/20 bg-emerald-500/10 text-emerald-200";
  const showContextAside = currentStep >= 3 && currentStep <= 5;

  const applySetup = async () => {
    setBusy(true);
    setMessage("");
    try {
      const res = await authorizedFetch(`/api/nanoclaw/setup?agent=${encodeURIComponent(alias)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      }, {
        token,
        onTokenChange: setToken,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setMessage(data?.detail || data?.message || "NanoClaw setup failed.");
        setMessageTone("error");
        return;
      }
      if (data?.job_id) {
        localStorage.setItem("armorer.activeJobId", data.job_id);
        setSetupJob({ jobId: data.job_id });
        setSetupJobPayload({
          job_id: data.job_id,
          status: "running",
          phase: "setup",
          message: data?.message || "NanoClaw setup is running.",
        });
        setMessage(data?.message || "NanoClaw setup is running. You can stay here while Armorer applies it.");
        setMessageTone("good");
        return;
      }
      setMessage(data?.message || "NanoClaw setup applied.");
      setMessageTone("good");
      const nextPayload = await reloadSetup(token);
      setForm(newNanoClawSetupForm(nextPayload));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "NanoClaw setup failed.");
      setMessageTone("error");
    } finally {
      setBusy(false);
    }
  };

  const startTelegramPairing = async () => {
    if (!telegramConfigured) {
      setPairingMessage(
        telegramTokenDrafted
          ? "Apply NanoClaw setup first so Armorer can save the Telegram token and install the adapter."
          : "Add a Telegram bot token in Step 2, then apply setup before pairing.",
      );
      setPairingMessageTone("warn");
      return;
    }
    if (setupJobRunning) {
      setPairingMessage("Wait for NanoClaw setup to finish before starting Telegram pairing.");
      setPairingMessageTone("warn");
      return;
    }
    if (pairingJobRunning) {
      setPairingMessage("Telegram pairing is already running. Send the code shown here to your bot.");
      setPairingMessageTone("warn");
      return;
    }
    setBusy(true);
    setMessage("");
    setPairingMessage("");
    try {
      const res = await authorizedFetch(`/api/nanoclaw/telegram-pair?agent=${encodeURIComponent(alias)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ intent: "main" }),
      }, {
        token,
        onTokenChange: setToken,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setPairingMessage(data?.detail || data?.message || "Could not start Telegram pairing.");
        setPairingMessageTone("error");
        return;
      }
      if (data?.job_id) {
        localStorage.setItem("armorer.activeJobId", data.job_id);
        setPairingJob({ jobId: data.job_id });
        setPairingJobPayload({
          job_id: data.job_id,
          status: "running",
          phase: "telegram-pairing",
          message: data?.message || "Telegram pairing is running.",
        });
        setPairingMessage(data?.message || "Telegram pairing started. Send the code shown here to your bot.");
        setPairingMessageTone("good");
      }
    } catch (error) {
      setPairingMessage(error instanceof Error ? error.message : "Could not start Telegram pairing.");
      setPairingMessageTone("error");
    } finally {
      setBusy(false);
    }
  };

  const installProviderAddon = async (provider: string) => {
    setInstallingProvider(provider);
    setMessage("");
    let startedJob = false;
    try {
      const res = await authorizedFetch(`/api/nanoclaw/provider-addon?agent=${encodeURIComponent(alias)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider }),
      }, {
        token,
        onTokenChange: setToken,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setMessage(data?.detail || data?.message || `Could not install ${provider}.`);
        setMessageTone("error");
        return;
      }
      if (data?.job_id) {
        startedJob = true;
        localStorage.setItem("armorer.activeJobId", data.job_id);
        setProviderAddonJob({ provider, jobId: data.job_id });
        setProviderAddonJobPayload({
          job_id: data.job_id,
          status: "running",
          phase: "provider-addon",
          message: data?.message || `${provider} install started.`,
        });
        setMessage(data?.message || `${provider} install started. You can stay here; refresh this setup page when the job completes.`);
        setMessageTone("good");
        return;
      }
      setMessage(data?.message || `${provider} install requested. Refresh this page when it completes.`);
      setMessageTone("good");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : `Could not install ${provider}.`);
      setMessageTone("error");
    } finally {
      if (!startedJob) setInstallingProvider("");
    }
  };

  return (
    <div className="space-y-6">
      <Link href={`/agents/installed/${encodeURIComponent(alias)}`} className="inline-flex items-center gap-2 text-sm text-zinc-400 hover:text-zinc-200">
        <ArrowLeft className="h-4 w-4" />
        Back to {alias}
      </Link>

      <section className={`${panelClass()} p-7`}>
        <div className="flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between">
          <div className="max-w-3xl">
            <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Dedicated setup</div>
            <h1 className="mt-2 text-[2rem] font-semibold tracking-tight text-zinc-50">Finish setting up {alias}</h1>
            <p className="mt-3 text-sm leading-7 text-zinc-400">
              NanoClaw runs as a host Node process and creates its own per-agent containers. Armorer configures the local process, checks Docker, wires model/channel settings, and observes child containers without claiming ownership of unrelated workloads.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {tonePill(payload.setup.requires_setup ? "Setup required" : "Configured", payload.setup.requires_setup ? "warn" : "good")}
            {tonePill(payload.runtime.state === "running" ? "Running" : "Stopped", payload.runtime.state === "running" ? "good" : "neutral")}
            {tonePill(`${payload.options.providers.length} providers`, "neutral")}
          </div>
        </div>

        <div className="mt-6">
          <div className="flex flex-wrap items-center gap-3">
            {wizardSteps.map((step, index) => {
              const active = currentStep === step.id;
              const complete = Boolean(stepCompletion[step.id]);
              return (
                <div key={step.id} className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => setCurrentStep(step.id)}
                    className={`rounded-full border px-4 py-2 text-sm ${
                      active
                        ? "border-emerald-500/30 bg-emerald-500/15 text-emerald-100"
                        : complete
                          ? "border-emerald-500/20 bg-emerald-500/8 text-emerald-200"
                          : "border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
                    }`}
                  >
                    {step.id}. {step.label}
                  </button>
                  {index < wizardSteps.length - 1 ? <ChevronRight className="h-4 w-4 text-zinc-700" /> : null}
                </div>
              );
            })}
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-3 text-sm text-zinc-400">
            <div>Step {currentStep} of {wizardSteps.length}</div>
            {tonePill(`${completedVisibleSteps}/${wizardSteps.length} complete`, "neutral")}
            {!stepCompletion[5] ? (
              <button type="button" onClick={() => setCurrentStep(firstIncompleteStep)} className="text-xs text-emerald-300 hover:text-emerald-200">
                Jump to next incomplete step
              </button>
            ) : null}
          </div>
        </div>
      </section>

      <div className={`grid gap-6 ${showContextAside ? "xl:grid-cols-[1.15fr_0.85fr]" : ""}`}>
        <section className="space-y-6">
          {currentStep === 1 ? (
            <div className={`${panelClass()} p-6`}>
              <div className="flex items-start gap-3">
                <Sparkles className="mt-0.5 h-5 w-5 text-emerald-300" />
                <div>
                  <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Step 1</div>
                  <h2 className="mt-1 text-[1.2rem] font-semibold tracking-tight text-zinc-50">Choose the model runtime</h2>
                  <p className="mt-2 text-sm leading-7 text-zinc-400">
                    These options are NanoClaw-specific. Armorer stores credentials in the managed NanoClaw environment instead of sending users into an opaque native setup shell.
                  </p>
                </div>
              </div>
              <div className="mt-5 grid gap-4 md:grid-cols-2">
                <div className="space-y-2">
                  <FieldLabel>Provider</FieldLabel>
                  <select
                    value={form.provider}
                    onChange={(event) => {
                      const provider = event.target.value;
                      setForm({
                        ...form,
                        provider,
                        model: payload.options.provider_default_models?.[provider] || payload.options.provider_models?.[provider]?.[0] || "",
                      });
                    }}
                    className="w-full rounded-2xl border border-zinc-800 bg-zinc-950 px-4 py-3 text-sm text-zinc-100 outline-none focus:border-emerald-500/50"
                  >
                    {payload.options.providers.map((provider) => (
                      <option key={provider} value={provider}>
                        {provider}{installedProviders.has(provider) ? "" : " (install first)"}
                      </option>
                    ))}
                  </select>
                  {!selectedProviderInstalled ? (
                    <div className="space-y-3 rounded-2xl border border-amber-500/20 bg-amber-500/10 px-4 py-3 text-sm leading-6 text-amber-100">
                      <div>
                        {selectedProviderDisplayName} is available, but this NanoClaw install does not have the provider add-on yet.
                        Install it before applying setup.
                      </div>
                      {selectedProviderAddon ? (
                        <button
                          type="button"
                          disabled={selectedProviderAddonInstalling || selectedProviderAddon.installed || !selectedProviderAddon.available}
                          onClick={() => void installProviderAddon(selectedProviderAddon.key)}
                          className="inline-flex items-center gap-2 rounded-2xl bg-amber-200 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-amber-100 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
                        >
                          {selectedProviderAddonInstalling ? <LoaderCircle className="h-4 w-4 animate-spin" /> : null}
                          {selectedProviderAddonInstalling
                            ? `Installing ${selectedProviderAddon.name}`
                            : selectedProviderAddon.key === "ollama"
                              ? "Check Ollama setup"
                              : `Install ${selectedProviderAddon.name}`}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                <div className="space-y-2">
                  <FieldLabel>Model ID</FieldLabel>
                  <select
                    value={form.model}
                    onChange={(event) => setForm({ ...form, model: event.target.value })}
                    className="w-full rounded-2xl border border-zinc-800 bg-zinc-950 px-4 py-3 text-sm text-zinc-100 outline-none focus:border-emerald-500/50"
                  >
                    {providerModels.map((model) => (
                      <option key={model} value={model}>{model}</option>
                    ))}
                  </select>
                </div>
                {form.provider === "claude" ? (
                  <>
                    <div className="space-y-2">
                      <FieldLabel>Anthropic API key</FieldLabel>
                      <input
                        type="password"
                        value={form.anthropicApiKey}
                        onChange={(event) => setForm({ ...form, anthropicApiKey: event.target.value })}
                        placeholder={payload.environment.anthropic_token_present ? "Already configured" : "sk-ant-..."}
                        className="w-full rounded-2xl border border-zinc-800 bg-zinc-950 px-4 py-3 text-sm text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-emerald-500/50"
                      />
                    </div>
                    <div className="space-y-2">
                      <FieldLabel>Anthropic base URL</FieldLabel>
                      <input
                        value={form.anthropicBaseUrl}
                        onChange={(event) => setForm({ ...form, anthropicBaseUrl: event.target.value })}
                        placeholder="Optional"
                        className="w-full rounded-2xl border border-zinc-800 bg-zinc-950 px-4 py-3 text-sm text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-emerald-500/50"
                      />
                    </div>
                  </>
                ) : null}
                <div className="space-y-2">
                  <FieldLabel>Credential gateway</FieldLabel>
                  <div className="grid gap-3">
                    {[
                      {
                        key: "local",
                        title: "Local credentials",
                        detail: "Works without OneCLI. Armorer saves explicit provider credentials locally and NanoClaw passes them to the agent container.",
                      },
                      {
                        key: "onecli",
                        title: "OneCLI gateway",
                        detail: "Recommended for managed credential injection and stronger gateway controls. Requires a valid OneCLI token.",
                      },
                    ].map((option) => {
                      const selected = form.credentialGateway === option.key;
                      return (
                        <button
                          key={option.key}
                          type="button"
                          onClick={() => setForm({ ...form, credentialGateway: option.key })}
                          className={`rounded-2xl border p-4 text-left ${
                            selected
                              ? "border-emerald-500/35 bg-emerald-500/10"
                              : "border-zinc-800 bg-zinc-950/60 hover:border-zinc-700"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-3">
                            <span className="text-sm font-medium text-zinc-100">{option.title}</span>
                            {option.key === "onecli" ? tonePill("Recommended", "good") : tonePill("Default", "neutral")}
                          </div>
                          <p className="mt-2 text-xs leading-5 text-zinc-400">{option.detail}</p>
                        </button>
                      );
                    })}
                  </div>
                </div>
                {oneCliSelected ? (
                  <>
                    <div className="space-y-2">
                      <FieldLabel>OneCLI API host</FieldLabel>
                      <input
                        value={form.onecliApiHost}
                        onChange={(event) => setForm({ ...form, onecliApiHost: event.target.value })}
                        className="w-full rounded-2xl border border-zinc-800 bg-zinc-950 px-4 py-3 text-sm text-zinc-100 outline-none focus:border-emerald-500/50"
                      />
                    </div>
                    <div className="space-y-2">
                      <FieldLabel>OneCLI token</FieldLabel>
                      <input
                        type="password"
                        value={form.onecliApiToken}
                        onChange={(event) => setForm({ ...form, onecliApiToken: event.target.value })}
                        placeholder={payload.environment.onecli_token_present ? "Already configured" : "Required for OneCLI gateway mode"}
                        className="w-full rounded-2xl border border-zinc-800 bg-zinc-950 px-4 py-3 text-sm text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-emerald-500/50"
                      />
                      <p className="text-xs leading-5 text-zinc-500">
                        OneCLI is recommended, but optional. If enabled, NanoClaw will refuse to launch containers until the gateway token is valid.
                      </p>
                      {!oneCliReady ? (
                        <div className="rounded-2xl border border-amber-500/20 bg-amber-500/10 px-4 py-3 text-sm text-amber-100">
                          Add a OneCLI token or switch back to local credentials.
                        </div>
                      ) : null}
                    </div>
                  </>
                ) : null}
              </div>
              {payload.options.provider_addons?.length ? (
                <div className="mt-6 rounded-[22px] border border-zinc-800/80 bg-zinc-950/55 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="text-sm font-medium text-zinc-100">Optional provider add-ons</div>
                      <p className="mt-1 text-sm leading-7 text-zinc-400">
                        Codex, OpenCode, and Ollama are visible in the model picker, but Armorer will not apply setup until the selected provider add-on is installed.
                      </p>
                    </div>
                    {tonePill("skills-backed", "neutral")}
                  </div>
                  <div className="mt-4 grid gap-3 md:grid-cols-3">
                    {payload.options.provider_addons.map((addon) => {
                      const addonInstalling = installingProvider === addon.key || (providerAddonRunning && providerAddonJob?.provider === addon.key);
                      return (
                        <div
                          key={addon.key}
                          className={`rounded-2xl border p-4 ${
                            addon.installed
                              ? "border-emerald-500/25 bg-emerald-500/10"
                              : addon.available
                                ? "border-amber-500/20 bg-amber-500/10"
                                : "border-zinc-800 bg-black/20"
                          }`}
                        >
                          <div className="flex items-start justify-between gap-3">
                            <div className="font-medium text-zinc-100">{addon.name}</div>
                            {tonePill(addon.installed ? "Installed" : addonInstalling ? "Installing" : addon.available ? "Available" : "Missing skill", addon.installed ? "good" : addonInstalling ? "warn" : addon.available ? "warn" : "neutral")}
                          </div>
                          <p className="mt-2 text-xs leading-5 text-zinc-400">{addon.summary}</p>
                          <p className="mt-3 text-xs leading-5 text-zinc-500">{addon.credential_hint}</p>
                          <div className="mt-3 rounded-xl border border-zinc-800 bg-black/25 px-3 py-2 font-mono text-xs text-zinc-300">
                            {addon.skill}
                          </div>
                          <button
                            type="button"
                            disabled={addonInstalling || addon.installed || !addon.available}
                            onClick={() => void installProviderAddon(addon.key)}
                            className="mt-3 inline-flex w-full items-center justify-center gap-2 rounded-2xl border border-emerald-500/25 bg-emerald-500/10 px-4 py-2.5 text-sm font-medium text-emerald-100 hover:bg-emerald-500/15 disabled:cursor-not-allowed disabled:border-zinc-800 disabled:bg-zinc-900/60 disabled:text-zinc-500"
                          >
                            {addonInstalling ? <LoaderCircle className="h-4 w-4 animate-spin" /> : null}
                            {addon.installed ? "Installed" : addonInstalling ? `Installing ${addon.name}` : addon.key === "ollama" ? "Check local setup" : `Install ${addon.name}`}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                  {providerAddonJob ? (
                    <div className="mt-4 rounded-[22px] border border-emerald-500/20 bg-emerald-500/[0.07] p-4">
                      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                        <div>
                          <div className="text-sm font-medium text-emerald-100">
                            Installing {providerAddonJob.provider} provider
                          </div>
                          <p className="mt-1 text-sm leading-6 text-emerald-100/75">
                            {providerAddonJobPayload?.message || "Armorer is running the NanoClaw provider add-on install in the background."}
                          </p>
                          <div className="mt-3 flex flex-wrap gap-2">
                            {tonePill(providerAddonJobPayload?.status || "running", providerAddonJobPayload?.status === "failed" ? "error" : providerAddonJobPayload?.status === "completed" ? "good" : "warn")}
                            {providerAddonJobPayload?.phase ? tonePill(providerAddonJobPayload.phase, "neutral") : null}
                          </div>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {providerAddonJobPayload?.status === "completed" ? (
                            <button
                              type="button"
                              onClick={() => window.location.reload()}
                              className="rounded-2xl bg-emerald-400 px-4 py-2 text-sm font-semibold text-zinc-950 hover:bg-emerald-300"
                            >
                              Refresh setup
                            </button>
                          ) : null}
                          <Link
                            href={`/jobs/${encodeURIComponent(providerAddonJob.jobId)}`}
                            className="rounded-2xl border border-emerald-500/25 px-4 py-2 text-sm font-medium text-emerald-100 hover:bg-emerald-500/10"
                          >
                            View job details
                          </Link>
                        </div>
                      </div>
                      {providerAddonJobPayload?.recent_output?.length ? (
                        <div className="mt-4 rounded-2xl border border-zinc-800 bg-black/30 p-3 font-mono text-[11px] leading-5 text-zinc-400">
                          {providerAddonJobPayload.recent_output.slice(-4).map((line, index) => (
                            <div key={`${line}-${index}`}>{line}</div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  {message ? (
                    <div className={`mt-4 rounded-2xl border px-4 py-3 text-sm ${feedbackBoxClass}`}>
                      {message}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          {currentStep === 2 ? (
            <div className={`${panelClass()} p-6`}>
              <div className="flex items-start gap-3">
                <MessageSquareShare className="mt-0.5 h-5 w-5 text-emerald-300" />
                <div>
                  <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Step 2</div>
                  <h2 className="mt-1 text-[1.2rem] font-semibold tracking-tight text-zinc-50">Choose messaging channels</h2>
                  <p className="mt-2 text-sm leading-7 text-zinc-400">
                    Armorer asks for only the credentials needed by the channels you enable. Channels with native pairing stay visible, but will not block setup if upstream pairing must finish later.
                  </p>
                </div>
              </div>
              <div className="mt-5 grid gap-3 md:grid-cols-2">
                {payload.channels.options.map((channel) => {
                  const selected = form.enabledChannels.includes(channel.key);
                  return (
                    <button
                      key={channel.key}
                      type="button"
                      onClick={() =>
                        setForm({
                          ...form,
                          enabledChannels: selected
                            ? form.enabledChannels.filter((item) => item !== channel.key)
                            : [...form.enabledChannels, channel.key],
                        })
                      }
                      className={`rounded-[22px] border p-4 text-left transition ${
                        selected
                          ? "border-emerald-500/35 bg-emerald-500/10"
                          : "border-zinc-800 bg-zinc-950/60 hover:border-zinc-700"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="font-medium text-zinc-100">{channel.name}</div>
                        {tonePill(channel.configured ? "Configured" : channel.setup_mode, channel.configured ? "good" : "neutral")}
                      </div>
                      <p className="mt-2 text-sm leading-6 text-zinc-400">{channel.description}</p>
                    </button>
                  );
                })}
              </div>
              <div className="mt-5 grid gap-4 md:grid-cols-2">
                {form.enabledChannels.includes("telegram") ? (
                  <div className="space-y-2">
                    <FieldLabel>Telegram bot token</FieldLabel>
                    <input
                      type="password"
                      value={form.telegramBotToken}
                      onChange={(event) => setForm({ ...form, telegramBotToken: event.target.value })}
                      placeholder={channelConfigured("telegram") ? "Already configured" : "123456:ABC..."}
                      className="w-full rounded-2xl border border-zinc-800 bg-zinc-950 px-4 py-3 text-sm text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-emerald-500/50"
                    />
                  </div>
                ) : null}
                {form.enabledChannels.includes("slack") ? (
                  <>
                    <div className="space-y-2">
                      <FieldLabel>Slack bot token</FieldLabel>
                      <input
                        type="password"
                        value={form.slackBotToken}
                        onChange={(event) => setForm({ ...form, slackBotToken: event.target.value })}
                        placeholder={channelConfigured("slack") ? "Already configured" : "xoxb-..."}
                        className="w-full rounded-2xl border border-zinc-800 bg-zinc-950 px-4 py-3 text-sm text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-emerald-500/50"
                      />
                    </div>
                    <div className="space-y-2">
                      <FieldLabel>Slack signing secret</FieldLabel>
                      <input
                        type="password"
                        value={form.slackSigningSecret}
                        onChange={(event) => setForm({ ...form, slackSigningSecret: event.target.value })}
                        placeholder="Optional"
                        className="w-full rounded-2xl border border-zinc-800 bg-zinc-950 px-4 py-3 text-sm text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-emerald-500/50"
                      />
                    </div>
                  </>
                ) : null}
                {form.enabledChannels.includes("discord") ? (
                  <>
                    <div className="space-y-2">
                      <FieldLabel>Discord bot token</FieldLabel>
                      <input
                        type="password"
                        value={form.discordBotToken}
                        onChange={(event) => setForm({ ...form, discordBotToken: event.target.value })}
                        placeholder={channelConfigured("discord") ? "Already configured" : "Token"}
                        className="w-full rounded-2xl border border-zinc-800 bg-zinc-950 px-4 py-3 text-sm text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-emerald-500/50"
                      />
                    </div>
                    <div className="space-y-2">
                      <FieldLabel>Discord application ID</FieldLabel>
                      <input
                        value={form.discordApplicationId}
                        onChange={(event) => setForm({ ...form, discordApplicationId: event.target.value })}
                        placeholder="Optional"
                        className="w-full rounded-2xl border border-zinc-800 bg-zinc-950 px-4 py-3 text-sm text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-emerald-500/50"
                      />
                    </div>
                    <div className="space-y-2 md:col-span-2">
                      <FieldLabel>Discord public key</FieldLabel>
                      <input
                        value={form.discordPublicKey}
                        onChange={(event) => setForm({ ...form, discordPublicKey: event.target.value })}
                        placeholder="Optional"
                        className="w-full rounded-2xl border border-zinc-800 bg-zinc-950 px-4 py-3 text-sm text-zinc-100 outline-none placeholder:text-zinc-600 focus:border-emerald-500/50"
                      />
                    </div>
                  </>
                ) : null}
              </div>
            </div>
          ) : null}

          {currentStep === 3 ? (
            <div className={`${panelClass()} p-6`}>
              <div className="flex items-start gap-3">
                <Bot className="mt-0.5 h-5 w-5 text-emerald-300" />
                <div>
                  <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Step 3</div>
                  <h2 className="mt-1 text-[1.2rem] font-semibold tracking-tight text-zinc-50">Name the operator and agent</h2>
                  <p className="mt-2 text-sm leading-7 text-zinc-400">
                    Use the name you want NanoClaw to recognize in chat, the label users will see for this agent, and the local timezone Armorer should write into NanoClaw config.
                  </p>
                </div>
              </div>
              <div className="mt-5 grid gap-4 md:grid-cols-3">
                <div className="space-y-2">
                  <FieldLabel>Display name</FieldLabel>
                  <input
                    value={form.displayName}
                    onChange={(event) => setForm({ ...form, displayName: event.target.value })}
                    className="w-full rounded-2xl border border-zinc-800 bg-zinc-950 px-4 py-3 text-sm text-zinc-100 outline-none focus:border-emerald-500/50"
                  />
                  <p className="text-xs leading-5 text-zinc-500">Your operator name. Use a real human name, for example “Cristian” or “Daniel”.</p>
                </div>
                <div className="space-y-2">
                  <FieldLabel>Agent name</FieldLabel>
                  <input
                    value={form.agentName}
                    onChange={(event) => setForm({ ...form, agentName: event.target.value })}
                    className="w-full rounded-2xl border border-zinc-800 bg-zinc-950 px-4 py-3 text-sm text-zinc-100 outline-none focus:border-emerald-500/50"
                  />
                  <p className="text-xs leading-5 text-zinc-500">The assistant label inside NanoClaw. Keep it short and recognizable.</p>
                </div>
                <div className="space-y-2">
                  <FieldLabel>Timezone</FieldLabel>
                  <input
                    value={form.timezone}
                    onChange={(event) => setForm({ ...form, timezone: event.target.value })}
                    className="w-full rounded-2xl border border-zinc-800 bg-zinc-950 px-4 py-3 text-sm text-zinc-100 outline-none focus:border-emerald-500/50"
                  />
                  <p className="text-xs leading-5 text-zinc-500">Use an IANA timezone when possible, for example “America/New_York”.</p>
                </div>
              </div>
            </div>
          ) : null}

          {currentStep === 4 ? (
            <div className={`${panelClass()} p-6`}>
              <div className="flex items-start gap-3">
                <Container className="mt-0.5 h-5 w-5 text-emerald-300" />
                <div>
                  <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Step 4</div>
                  <h2 className="mt-1 text-[1.2rem] font-semibold tracking-tight text-zinc-50">Prepare local runtime</h2>
                  <p className="mt-2 text-sm leading-7 text-zinc-400">
                    This step controls what Armorer should bootstrap after saving config. NanoClaw itself is a host Node process; it can also build a Docker image for the agents it launches.
                  </p>
                </div>
              </div>
              <div className="mt-5 grid gap-3 md:grid-cols-3">
                {[
                  ["buildContainer", "Build agent image", "Recommended. Builds the Docker image NanoClaw uses for child agent sessions."],
                  ["initCliAgent", "Create default agent", "Recommended. Creates the first local NanoClaw agent/group so chat has somewhere to route."],
                  ["setupService", "Install native service", "Advanced. Lets NanoClaw start outside Armorer; most users should leave this off."],
                ].map(([key, title, detail]) => {
                  const checked = Boolean(form[key as keyof NanoClawSetupForm]);
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setForm({ ...form, [key]: !checked })}
                      className={`rounded-[22px] border p-4 text-left transition ${
                        checked ? "border-emerald-500/35 bg-emerald-500/10" : "border-zinc-800 bg-zinc-950/60 hover:border-zinc-700"
                      }`}
                    >
                      <div className="font-medium text-zinc-100">{title}</div>
                      <p className="mt-2 text-sm leading-6 text-zinc-400">{detail}</p>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {currentStep === 5 ? (
            <div className={`${panelClass()} p-6`}>
              <div className="flex items-start gap-3">
                <ShieldCheck className="mt-0.5 h-5 w-5 text-emerald-300" />
                <div>
                  <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Step 5</div>
                  <h2 className="mt-1 text-[1.2rem] font-semibold tracking-tight text-zinc-50">Review and apply</h2>
                  <p className="mt-2 text-sm leading-7 text-zinc-400">
                    Applying setup writes NanoClaw config, persists supplied secrets, and starts a tracked job for any build/bootstrap steps.
                  </p>
                </div>
              </div>
              <div className="mt-5 grid gap-3 md:grid-cols-2">
                <div className="rounded-[22px] border border-zinc-800 bg-black/20 p-4">
                  <div className="text-[11px] uppercase tracking-[0.22em] text-zinc-500">Model</div>
                  <div className="mt-2 text-sm text-zinc-100">{form.provider} / {form.model || "not selected"}</div>
                </div>
                <div className="rounded-[22px] border border-zinc-800 bg-black/20 p-4">
                  <div className="text-[11px] uppercase tracking-[0.22em] text-zinc-500">Channels</div>
                  <div className="mt-2 text-sm text-zinc-100">{form.enabledChannels.length ? form.enabledChannels.join(", ") : "none"}</div>
                </div>
                <div className="rounded-[22px] border border-zinc-800 bg-black/20 p-4">
                  <div className="text-[11px] uppercase tracking-[0.22em] text-zinc-500">Identity</div>
                  <div className="mt-2 text-sm text-zinc-100">{form.displayName} / {form.agentName}</div>
                </div>
                <div className="rounded-[22px] border border-zinc-800 bg-black/20 p-4">
                  <div className="text-[11px] uppercase tracking-[0.22em] text-zinc-500">Runtime actions</div>
                  <div className="mt-2 text-sm text-zinc-100">
                    {[form.buildContainer ? "build image" : "", form.initCliAgent ? "init CLI agent" : "", form.setupService ? "setup service" : ""].filter(Boolean).join(", ") || "none"}
                  </div>
                </div>
              </div>
              {setupJob ? (
                <div className="mt-5 rounded-[22px] border border-emerald-500/20 bg-emerald-500/[0.07] p-4">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div>
                      <div className="text-sm font-medium text-emerald-100">Applying NanoClaw setup</div>
                      <p className="mt-1 text-sm leading-6 text-emerald-100/75">
                        {setupJobPayload?.message || "Armorer is applying model, channel, and runtime settings in the background."}
                      </p>
                      <div className="mt-3 flex flex-wrap gap-2">
                        {tonePill(setupJobPayload?.status || "running", setupJobPayload?.status === "failed" ? "error" : setupJobPayload?.status === "completed" ? "good" : "warn")}
                        {setupJobPayload?.phase ? tonePill(setupJobPayload.phase, "neutral") : null}
                      </div>
                    </div>
                    <Link
                      href={`/jobs/${encodeURIComponent(setupJob.jobId)}`}
                      className="rounded-2xl border border-emerald-500/25 px-4 py-2 text-sm font-medium text-emerald-100 hover:bg-emerald-500/10"
                    >
                      View job details
                    </Link>
                  </div>
                  {setupJobPayload?.recent_output?.length ? (
                    <div className="mt-4 rounded-2xl border border-zinc-800 bg-black/30 p-3 font-mono text-[11px] leading-5 text-zinc-400">
                      {setupJobPayload.recent_output.slice(-5).map((line, index) => (
                        <div key={`${line}-${index}`}>{line}</div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
              {message ? <div className={`mt-5 rounded-2xl border px-4 py-3 text-sm ${feedbackBoxClass}`}>{message}</div> : null}
            </div>
          ) : null}

          {currentStep === 6 ? (
            <div className={`${panelClass()} p-6`}>
              <div className="flex items-start gap-3">
                <RadioTower className="mt-0.5 h-5 w-5 text-emerald-300" />
                <div>
                  <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Step 6</div>
                  <h2 className="mt-1 text-[1.2rem] font-semibold tracking-tight text-zinc-50">Pair Telegram</h2>
                  <p className="mt-2 text-sm leading-7 text-zinc-400">
                    Pairing happens after setup. Armorer must first save the Telegram token and install the NanoClaw adapter; then NanoClaw can issue a one-time code and listen for your bot message.
                  </p>
                </div>
              </div>
              <div className="mt-5 rounded-[22px] border border-zinc-800 bg-black/20 p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="text-sm font-medium text-zinc-100">Telegram status</div>
                    <p className="mt-2 text-sm leading-6 text-zinc-400">
                      {telegramSelected
                        ? "Start pairing, send the displayed code to your Telegram bot, then keep this page open until NanoClaw confirms the chat."
                        : "Telegram is not selected for this setup. You can skip this step."}
                    </p>
                  </div>
                  {tonePill(
                    telegramPaired ? "Paired" : telegramConfigured ? "Ready to pair" : telegramTokenDrafted ? "Apply setup first" : "Not configured",
                    telegramPaired ? "good" : telegramConfigured ? "warn" : "neutral",
                  )}
                </div>
              </div>
              {pairingJob ? (
                <div className="mt-5 rounded-[22px] border border-emerald-500/20 bg-emerald-500/[0.07] p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="text-sm font-medium text-emerald-100">
                      {isTerminalJobStatus(pairingJobPayload?.status) ? "Pairing job finished" : "Pairing is waiting"}
                    </div>
                    <Link
                      href={`/jobs/${encodeURIComponent(pairingJob.jobId)}`}
                      className="text-xs font-medium text-emerald-200 hover:text-emerald-100"
                    >
                      View job details
                    </Link>
                  </div>
                  {extractTelegramPairingCode(pairingJobPayload) ? (
                    <div className="mt-4 rounded-2xl border border-emerald-400/25 bg-black/30 p-4">
                      <div className="text-xs uppercase tracking-[0.22em] text-emerald-200/70">Send this code to your bot</div>
                      <div className="mt-2 font-mono text-2xl font-semibold tracking-[0.18em] text-emerald-100">
                        {extractTelegramPairingCode(pairingJobPayload)}
                      </div>
                    </div>
                  ) : (
                    <p className="mt-3 text-sm leading-6 text-emerald-100/75">
                      {pairingJobPayload?.message || "Waiting for NanoClaw to emit a pairing code."}
                    </p>
                  )}
                </div>
              ) : null}
              <button
                type="button"
                disabled={busy || telegramPaired || setupJobRunning || pairingJobRunning || !telegramSelected}
                onClick={() => void startTelegramPairing()}
                className="mt-5 inline-flex w-full items-center justify-center gap-2 rounded-2xl border border-emerald-500/25 bg-emerald-500/10 px-4 py-3 text-sm font-semibold text-emerald-100 hover:bg-emerald-500/15 disabled:cursor-not-allowed disabled:border-zinc-800 disabled:bg-zinc-900/60 disabled:text-zinc-500"
              >
                {(busy && !pairingJob) || pairingJobRunning ? <LoaderCircle className="h-4 w-4 animate-spin" /> : null}
                {telegramPaired
                  ? "Telegram paired"
                  : pairingJobRunning
                    ? "Pairing in progress"
                    : telegramConfigured
                      ? "Start Telegram pairing"
                      : "Apply setup before pairing"}
              </button>
              {telegramPaired ? (
                <Link
                  href={`/agents/installed/${encodeURIComponent(alias)}`}
                  className="mt-3 inline-flex w-full items-center justify-center gap-2 rounded-2xl bg-emerald-500 px-4 py-3 text-sm font-semibold text-zinc-950 hover:bg-emerald-400"
                >
                  Done
                  <ChevronRight className="h-4 w-4" />
                </Link>
              ) : null}
              {pairingMessage ? (
                <div className={`mt-3 rounded-2xl border px-4 py-3 text-sm ${
                  pairingMessageTone === "error"
                    ? "border-rose-500/20 bg-rose-500/10 text-rose-200"
                    : pairingMessageTone === "good"
                      ? "border-emerald-500/20 bg-emerald-500/10 text-emerald-200"
                      : "border-amber-500/20 bg-amber-500/10 text-amber-200"
                }`}>
                  {pairingMessage}
                </div>
              ) : null}
            </div>
          ) : null}
        </section>

        {showContextAside ? <aside className="space-y-6">
          {currentStep === 4 ? <div className={`${panelClass()} p-6`}>
            <div className="flex items-center gap-3">
              <RadioTower className="h-5 w-5 text-emerald-300" />
              <div>
                <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Runtime read</div>
                <h2 className="mt-1 text-[1.1rem] font-semibold tracking-tight text-zinc-50">What Armorer sees</h2>
              </div>
            </div>
            <div className="mt-5 space-y-3 text-sm">
              <div className="flex items-center justify-between gap-3 rounded-2xl border border-zinc-800 bg-black/20 p-3">
                <span className="text-zinc-400">Docker</span>
                {tonePill(payload.docker.running ? "Running" : "Needs attention", payload.docker.running ? "good" : "warn")}
              </div>
              <div className="flex items-center justify-between gap-3 rounded-2xl border border-zinc-800 bg-black/20 p-3">
                <span className="text-zinc-400">Database</span>
                {tonePill(payload.database.present ? "Present" : "Missing", payload.database.present ? "good" : "warn")}
              </div>
              <div className="flex items-center justify-between gap-3 rounded-2xl border border-zinc-800 bg-black/20 p-3">
                <span className="text-zinc-400">CLI agent</span>
                {tonePill(payload.setup.cli_agent_ready ? "Ready" : "Needs setup", payload.setup.cli_agent_ready ? "good" : "warn")}
              </div>
              <div className="flex items-center justify-between gap-3 rounded-2xl border border-zinc-800 bg-black/20 p-3">
                <span className="text-zinc-400">Child containers</span>
                {tonePill(`${payload.setup.child_containers.length} observed`, payload.setup.child_containers.length ? "good" : "neutral")}
              </div>
            </div>
            <p className="mt-4 text-xs leading-6 text-zinc-500">{payload.docker.message}</p>
          </div> : null}

          {currentStep === 3 ? <div className={`${panelClass()} p-6`}>
            <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Recommended values</div>
            <div className="mt-4 space-y-3 text-sm leading-6 text-zinc-400">
              <p><span className="text-zinc-200">Display name:</span> the human operator NanoClaw should associate with local setup.</p>
              <p><span className="text-zinc-200">Agent name:</span> the assistant label users see in chat and local records.</p>
              <p><span className="text-zinc-200">Timezone:</span> use an IANA timezone such as America/New_York for reliable logs and schedules.</p>
            </div>
          </div> : null}

          {currentStep === 5 ? <div className={`${panelClass()} p-6`}>
            <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">What happens next</div>
            <ol className="mt-4 space-y-3 text-sm leading-6 text-zinc-400">
              <li>1. Armorer writes NanoClaw environment values and model config.</li>
              <li>2. Optional channel credentials are persisted only when provided.</li>
              <li>3. Docker and CLI bootstrap steps run as a tracked Armorer job.</li>
              <li>4. If Telegram is enabled, continue to Step 6 and pair the bot.</li>
              <li>5. Return to Your Agents to run or stop NanoClaw.</li>
            </ol>
          </div> : null}
        </aside> : null}
      </div>

      <div className="sticky bottom-4 z-10 mx-auto max-w-5xl rounded-[24px] border border-zinc-800/80 bg-zinc-950/90 p-3 shadow-[0_18px_60px_rgba(0,0,0,0.35)] backdrop-blur">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="text-[11px] uppercase tracking-[0.22em] text-zinc-500">Step {currentStep} of {wizardSteps.length}</div>
            <div className="mt-1 text-sm text-zinc-400">
              {currentStep === 6
                ? "Pair Telegram after setup has saved the token and installed the adapter."
                : stepCompletion[5]
                  ? "Ready to apply NanoClaw setup."
                  : "Finish the highlighted setup items before applying."}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={currentStep === 1}
              onClick={() => setCurrentStep(Math.max(1, currentStep - 1) as WizardStep)}
              className="rounded-2xl border border-zinc-700 px-5 py-3 text-sm text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Back
            </button>
            {currentStep < 5 ? (
              <button
                type="button"
                onClick={() => setCurrentStep(Math.min(6, currentStep + 1) as WizardStep)}
                className="inline-flex items-center gap-2 rounded-2xl bg-emerald-500 px-5 py-3 text-sm font-semibold text-zinc-950 hover:bg-emerald-400"
              >
                Continue
                <ChevronRight className="h-4 w-4" />
              </button>
            ) : currentStep === 5 ? (
              <button
                type="button"
                disabled={busy || setupJobRunning || !stepCompletion[5]}
                onClick={() => void applySetup()}
                className="inline-flex items-center gap-2 rounded-2xl bg-emerald-500 px-5 py-3 text-sm font-semibold text-zinc-950 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                Apply NanoClaw setup
              </button>
            ) : (
              telegramPaired ? (
                <Link
                  href={`/agents/installed/${encodeURIComponent(alias)}`}
                  className="inline-flex items-center gap-2 rounded-2xl bg-emerald-500 px-5 py-3 text-sm font-semibold text-zinc-950 hover:bg-emerald-400"
                >
                  Done
                  <ChevronRight className="h-4 w-4" />
                </Link>
              ) : (
                <button
                  type="button"
                  disabled={busy || setupJobRunning || !telegramSelected}
                  onClick={() => void startTelegramPairing()}
                  className="inline-flex items-center gap-2 rounded-2xl bg-emerald-500 px-5 py-3 text-sm font-semibold text-zinc-950 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <RadioTower className="h-4 w-4" />}
                  {telegramConfigured ? "Start pairing" : "Apply setup first"}
                </button>
              )
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
