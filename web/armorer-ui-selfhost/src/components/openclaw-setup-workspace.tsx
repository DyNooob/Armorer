"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Bot,
  CheckCircle2,
  ChevronRight,
  LoaderCircle,
  MessageSquareShare,
  RadioTower,
  ShieldCheck,
  Sparkles,
  Wand2,
} from "lucide-react";
import { authorizedFetch } from "@/lib/authed-fetch";
import { loadInitialUiToken } from "@/lib/ui-token";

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
  description: string;
  dashboard_url?: string;
  dashboard_ready?: boolean;
  access_mode?: "local" | "remote_tailscale";
  remote_host?: string;
  remote_magicdns_name?: string;
  tailscale?: TailscaleState | null;
  status?: {
    state?: string;
    summary?: string;
    health?: string;
    container_statuses?: string[];
  };
  setup?: {
    requires_setup: boolean;
    provider: string;
    model: string;
    provider_credential_present: boolean;
    enabled_channels: string[];
    enabled_skills: string[];
    telegram_ready: boolean;
  };
};

type InstalledAgentsPayload = {
  agents: InstalledAgent[];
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
    access_modes?: Array<"local" | "remote_tailscale">;
    web_search_providers?: string[];
    provider_credential_keys: Record<string, string>;
    provider_setup_hints?: Record<string, {
      title?: string;
      summary?: string;
      where?: string;
      input_required?: boolean;
      interactive_required?: boolean;
      setup_kind?: string;
      action_label?: string;
      login_command?: string;
      check_command?: string;
    }>;
    provider_auth_statuses?: Record<string, {
      provider: string;
      required: boolean;
      ready: boolean;
      status: string;
      message: string;
      detail?: string;
      interactive_required?: boolean;
      login_command?: string;
      check_command?: string;
      setup_kind?: string;
      action_label?: string;
      profiles?: string[];
      missing_in_use?: boolean;
      checked?: boolean;
    }>;
    provider_default_models: Record<string, string>;
    provider_models: Record<string, string[]>;
    provider_discovery_error?: string;
    skills: Array<{
      key: string;
      name: string;
      description: string;
      primary_env?: string | null;
      required_env: string[];
      present_env?: string[];
      ready: boolean;
      selectable?: boolean;
      status?: string;
      reason?: string;
      missing_env: string[];
      missing_bins: string[];
      install_help: string[];
      supported_installers?: string[];
      auto_install_supported?: boolean;
      runtime_support?: {
        supported_execution_modes?: string[];
        supported_os_families?: string[];
        supported_architectures?: string[];
        supported_package_managers?: string[];
        requires_host_integration?: boolean;
      };
      runtime?: {
        execution_mode?: string;
        os_family?: string;
        architecture?: string;
        package_managers?: string[];
        supports_host_integration?: boolean;
      };
    }>;
    skill_runtime?: {
      execution_mode?: string;
      os_family?: string;
      architecture?: string;
      package_managers?: string[];
      supports_host_integration?: boolean;
    };
  };
  credentials: Record<string, {
    kind: string;
    provider?: string;
    present?: boolean;
    help?: {
      title?: string;
      summary?: string;
      where?: string;
    };
  }>;
};

type OpenClawSetupPayload = {
  ok: boolean;
  setup: {
    requires_setup: boolean;
    provider: string;
    model: string;
    provider_credential_present: boolean;
    enabled_channels: string[];
    enabled_skills: string[];
    telegram_ready: boolean;
    telegram_configured?: boolean;
    telegram_verified?: boolean;
    telegram_linked?: boolean;
    telegram_detail?: string;
    access_mode?: "local" | "remote_tailscale";
    remote_host?: string;
    remote_magicdns_name?: string;
    dashboard_ready?: boolean;
    tailscale?: TailscaleState;
  };
  context: OpenClawSetupContext;
  armorer_telegram_identity: {
    available: boolean;
    alert_chat_id: string;
    admin_chat_ids: string[];
    admin_user_ids: string[];
  };
  pending_pairings: Array<{
    code?: string;
    username?: string;
    first_name?: string;
    account_id?: string;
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
  extraSecrets: Record<string, string>;
  pairingCode: string;
  accessMode: "local" | "remote_tailscale";
  remoteHost: string;
};

type ProviderAuthSession = {
  ok: boolean;
  agent: string;
  provider: string;
  supported: boolean;
  auth?: {
    ready?: boolean;
    status?: string;
    message?: string;
  };
  session?: {
    session_id: string;
    running: boolean;
    state: string;
    auth_url: string;
    redirect_uri?: string;
    redirect_host?: string;
    manual_callback_capture_required?: boolean;
    needs_input: boolean;
    prompt: string;
    message: string;
    auth_ready: boolean;
    recent_output: string[];
  } | null;
  message?: string;
};

type WizardStep = 1 | 2 | 3 | 4 | 5 | 6;
type ProviderAuthAction = "start" | "submit" | "cancel" | "refresh" | null;
type OpenClawSkill = OpenClawSetupContext["options"]["skills"][number];

type SetupFeedbackTone = "info" | "error";

function panelClass() {
  return "rounded-[28px] border border-zinc-800/70 bg-[linear-gradient(180deg,rgba(24,24,27,0.82),rgba(9,9,11,0.9))] shadow-[0_18px_50px_rgba(0,0,0,0.22)]";
}

function tonePill(label: string, tone: "good" | "warn" | "neutral" = "neutral") {
  let toneClass = "border-zinc-700 bg-zinc-900/80 text-zinc-300";
  if (tone === "good") {
    toneClass = "border-emerald-500/20 bg-emerald-500/10 text-emerald-200";
  } else if (tone === "warn") {
    toneClass = "border-amber-500/20 bg-amber-500/10 text-amber-200";
  }
  return <span className={`rounded-full border px-3 py-1 text-xs font-medium ${toneClass}`}>{label}</span>;
}

function skillStatusLabel(skill: OpenClawSkill): string {
  if (skill.ready) return "Ready";
  if (skill.status) return skill.status.replace(/_/g, " ");
  return "Needs setup";
}

function newSetupForm(payload: OpenClawSetupPayload): OpenClawSetupForm {
  const current = payload.context.current_config || {
    primary_provider: "openai",
    default_model: "",
    enabled_channels: [],
    enabled_skills: [],
    web_search_provider: "disabled",
  };
  const provider = current.primary_provider || payload.context.options.providers[0] || "openai";
  const defaultModel =
    current.default_model ||
    payload.context.options.provider_default_models?.[provider] ||
    (payload.context.options.provider_models?.[provider] || [])[0] ||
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
    extraSecrets: {},
    pairingCode: String(payload.pending_pairings?.[0]?.code || ""),
    accessMode: current.access_mode === "remote_tailscale" ? "remote_tailscale" : "local",
    remoteHost: String(current.remote_host || ""),
  };
}

function sameStringList(left: string[], right: string[]) {
  const a = [...left].map((item) => item.trim()).filter(Boolean).sort();
  const b = [...right].map((item) => item.trim()).filter(Boolean).sort();
  if (a.length !== b.length) return false;
  return a.every((item, index) => item === b[index]);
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

export function OpenClawSetupWorkspace({ alias }: { alias: string }) {
  const router = useRouter();
  const [token, setToken] = useState("");
  const [agent, setAgent] = useState<InstalledAgent | null>(null);
  const [payload, setPayload] = useState<OpenClawSetupPayload | null>(null);
  const [form, setForm] = useState<OpenClawSetupForm | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [messageTone, setMessageTone] = useState<SetupFeedbackTone>("info");
  const [currentStep, setCurrentStep] = useState<WizardStep>(1);
  const [applyStageIndex, setApplyStageIndex] = useState(0);
  const [refreshingRuntime, setRefreshingRuntime] = useState(false);
  const [refreshingTailscale, setRefreshingTailscale] = useState(false);
  const [providerAuthSession, setProviderAuthSession] = useState<ProviderAuthSession | null>(null);
  const [providerAuthInput, setProviderAuthInput] = useState("");
  const [providerAuthAction, setProviderAuthAction] = useState<ProviderAuthAction>(null);
  const [replaceProviderCredential, setReplaceProviderCredential] = useState(false);
  const [replaceTelegramBotToken, setReplaceTelegramBotToken] = useState(false);
  const [replaceWebSearchCredential, setReplaceWebSearchCredential] = useState(false);
  const [savingSecretKey, setSavingSecretKey] = useState("");

  const reloadSetup = async (activeToken: string) => {
    const [agentsRes, setupRes] = await Promise.all([
      fetch("/api/agents/installed", { cache: "no-store" }),
      authorizedFetch(`/api/openclaw/setup?agent=${encodeURIComponent(alias)}`, { method: "GET" }, {
        token: activeToken,
        onTokenChange: setToken,
      }),
    ]);
    const agentsData = (await agentsRes.json()) as InstalledAgentsPayload;
    const setupData = (await setupRes.json()) as OpenClawSetupPayload;
    setAgent((agentsData.agents || []).find((item) => item.alias === alias) || null);
    if (setupRes.ok) {
      setPayload(setupData);
      setForm((current) => current || newSetupForm(setupData));
    }
    return { agentsData, setupData, ok: setupRes.ok };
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
        const { setupData, ok } = await reloadSetup(token);
        if (cancelled) return;
        if (ok) {
          setPayload(setupData);
          setForm((current) => current || newSetupForm(setupData));
          setMessage("");
          setMessageTone("info");
        } else {
          setMessage(setupData?.ok === false ? "Armorer could not load OpenClaw setup." : "OpenClaw setup is unavailable.");
          setMessageTone("error");
        }
      } catch {
        if (!cancelled) {
          setMessage("Armorer could not load the OpenClaw setup page.");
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

  const selectedProviderModels = useMemo(() => {
    if (!payload || !form) return [];
    return [
      ...new Set(
        [
          ...(payload.context.options.provider_models?.[form.provider] || []),
          payload.context.options.provider_default_models?.[form.provider] || "",
          form.model,
        ].filter(Boolean),
      ),
    ];
  }, [payload, form]);

  const providerCredentialMeta = useMemo(() => {
    if (!payload || !form) return null;
    const providerKey = payload.context.options.provider_credential_keys?.[form.provider];
    if (!providerKey) return null;
    const value = payload.context.credentials?.[providerKey];
    if (!value) {
      return {
        key: providerKey,
        title: providerKey,
        summary: `Provide ${providerKey} for ${form.provider}.`,
        where: "",
        present: false,
      };
    }
    return {
      key: providerKey,
      title: value.help?.title || providerKey,
      summary: value.help?.summary || `Provide ${providerKey} for ${form.provider}.`,
      where: value.help?.where || "",
      present: Boolean(value.present),
    };
  }, [payload, form]);
  const providerSetupHint = useMemo(() => {
    if (!payload || !form) return null;
    return payload.context.options.provider_setup_hints?.[form.provider] || null;
  }, [payload, form]);
  const providerAuthMeta = useMemo(() => {
    if (!payload || !form) return null;
    return payload.context.options.provider_auth_statuses?.[form.provider] || null;
  }, [payload, form]);
  const providerAuthSessionForProvider = useMemo(() => {
    if (!providerAuthSession || !form) return null;
    if (providerAuthSession.provider !== form.provider) return null;
    return providerAuthSession;
  }, [providerAuthSession, form]);
  const providerAuthBusy = providerAuthAction !== null;
  const providerAuthProgressLines = useMemo(() => {
    const lines = providerAuthSessionForProvider?.session?.recent_output || [];
    return lines.filter((line) => !/^https?:\/\//i.test(line)).slice(-4);
  }, [providerAuthSessionForProvider]);
  const providerAuthState = providerAuthSessionForProvider?.session?.state || "";
  const providerAuthNeedsCallback = Boolean(
    providerAuthSessionForProvider?.session?.needs_input
    || providerAuthSessionForProvider?.session?.manual_callback_capture_required,
  );
  const providerAuthStatusLabel = useMemo(() => {
    if (!providerAuthMeta?.required) return "Provider-specific sign-in";
    if (providerAuthMeta.ready) return "Signed in";
    if (providerAuthAction === "refresh") return "Checking";
    if (providerAuthMeta.status === "runtime_timeout") return "Still starting";
    if (providerAuthMeta.status === "runtime_unreachable") return "Runtime unavailable";
    if (providerAuthMeta.checked === false) return "Not signed in";
    return "Not signed in";
  }, [providerAuthAction, providerAuthMeta]);
  const providerAuthCommand = providerAuthMeta?.login_command || providerSetupHint?.login_command || "";
  const webSearchMeta = useMemo(() => {
    if (!payload || !form || !form.webSearchProvider || form.webSearchProvider === "disabled") return null;
    const entry = Object.entries(payload.context.credentials || {}).find(
      ([, value]) => value.kind === "web" && value.provider === form.webSearchProvider,
    );
    if (!entry) return null;
    const [key, value] = entry;
    return {
      key,
      title: value.help?.title || key,
      summary: value.help?.summary || `Provide ${key} for ${form.webSearchProvider}.`,
      where: value.help?.where || "",
      present: Boolean(value.present),
    };
  }, [payload, form]);
  const telegramBotMeta = useMemo(() => {
    if (!payload) return null;
    const value = payload.context.credentials?.TELEGRAM_BOT_TOKEN;
    if (!value) {
      return {
        key: "TELEGRAM_BOT_TOKEN",
        title: "Telegram bot token",
        summary: "Add a dedicated Telegram bot token for this OpenClaw agent.",
        where: "",
        present: false,
      };
    }
    return {
      key: "TELEGRAM_BOT_TOKEN",
      title: value.help?.title || "Telegram bot token",
      summary: value.help?.summary || "Add a dedicated Telegram bot token for this OpenClaw agent.",
      where: value.help?.where || "",
      present: Boolean(value.present),
    };
  }, [payload]);

  const readySkillCount = useMemo(
    () => payload?.context.options.skills.filter((skill) => skill.ready).length || 0,
    [payload],
  );
  const autoInstallableSkillCount = useMemo(
    () => payload?.context.options.skills.filter((skill) => skill.status === "auto_installable").length || 0,
    [payload],
  );
  const unavailableSkillCount = useMemo(
    () => payload?.context.options.skills.filter((skill) => skill.selectable === false).length || 0,
    [payload],
  );
  const selectedSkillCredentialGroups = useMemo(() => {
    if (!payload || !form) return [];
    return payload.context.options.skills
      .filter((skill) => form.enabledSkills.includes(skill.key))
      .map((skill) => {
        const envKeys = [...new Set([...(skill.required_env || []), skill.primary_env || ""])]
          .map((value) => String(value || "").trim())
          .filter(Boolean);
        return {
          skill,
          envKeys: envKeys.map((envKey) => {
            const meta = payload.context.credentials?.[envKey];
            return {
              key: envKey,
              present: Boolean(meta?.present),
              title: meta?.help?.title || envKey,
              summary: meta?.help?.summary || `Optional: provide ${envKey} for ${skill.name || skill.key}.`,
              where: meta?.help?.where || "This secret is stored for this OpenClaw agent and applied to the runtime on save.",
            };
          }),
        };
      })
      .filter((group) => group.envKeys.length > 0);
  }, [form, payload]);
  const selectedSkillCredentialMap = useMemo(
    () => Object.fromEntries(selectedSkillCredentialGroups.map((group) => [group.skill.key, group])),
    [selectedSkillCredentialGroups],
  );
  const pairingPending = Boolean(payload?.pending_pairings?.length);
  const pairingReady = Boolean(form?.telegramEnabled && (telegramBotMeta?.present || form?.telegramBotToken.trim()));
  const runtimeReadyForPairing = useMemo(() => {
    const state = String(agent?.status?.state || "").toLowerCase();
    const health = String(agent?.status?.health || "").toLowerCase();
    const containerStatuses = (agent?.status?.container_statuses || []).map((item) => String(item || "").toLowerCase());
    const gatewayHealthy = containerStatuses.some((item) => item.includes("healthy"));
    const gatewayStillStarting = containerStatuses.some((item) => item.includes("starting"));
    if (gatewayHealthy) return true;
    if (gatewayStillStarting) return false;
    return state === "running" || health === "healthy" || health === "running";
  }, [agent]);
  const detectedPairingCode = String(payload?.pending_pairings?.[0]?.code || "").trim();
  const detectedPairingUsername = String(payload?.pending_pairings?.[0]?.username || payload?.pending_pairings?.[0]?.first_name || "").trim();
  const telegramPairingConnected = Boolean(payload?.setup.telegram_verified || payload?.setup.telegram_linked);
  const pairingActionReady = Boolean(runtimeReadyForPairing && (pairingPending || form?.pairingCode.trim()));
  const applyStages = [
    { title: "Writing configuration", detail: "Armorer is saving the provider, model, skills, and channel choices for this OpenClaw agent." },
    { title: "Persisting secrets", detail: "Matching provider and Telegram secrets are being stored so the agent can use them safely." },
    { title: "Starting OpenClaw", detail: "Armorer is bringing the OpenClaw runtime up with the new configuration." },
    { title: "Refreshing status", detail: "Armorer is checking the resulting setup state and loading the next step." },
  ];
  const hasPendingConfigChanges = useMemo(() => {
    if (!payload || !form) return false;
    const current = payload.context.current_config;
    const currentTelegramEnabled = (current.enabled_channels || []).includes("telegram");
    if ((current.access_mode || "local") !== (form.accessMode || "local")) return true;
    if (String(current.remote_host || "") !== String(form.remoteHost || "")) return true;
    if ((current.primary_provider || "") !== (form.provider || "")) return true;
    if ((current.default_model || "") !== (form.model || "")) return true;
    if ((current.web_search_provider || "disabled") !== (form.webSearchProvider || "disabled")) return true;
    if (currentTelegramEnabled !== Boolean(form.telegramEnabled)) return true;
    if (!sameStringList(current.enabled_skills || [], form.enabledSkills || [])) return true;
    if (form.providerApiKey.trim()) return true;
    if (form.telegramBotToken.trim()) return true;
    if (form.webSearchApiKey.trim()) return true;
    if (Object.values(form.extraSecrets || {}).some((value) => String(value || "").trim())) return true;
    return false;
  }, [form, payload]);
  const setupApplied = Boolean(payload && !payload.setup.requires_setup && !hasPendingConfigChanges);
  const tailscaleState = payload?.tailscale || payload?.setup?.tailscale || null;
  const remoteChecklist = tailscaleChecklist(tailscaleState);
  const remoteMode = form?.accessMode === "remote_tailscale";
  const showPairStep = Boolean(form?.telegramEnabled);
  const modelStepComplete = Boolean(
    form?.provider
    && form?.model
    && (!providerCredentialMeta || providerCredentialMeta.present || form.providerApiKey.trim())
    && (!providerAuthMeta?.required || providerAuthMeta.ready),
  );
  const skillsStepComplete = true;
  const webSearchStepComplete = Boolean(
    form && (form.webSearchProvider === "disabled" || webSearchMeta?.present || form.webSearchApiKey.trim()),
  );
  const telegramStepComplete = Boolean(
    form && (!form.telegramEnabled || telegramBotMeta?.present || form.telegramBotToken.trim()),
  );
  const pairStepComplete = Boolean(!showPairStep || payload?.setup.telegram_ready);
  const wizardSteps = [
    { id: 1 as WizardStep, label: "Model" },
    { id: 2 as WizardStep, label: "Skills" },
    { id: 3 as WizardStep, label: "Web Search" },
    { id: 4 as WizardStep, label: "Telegram" },
    { id: 5 as WizardStep, label: "Apply" },
    ...(showPairStep ? [{ id: 6 as WizardStep, label: "Pair" }] : []),
  ];
  const finalStep = showPairStep ? 6 : 5;
  const stepCompletion: Record<number, boolean> = {
    1: modelStepComplete,
    2: skillsStepComplete,
    3: webSearchStepComplete,
    4: telegramStepComplete,
    5: setupApplied,
    6: pairStepComplete,
  };
  const firstIncompleteStep = wizardSteps.find((step) => !stepCompletion[step.id])?.id || finalStep;
  const completedVisibleSteps = wizardSteps.filter((step) => stepCompletion[step.id]).length;

  const canContinueFromStep = useMemo(() => {
    if (!form) return false;
    if (currentStep === 1) {
      if (!form.provider || !form.model) return false;
      if (providerAuthMeta?.required && !providerAuthMeta.ready) return false;
      if (form.accessMode === "remote_tailscale") return remoteChecklist.length === 0;
      return true;
    }
    if (currentStep === 2) return true;
    if (currentStep === 3) {
      if (form.webSearchProvider === "disabled") return true;
      return Boolean(webSearchMeta?.present || form.webSearchApiKey.trim());
    }
    if (currentStep === 4) return !form.telegramEnabled || Boolean(telegramBotMeta?.present || form.telegramBotToken.trim());
    if (currentStep === 5) return setupApplied || !showPairStep;
    return true;
  }, [currentStep, form, providerAuthMeta, remoteChecklist.length, setupApplied, showPairStep, telegramBotMeta, webSearchMeta]);

  const goNext = () => {
    if (!canContinueFromStep) return;
    setCurrentStep((step) => (step < finalStep ? ((step + 1) as WizardStep) : step));
  };

  const goBack = () => {
    setCurrentStep((step) => (step > 1 ? ((step - 1) as WizardStep) : step));
  };

  useEffect(() => {
    if (!(busy && currentStep === 5)) {
      setApplyStageIndex(0);
      return;
    }
    const interval = window.setInterval(() => {
      setApplyStageIndex((value) => Math.min(value + 1, applyStages.length - 1));
    }, 1400);
    return () => window.clearInterval(interval);
  }, [busy, currentStep]);

  useEffect(() => {
    setReplaceProviderCredential(false);
    setReplaceTelegramBotToken(false);
    setReplaceWebSearchCredential(false);
  }, [alias, payload]);

  useEffect(() => {
    setProviderAuthInput("");
    setProviderAuthSession(null);
  }, [alias, form?.provider]);

  useEffect(() => {
    if (!token || !form || !providerAuthMeta?.required) return;
    let cancelled = false;
    let timer: number | null = null;

    const loadStatus = async () => {
      try {
        const res = await authorizedFetch(
          `/api/openclaw/provider-auth?agent=${encodeURIComponent(alias)}&provider=${encodeURIComponent(form.provider)}`,
          { method: "GET" },
          { token, onTokenChange: setToken },
        );
        const data = await res.json();
        if (cancelled) return;
        setProviderAuthSession(data);
        if (data?.auth?.ready) {
          const { setupData, ok } = await reloadSetup(token);
          if (!cancelled && ok) {
            setPayload(setupData);
            setForm((current) => current || newSetupForm(setupData));
          }
        }
        if (data?.session?.running || data?.session?.needs_input || data?.session?.manual_callback_capture_required) {
          timer = window.setTimeout(loadStatus, 2000);
        }
      } catch {
        if (!cancelled) {
          timer = window.setTimeout(loadStatus, 4000);
        }
      }
    };

    void loadStatus();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [
    alias,
    form?.provider,
    providerAuthMeta?.required,
    token,
    providerAuthSessionForProvider?.session?.session_id,
    providerAuthSessionForProvider?.session?.running,
    providerAuthSessionForProvider?.session?.needs_input,
    providerAuthSessionForProvider?.session?.manual_callback_capture_required,
  ]);

  useEffect(() => {
    if (currentStep === 5 && setupApplied && showPairStep) {
      setCurrentStep(6);
    }
    if (currentStep === 6 && !showPairStep) {
      setCurrentStep(5);
    }
    if (currentStep === 6 && hasPendingConfigChanges) {
      setCurrentStep(5);
    }
  }, [currentStep, hasPendingConfigChanges, setupApplied, showPairStep]);

  const applySetup = async () => {
    if (!form) return;
    setBusy(true);
    setMessage("");
    setMessageTone("info");
    try {
      const appliedProvider = form.provider;
      const extraSecrets = Object.fromEntries(
        Object.entries(form.extraSecrets || {}).filter(([, value]) => String(value || "").trim()),
      );
      const applyBody = {
        ...form,
        extraSecrets,
        pairingCode: "",
        accessMode: form.accessMode,
        remoteHost: form.remoteHost,
      };
      const res = await authorizedFetch(`/api/openclaw/setup?agent=${encodeURIComponent(alias)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(applyBody),
      }, {
        token,
        onTokenChange: setToken,
      });
      const data = await res.json();
      if (!res.ok) {
        setMessage(data?.detail || data?.message || "OpenClaw setup failed.");
        setMessageTone("error");
        return;
      }
      const { setupData, ok } = await reloadSetup(token);
      if (ok) {
        setPayload(setupData);
        setForm(newSetupForm(setupData));
        const refreshedProviderAuth = setupData?.context?.options?.provider_auth_statuses?.[appliedProvider];
        if (refreshedProviderAuth?.required && !refreshedProviderAuth.ready) {
          setCurrentStep(1);
          setMessage(
            `OpenClaw setup was saved. ${
              refreshedProviderAuth.message
              || "Finish Codex login, then verify it before continuing."
            }`,
          );
          setMessageTone("info");
          return;
        }
        if (showPairStep) {
          setCurrentStep(6);
        }
      }
      setMessage(data?.message || "OpenClaw setup applied.");
      setMessageTone("info");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "OpenClaw setup failed.");
      setMessageTone("error");
    } finally {
      setBusy(false);
    }
  };

  const approvePairing = async () => {
    if (!form) return;
    setBusy(true);
    setMessage("");
    setMessageTone("info");
    try {
      const res = await authorizedFetch(`/api/openclaw/setup?agent=${encodeURIComponent(alias)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      }, {
        token,
        onTokenChange: setToken,
      });
      const data = await res.json();
      if (!res.ok) {
        setMessage(data?.detail || data?.message || "Telegram pairing failed.");
        setMessageTone("error");
        return;
      }
      const { setupData, ok } = await reloadSetup(token);
      if (ok) {
        setPayload(setupData);
        setForm(newSetupForm(setupData));
      }
      setMessage(data?.message || "Telegram pairing processed.");
      setMessageTone("info");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Telegram pairing failed.");
      setMessageTone("error");
    } finally {
      setBusy(false);
    }
  };

  const refreshRuntimeStatus = async () => {
    setRefreshingRuntime(true);
    try {
      const { agentsData, ok } = await reloadSetup(token);
      if (!ok) {
        setMessage("Armorer could not refresh the OpenClaw runtime state.");
        setMessageTone("error");
        return;
      }
      const refreshedAgent = (agentsData.agents || []).find((item) => item.alias === alias) || null;
      const state = String(refreshedAgent?.status?.state || "").toLowerCase();
      const health = String(refreshedAgent?.status?.health || "").toLowerCase();
      const ready = state === "running" || health === "healthy" || health === "running";
      setMessage(
        ready
          ? "OpenClaw is running now. You can continue with Telegram pairing."
          : "OpenClaw is still starting. Give it a few seconds, then refresh again.",
      );
      setMessageTone(ready ? "info" : "error");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Armorer could not refresh the runtime state.");
      setMessageTone("error");
    } finally {
      setRefreshingRuntime(false);
    }
  };

  const refreshTailscaleStatus = async () => {
    if (!token) return;
    setRefreshingTailscale(true);
    setMessage("");
    setMessageTone("info");
    try {
      const { setupData, ok } = await reloadSetup(token);
      if (!ok) {
        setMessage("Armorer could not refresh Tailscale status.");
        setMessageTone("error");
        return;
      }
      const refreshedState = setupData?.tailscale || setupData?.setup?.tailscale || null;
      if (refreshedState?.serve_enabled) {
        setMessage("Tailscale Serve is enabled now. You can continue with remote access.");
        setMessageTone("info");
      } else {
        setMessage(refreshedState?.last_check_error || "Tailscale Serve is still not enabled yet.");
        setMessageTone("error");
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Armorer could not refresh Tailscale status.");
      setMessageTone("error");
    } finally {
      setRefreshingTailscale(false);
    }
  };

  const saveSkillSecret = async (envKey: string) => {
    if (!form) return;
    const value = String(form.extraSecrets?.[envKey] || "").trim();
    if (!value) return;
    setSavingSecretKey(envKey);
    setMessage("");
    setMessageTone("info");
    try {
      const res = await authorizedFetch(`/api/openclaw/secret?agent=${encodeURIComponent(alias)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: envKey, value }),
      }, {
        token,
        onTokenChange: setToken,
      });
      const data = await res.json();
      if (!res.ok) {
        setMessage(data?.detail || data?.message || `Could not save ${envKey}.`);
        setMessageTone("error");
        return;
      }
      const { setupData, ok } = await reloadSetup(token);
      if (ok) {
        setPayload(setupData);
      }
      setForm((current) =>
        current
          ? {
              ...current,
              extraSecrets: {
                ...(current.extraSecrets || {}),
                [envKey]: "",
              },
            }
          : current,
      );
      setMessage(data?.message || `Saved ${envKey}.`);
      setMessageTone("info");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : `Could not save ${envKey}.`);
      setMessageTone("error");
    } finally {
      setSavingSecretKey("");
    }
  };

  const startProviderAuth = async () => {
    if (!token || !form) return;
    setProviderAuthAction("start");
    setMessage("");
    setMessageTone("info");
    try {
      const res = await authorizedFetch(
        `/api/openclaw/provider-auth/start?agent=${encodeURIComponent(alias)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider: form.provider }),
        },
        { token, onTokenChange: setToken },
      );
      const data = await res.json();
      if (!res.ok) {
        setMessage(data?.detail || data?.message || "Armorer could not start provider authentication.");
        setMessageTone("error");
        return;
      }
      setProviderAuthSession(data);
      setMessage(data?.message || "OpenClaw provider authentication started. Armorer will keep checking for the sign-in link and callback prompt.");
      setMessageTone("info");
      window.setTimeout(() => {
        void reloadSetup(token);
      }, 1200);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Armorer could not start provider authentication.");
      setMessageTone("error");
    } finally {
      setProviderAuthAction(null);
    }
  };

  const submitProviderAuth = async () => {
    if (!token || !form || !providerAuthInput.trim() || !providerAuthSessionForProvider?.session?.session_id) return;
    setProviderAuthAction("submit");
    setMessage("");
    setMessageTone("info");
    try {
      const res = await authorizedFetch(
        `/api/openclaw/provider-auth/submit?agent=${encodeURIComponent(alias)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            provider: form.provider,
            sessionId: providerAuthSessionForProvider.session.session_id,
            input: providerAuthInput.trim(),
          }),
        },
        { token, onTokenChange: setToken },
      );
      const data = await res.json();
      if (!res.ok) {
        setMessage(data?.detail || data?.message || "Armorer could not continue provider authentication.");
        setMessageTone("error");
        return;
      }
      setProviderAuthSession(data);
      setProviderAuthInput("");
      setMessage(data?.message || "Armorer sent the callback to OpenClaw. It will keep checking until authentication finishes.");
      setMessageTone("info");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Armorer could not continue provider authentication.");
      setMessageTone("error");
    } finally {
      setProviderAuthAction(null);
    }
  };

  const cancelProviderAuth = async () => {
    if (!token || !form || !providerAuthSessionForProvider?.session?.session_id) return;
    setProviderAuthAction("cancel");
    setMessage("");
    setMessageTone("info");
    try {
      const res = await authorizedFetch(
        `/api/openclaw/provider-auth/cancel?agent=${encodeURIComponent(alias)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            provider: form.provider,
            sessionId: providerAuthSessionForProvider.session.session_id,
          }),
        },
        { token, onTokenChange: setToken },
      );
      const data = await res.json();
      if (!res.ok) {
        setMessage(data?.detail || data?.message || "Armorer could not cancel provider authentication.");
        setMessageTone("error");
        return;
      }
      setProviderAuthSession(data);
      setProviderAuthInput("");
      setMessage(data?.message || "Provider authentication cancelled.");
      setMessageTone("info");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Armorer could not cancel provider authentication.");
      setMessageTone("error");
    } finally {
      setProviderAuthAction(null);
    }
  };

  const refreshProviderAuthStatus = async () => {
    if (!token || !form) return;
    setProviderAuthAction("refresh");
    setMessage("");
    setMessageTone("info");
    try {
      const res = await authorizedFetch(
        `/api/openclaw/provider-auth?agent=${encodeURIComponent(alias)}&provider=${encodeURIComponent(form.provider)}`,
        { method: "GET" },
        { token, onTokenChange: setToken },
      );
      const data = await res.json();
      if (!res.ok) {
        setMessage(data?.detail || data?.message || "Armorer could not check provider authentication.");
        setMessageTone("error");
        return;
      }
      setProviderAuthSession(data);
      const { setupData, ok } = await reloadSetup(token);
      if (!ok) {
        setMessage(data?.message || "Armorer checked the provider auth state, but could not refresh setup.");
        setMessageTone("error");
        return;
      }
      setPayload(setupData);
      setForm((current) => current || newSetupForm(setupData));
      const refreshedStatus = setupData?.context?.options?.provider_auth_statuses?.[form.provider];
      if (refreshedStatus?.ready) {
        setMessage("Authentication is ready now. You can continue to the next step.");
        setMessageTone("info");
      } else {
        setMessage(
          refreshedStatus?.message
            || data?.auth?.message
            || "Authentication is still missing. Finish the login command on the OpenClaw machine, then check again.",
        );
        setMessageTone("error");
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Armorer could not check provider authentication.");
      setMessageTone("error");
    } finally {
      setProviderAuthAction(null);
    }
  };

  if (loading) {
    return (
      <div className={`${panelClass()} p-8`}>
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">OpenClaw setup</div>
            <h1 className="mt-2 text-[1.7rem] font-semibold tracking-tight text-zinc-50">Loading {alias}</h1>
            <p className="mt-2 text-sm leading-7 text-zinc-400">
              Armorer is loading the installed agent, OpenClaw provider catalog, model list, and current setup state.
            </p>
          </div>
          <LoaderCircle className="h-6 w-6 animate-spin text-emerald-300" />
        </div>
      </div>
    );
  }

  if (!agent || String(agent.agent_id || "").toLowerCase() !== "openclaw" || !payload || !form) {
    return (
      <div className="space-y-6">
        <Link href="/agents/installed" className="inline-flex items-center gap-2 text-sm text-zinc-400 hover:text-zinc-200">
          <ArrowLeft className="h-4 w-4" />
          Back to Your Agents
        </Link>
        <section className={`${panelClass()} p-8`}>
          <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">OpenClaw setup</div>
          <h1 className="mt-2 text-[1.7rem] font-semibold tracking-tight text-zinc-50">Setup unavailable</h1>
          <p className="mt-2 text-sm leading-7 text-zinc-400">
            Armorer could not find an installed OpenClaw agent named <span className="text-zinc-200">{alias}</span>.
          </p>
          {message ? <p className="mt-4 text-sm text-amber-200">{message}</p> : null}
        </section>
      </div>
    );
  }

  const showProviderCredentialInput = !providerCredentialMeta?.present || replaceProviderCredential || Boolean(form.providerApiKey.trim());
  const showWebSearchCredentialInput =
    form.webSearchProvider !== "disabled" && (!webSearchMeta?.present || replaceWebSearchCredential || Boolean(form.webSearchApiKey.trim()));
  const showTelegramBotTokenInput = !telegramBotMeta?.present || replaceTelegramBotToken || Boolean(form.telegramBotToken.trim());
  const serveBlocked = Boolean(remoteMode && !tailscaleState?.serve_enabled);
  const showServeEnableAction = Boolean(serveBlocked && tailscaleState?.serve_enable_url);
  const feedbackBoxClass =
    messageTone === "error"
      ? "border-amber-500/20 bg-amber-500/10 text-amber-200"
      : "border-emerald-500/20 bg-emerald-500/10 text-emerald-200";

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
              This page mirrors OpenClaw’s provider and model catalog, but keeps setup inside Armorer. Your Telegram identity can be reused for allowlists, while this agent still gets its own bot token.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {tonePill(payload.setup.requires_setup ? "Setup required" : "Configured", payload.setup.requires_setup ? "warn" : "good")}
            {tonePill(agent.status?.summary || "Runtime status pending", agent.status?.health === "healthy" ? "good" : "neutral")}
            {tonePill(`${payload.context.options.providers.length} providers`, "neutral")}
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
            {firstIncompleteStep !== finalStep || !stepCompletion[finalStep] ? (
              <button
                type="button"
                onClick={() => setCurrentStep(firstIncompleteStep)}
                className="text-xs text-emerald-300 hover:text-emerald-200"
              >
                Jump to next incomplete step
              </button>
            ) : null}
          </div>
        </div>
      </section>

      <div className="grid gap-6 xl:grid-cols-[1.15fr_0.85fr]">
        <section className="space-y-6">
          {currentStep === 1 ? (
          <div className={`${panelClass()} p-6`}>
            <div className="flex items-start gap-3">
              <Sparkles className="mt-0.5 h-5 w-5 text-emerald-300" />
              <div>
                <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Step 1</div>
                <h2 className="mt-1 text-[1.2rem] font-semibold tracking-tight text-zinc-50">Choose the brain for this agent</h2>
                <p className="mt-2 text-sm leading-7 text-zinc-400">
                  Start by choosing the provider and exact model ID. These options come from the installed OpenClaw runtime, so the list matches what OpenClaw itself currently advertises for this agent.
                </p>
              </div>
            </div>

            <div className="mt-5 grid gap-4 lg:grid-cols-2">
              <div className="lg:col-span-2 rounded-[22px] border border-zinc-800/80 bg-zinc-950/55 p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="text-sm font-medium text-zinc-100">Access mode</div>
                    <p className="mt-1 text-sm leading-7 text-zinc-400">
                      Local is the default. Choose Remote via Tailscale only when this OpenClaw dashboard should stay on another machine and remain reachable from your tailnet devices.
                    </p>
                  </div>
                  {tonePill(remoteMode ? "Remote via Tailscale" : "Local", remoteMode ? "warn" : "good")}
                </div>
                <div className="mt-4 grid gap-3 md:grid-cols-2">
                  <button
                    type="button"
                    onClick={() => setForm((current) => current ? { ...current, accessMode: "local", remoteHost: "" } : current)}
                    className={`rounded-2xl border px-4 py-3 text-left text-sm transition ${
                      !remoteMode
                        ? "border-emerald-500/30 bg-emerald-500/12 text-emerald-100"
                        : "border-zinc-800 bg-zinc-950/70 text-zinc-300 hover:border-zinc-700"
                    }`}
                  >
                    <div className="font-medium">Local</div>
                    <div className="mt-1 text-xs leading-6 text-zinc-400">Use Armorer’s local dashboard flow on this machine.</div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setForm((current) => current ? { ...current, accessMode: "remote_tailscale", remoteHost: current.remoteHost || String(tailscaleState?.remote_magicdns_name || "") } : current)}
                    className={`rounded-2xl border px-4 py-3 text-left text-sm transition ${
                      remoteMode
                        ? "border-amber-500/30 bg-amber-500/10 text-amber-100"
                        : "border-zinc-800 bg-zinc-950/70 text-zinc-300 hover:border-zinc-700"
                    }`}
                  >
                    <div className="font-medium">Remote via Tailscale</div>
                    <div className="mt-1 text-xs leading-6 text-zinc-400">Accessible from any of your tailnet devices. Private access, not public internet exposure.</div>
                  </button>
                </div>
                {remoteMode ? (
                  <div className="mt-4 rounded-2xl border border-amber-500/20 bg-amber-500/10 p-4">
                    <div className="text-sm font-medium text-amber-100">
                      This makes the OpenClaw dashboard reachable from other devices on your tailnet.
                    </div>
                    <div className="mt-1 text-sm leading-7 text-amber-100/80">
                      Only use this if you trust your tailnet membership.
                    </div>
                    {tailscaleState?.remote_magicdns_name ? (
                      <div className="mt-3 text-xs text-amber-100/80">
                        Detected MagicDNS name: {tailscaleState.remote_magicdns_name}
                      </div>
                    ) : null}
                    {remoteChecklist.length ? (
                      <div className="mt-3 space-y-1 text-xs text-amber-100/80">
                        {remoteChecklist.map((line) => (
                          <div key={line}>{line}</div>
                        ))}
                      </div>
                    ) : (
                      <div className="mt-3 text-xs text-emerald-200">
                        Tailscale is ready on this machine. Armorer will use the detected tailnet address for the remote dashboard.
                      </div>
                    )}
                    {!tailscaleState?.serve_enabled && tailscaleState?.serve_enable_url ? (
                      <div className="mt-4 flex flex-wrap items-center gap-3">
                        <a
                          href={tailscaleState.serve_enable_url}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center rounded-full border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-50 hover:bg-amber-500/15"
                        >
                          Enable Tailscale Serve
                        </a>
                        <button
                          type="button"
                          onClick={() => void refreshTailscaleStatus()}
                          disabled={refreshingTailscale}
                          className="inline-flex items-center gap-2 rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          {refreshingTailscale ? (
                            <>
                              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                              Checking
                            </>
                          ) : (
                            "Check again"
                          )}
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
              <div>
                <label className="text-sm font-medium text-zinc-100">Provider</label>
                <select
                  value={form.provider}
                  onChange={(event) =>
                    setForm((current) =>
                      current
                        ? {
                            ...current,
                            provider: event.target.value,
                            model:
                              payload.context.options.provider_default_models?.[event.target.value] ||
                              (payload.context.options.provider_models?.[event.target.value] || [])[0] ||
                              current.model,
                            providerApiKey: "",
                          }
                        : current,
                    )
                  }
                  className="mt-2 w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100"
                >
                  {payload.context.options.providers.map((provider) => (
                    <option key={provider} value={provider}>
                      {provider}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="text-sm font-medium text-zinc-100">Model ID</label>
                <select
                  value={form.model}
                  onChange={(event) => setForm((current) => current ? { ...current, model: event.target.value } : current)}
                  className="mt-2 w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100"
                >
                  {selectedProviderModels.map((model) => (
                    <option key={model} value={model}>
                      {model}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {providerCredentialMeta ? (
              <div className="mt-4 rounded-[22px] border border-zinc-800/80 bg-zinc-950/55 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="text-sm font-medium text-zinc-100">{providerCredentialMeta.title}</div>
                    {tonePill(providerCredentialMeta.present ? "Already configured" : "Needed for this provider", providerCredentialMeta.present ? "good" : "warn")}
                  </div>
                  {providerCredentialMeta.present && !showProviderCredentialInput ? (
                    <button
                      type="button"
                      onClick={() => setReplaceProviderCredential(true)}
                      className="rounded-full border border-zinc-700 px-3 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                    >
                      Replace
                    </button>
                  ) : null}
                </div>
                <p className="mt-2 text-sm leading-7 text-zinc-400">{providerCredentialMeta.summary}</p>
                {providerCredentialMeta.present && !showProviderCredentialInput ? (
                  <div className="mt-4 rounded-2xl border border-emerald-500/20 bg-emerald-500/10 px-4 py-3">
                    <div className="text-xs uppercase tracking-[0.2em] text-emerald-200/80">Configured now</div>
                    <div className="mt-2 text-sm font-medium text-emerald-50">••••••••••••••••</div>
                    <div className="mt-1 text-xs leading-6 text-emerald-100/70">
                      Armorer will keep the current {providerCredentialMeta.key} unless you choose to replace it.
                    </div>
                  </div>
                ) : (
                  <>
                    <input
                      type="password"
                      value={form.providerApiKey}
                      onChange={(event) => setForm((current) => current ? { ...current, providerApiKey: event.target.value } : current)}
                      className="mt-4 w-full rounded-2xl border border-zinc-800 bg-zinc-900/80 px-4 py-3 text-sm text-zinc-100"
                      placeholder={providerCredentialMeta.present ? `Paste a new ${providerCredentialMeta.key}` : `Paste ${providerCredentialMeta.key}`}
                    />
                    {providerCredentialMeta.present ? (
                      <p className="mt-2 text-xs leading-6 text-zinc-500">Leave this empty if you decide not to replace the saved key.</p>
                    ) : null}
                  </>
                )}
                {providerCredentialMeta.where ? <p className="mt-2 text-xs leading-6 text-zinc-500">{providerCredentialMeta.where}</p> : null}
              </div>
            ) : providerSetupHint ? (
              <div className="mt-4 rounded-[22px] border border-sky-500/20 bg-sky-500/10 p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="text-sm font-medium text-sky-100">{providerSetupHint.title || `${form.provider} setup`}</div>
                  {tonePill(
                    providerAuthStatusLabel,
                    providerAuthMeta?.ready ? "good" : "neutral",
                  )}
                </div>
                <p className="mt-2 text-sm leading-7 text-sky-100/85">
                  {providerSetupHint.summary || `This provider needs a dedicated setup flow inside OpenClaw.`}
                </p>
                {providerSetupHint.where ? (
                  <p className="mt-2 text-xs leading-6 text-sky-100/70">{providerSetupHint.where}</p>
                ) : null}
                {providerAuthMeta ? (
                  <div className="mt-4 rounded-2xl border border-sky-400/15 bg-sky-950/30 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="text-sm font-medium text-sky-50">
                        {providerAuthMeta.setup_kind === "cli_oauth" ? "Codex CLI login" : "Runtime auth check"}
                      </div>
                      {tonePill(providerAuthStatusLabel, providerAuthMeta.ready ? "good" : "warn")}
                    </div>
                    {providerAuthMeta.setup_kind === "cli_oauth" ? (
                      <p className="mt-2 text-xs leading-6 text-sky-100/70">
                        Codex uses OpenClaw CLI login, not an API key.
                      </p>
                    ) : null}
                    <p className="mt-2 text-sm leading-7 text-sky-100/85">{providerAuthMeta.message}</p>
                    {providerAuthCommand ? (
                      <div className="mt-3 rounded-2xl border border-sky-400/10 bg-black/20 p-3">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <code className="break-all font-mono text-xs text-sky-100/85">{providerAuthCommand}</code>
                          <button
                            type="button"
                            onClick={() => void navigator.clipboard?.writeText(providerAuthCommand)}
                            className="rounded-full border border-sky-400/20 px-3 py-1.5 text-[11px] font-medium text-sky-50 hover:bg-sky-500/10"
                          >
                            Copy command
                          </button>
                        </div>
                      </div>
                    ) : null}
                    {providerAuthMeta.interactive_required ? (
                      <>
                        <div className="mt-3 rounded-2xl border border-sky-400/10 bg-black/20 p-4 text-sm leading-7 text-sky-100/85">
                          <div className="font-medium text-sky-50">How to finish this step</div>
                          <div className="mt-2">1. Run the login command on the machine where OpenClaw is installed.</div>
                          <div>2. Complete Codex sign-in in the terminal/browser flow.</div>
                          <div>3. Come back here and click <span className="font-medium text-sky-50">{providerAuthMeta.action_label || "Verify login"}</span>.</div>
                        </div>
                        <div className="mt-4 flex flex-wrap items-center gap-3">
                          <button
                            type="button"
                            onClick={() => {
                              if (!providerAuthMeta.ready) {
                                void refreshProviderAuthStatus();
                              }
                            }}
                            disabled={providerAuthBusy || Boolean(providerAuthMeta.ready)}
                            className="inline-flex items-center gap-2 rounded-full border border-sky-400/20 bg-sky-500/10 px-3 py-2 text-xs font-medium text-sky-50 hover:bg-sky-500/15 disabled:cursor-not-allowed disabled:opacity-60"
                          >
                            {providerAuthAction === "refresh" ? (
                              <>
                                <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                                Checking Codex login
                              </>
                            ) : providerAuthMeta.ready ? (
                              "Codex signed in"
                            ) : (
                              providerAuthMeta.action_label || "Verify Codex login"
                            )}
                          </button>
                          <Link
                            href={`/agents/installed/${encodeURIComponent(alias)}`}
                            className="inline-flex items-center rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                          >
                            Back to installed agent
                          </Link>
                        </div>
                      </>
                    ) : (
                      <div className="mt-4 flex flex-wrap items-center gap-3">
                        <button
                          type="button"
                          onClick={() => {
                            if (!providerAuthMeta.ready) {
                              void startProviderAuth();
                            }
                          }}
                          disabled={providerAuthBusy || Boolean(providerAuthMeta.ready)}
                          className="inline-flex items-center gap-2 rounded-full border border-sky-400/20 bg-sky-500/10 px-3 py-2 text-xs font-medium text-sky-50 hover:bg-sky-500/15 disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          {providerAuthAction === "start" ? (
                            <>
                              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                              Starting
                            </>
                          ) : providerAuthMeta.ready ? (
                            "Connected"
                          ) : providerAuthNeedsCallback ? (
                            "Waiting for callback"
                          ) : providerAuthState === "running" ? (
                            "Waiting for sign-in"
                          ) : (
                            "Connect provider"
                          )}
                        </button>
                        {providerAuthSessionForProvider?.session?.running ? (
                          <button
                            type="button"
                            onClick={() => void cancelProviderAuth()}
                            disabled={providerAuthBusy}
                            className="inline-flex items-center rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-60"
                          >
                            Cancel
                          </button>
                        ) : null}
                        <Link
                          href={`/agents/installed/${encodeURIComponent(alias)}`}
                          className="inline-flex items-center rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                        >
                          Back to installed agent
                        </Link>
                      </div>
                    )}
                    {!providerAuthMeta.interactive_required && providerAuthSessionForProvider?.session ? (
                      <div className="mt-4 space-y-3">
                        {providerAuthSessionForProvider.session.manual_callback_capture_required ? (
                          <div className="rounded-2xl border border-amber-500/20 bg-amber-500/10 p-4 text-sm leading-7 text-amber-100">
                            <div className="font-medium text-amber-50">Remote-device callback note</div>
                            <p className="mt-2">
                              This provider redirects back to{" "}
                              <span className="font-mono text-xs">{providerAuthSessionForProvider.session.redirect_uri || "localhost"}</span>.
                              When you’re signing in from another device, that localhost page will fail to load. That is expected.
                            </p>
                            <p className="mt-2">
                              After you finish signing in, copy the full failed URL from your browser address bar and paste it below. Armorer will hand that callback back to OpenClaw inside the runtime.
                            </p>
                          </div>
                        ) : null}
                        {providerAuthSessionForProvider.session.auth_url ? (
                          <a
                            href={providerAuthSessionForProvider.session.auth_url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center rounded-full border border-emerald-500/20 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-100 hover:bg-emerald-500/15"
                          >
                            Open sign-in page
                          </a>
                        ) : null}
                        {(providerAuthSessionForProvider.session.needs_input || providerAuthSessionForProvider.session.manual_callback_capture_required) ? (
                          <div className="rounded-2xl border border-sky-400/10 bg-black/20 p-4">
                            <div className="text-sm font-medium text-sky-50">
                              {providerAuthSessionForProvider.session.manual_callback_capture_required
                                ? "After sign-in, paste the full failed localhost callback URL from your browser address bar."
                                : (providerAuthSessionForProvider.session.prompt || "Paste the final redirect URL or auth code from the provider sign-in flow.")}
                            </div>
                            <textarea
                              value={providerAuthInput}
                              onChange={(event) => setProviderAuthInput(event.target.value)}
                              className="mt-3 min-h-[110px] w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100"
                              placeholder={
                                providerAuthSessionForProvider.session.manual_callback_capture_required
                                  ? "Paste the full failed localhost callback URL from your browser"
                                  : "Paste the final redirect URL or auth code"
                              }
                            />
                            {providerAuthSessionForProvider.session.manual_callback_capture_required ? (
                              <p className="mt-2 text-xs leading-6 text-sky-100/70">
                                Example: <span className="font-mono">http://localhost:1455/auth/callback?code=...&amp;state=...</span>
                              </p>
                            ) : null}
                            <div className="mt-3 flex flex-wrap items-center gap-3">
                              <button
                                type="button"
                                onClick={() => void submitProviderAuth()}
                                disabled={providerAuthBusy || !providerAuthInput.trim()}
                                className="inline-flex items-center gap-2 rounded-full border border-emerald-500/20 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-100 hover:bg-emerald-500/15 disabled:cursor-not-allowed disabled:opacity-60"
                              >
                                {providerAuthAction === "submit" ? (
                                  <>
                                    <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                                    Submitting
                                  </>
                                ) : (
                                  "Submit callback"
                                )}
                              </button>
                              <div className="text-xs leading-6 text-sky-100/70">
                                After you submit, Armorer will keep checking OpenClaw automatically. You should not need to click anything else.
                              </div>
                            </div>
                          </div>
                        ) : null}
                        {providerAuthProgressLines.length ? (
                          <div className="rounded-2xl border border-zinc-800/80 bg-zinc-950/70 p-4">
                            <div className="text-xs uppercase tracking-[0.2em] text-zinc-500">Progress</div>
                            <div className="mt-3 space-y-2 text-sm text-zinc-300">
                              {providerAuthProgressLines.map((line) => (
                                <div key={line}>{line}</div>
                              ))}
                            </div>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="mt-4 rounded-[22px] border border-amber-500/20 bg-amber-500/10 p-4 text-sm leading-7 text-amber-200">
                Armorer does not have a dedicated credential helper for <span className="font-medium">{form.provider}</span> yet. If this provider needs an auth key, keep using the matching provider environment variable in the OpenClaw runtime.
              </div>
            )}

            {payload.context.options.provider_discovery_error ? (
              <p className="mt-4 text-xs leading-6 text-amber-300">
                OpenClaw provider discovery reported a fallback condition: {payload.context.options.provider_discovery_error}
              </p>
            ) : null}
          </div>
          ) : null}

          {currentStep === 2 ? (
          <div className={`${panelClass()} p-6`}>
            <div className="flex items-start gap-3">
              <Wand2 className="mt-0.5 h-5 w-5 text-emerald-300" />
              <div>
                <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Step 2</div>
                <h2 className="mt-1 text-[1.2rem] font-semibold tracking-tight text-zinc-50">Choose the skills you actually want enabled</h2>
                <p className="mt-2 text-sm leading-7 text-zinc-400">
                  Keep this lean. Armorer shows the installed OpenClaw skills with their readiness state so you can avoid enabling things that are still missing credentials or runtime dependencies.
                </p>
              </div>
            </div>

            <div className="mt-5 grid gap-3 md:grid-cols-3">
              <div className="rounded-[22px] border border-emerald-500/20 bg-emerald-500/10 p-4">
                <div className="text-[11px] uppercase tracking-[0.24em] text-emerald-300/80">Ready now</div>
                <div className="mt-2 text-2xl font-semibold text-emerald-100">{readySkillCount}</div>
                <div className="mt-1 text-xs leading-6 text-emerald-100/70">Skills that can be enabled immediately</div>
              </div>
              <div className="rounded-[22px] border border-sky-500/20 bg-sky-500/10 p-4">
                <div className="text-[11px] uppercase tracking-[0.24em] text-sky-300/80">Auto-installable</div>
                <div className="mt-2 text-2xl font-semibold text-sky-100">{autoInstallableSkillCount}</div>
                <div className="mt-1 text-xs leading-6 text-sky-100/70">Skills Armorer can prepare in the container for you</div>
              </div>
              <div className="rounded-[22px] border border-amber-500/20 bg-amber-500/10 p-4">
                <div className="text-[11px] uppercase tracking-[0.24em] text-amber-300/80">Unavailable</div>
                <div className="mt-2 text-2xl font-semibold text-amber-100">{unavailableSkillCount}</div>
                <div className="mt-1 text-xs leading-6 text-amber-100/70">Skills unavailable on this runtime</div>
              </div>
            </div>

            <div className="mt-5 rounded-[22px] border border-zinc-800/80 bg-zinc-950/55 p-4 text-sm leading-7 text-zinc-400">
              Recommended approach: start with one or two ready skills, then add more later once the core agent flow is working.
            </div>

            <div className="mt-5 grid gap-4">
              {payload.context.options.skills.map((skill) => {
                const selected = form.enabledSkills.includes(skill.key);
                const selectable = skill.selectable !== false;
                const blocked = !selectable;
                const statusLabel = skillStatusLabel(skill);
                const credentialGroup = selectedSkillCredentialMap[skill.key];
                return (
                  <label
                    key={skill.key}
                    className={`rounded-[24px] border p-4 text-sm transition ${selected ? "border-emerald-500/30 bg-emerald-500/10" : blocked ? "border-amber-500/20 bg-amber-500/8" : "border-zinc-800/80 bg-zinc-950/55 hover:border-zinc-700"}`}
                  >
                    <div className="flex items-start gap-4">
                      <input
                        type="checkbox"
                        checked={selected}
                        disabled={!selectable}
                        onChange={(event) =>
                          setForm((current) =>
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
                        className="mt-1"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <div className="font-medium text-zinc-100">{skill.name || skill.key}</div>
                          {selected ? tonePill("Selected", "good") : null}
                          {tonePill(statusLabel, skill.ready ? "good" : blocked ? "warn" : "neutral")}
                        </div>
                        {skill.description ? <p className="mt-2 text-sm leading-7 text-zinc-400">{skill.description}</p> : null}
                        {skill.reason ? (
                          <div className="mt-3 rounded-2xl border border-zinc-800/80 bg-zinc-950/60 p-3 text-sm leading-7 text-zinc-400">
                            {skill.reason}
                          </div>
                        ) : null}

                        {(skill.missing_env?.length || skill.missing_bins?.length) ? (
                          <div className="mt-3 rounded-2xl border border-zinc-800/80 bg-zinc-950/60 p-3">
                            <div className="text-xs uppercase tracking-[0.2em] text-zinc-500">What is missing</div>
                            <div className="mt-2 flex flex-wrap gap-2">
                              {skill.missing_env?.length ? tonePill(`Credentials: ${skill.missing_env.join(", ")}`, "warn") : null}
                              {skill.missing_bins?.length ? tonePill(`Runtime: ${skill.missing_bins.join(", ")}`, "warn") : null}
                            </div>
                          </div>
                        ) : null}
                        {selected && credentialGroup?.envKeys?.length ? (
                          <div className="mt-4 rounded-2xl border border-zinc-800/80 bg-zinc-950/65 p-4">
                            <div className="text-xs uppercase tracking-[0.2em] text-zinc-500">Credentials for this skill</div>
                            <div className="mt-3 space-y-4">
                              {credentialGroup.envKeys.map((envMeta) => {
                                const draftValue = form.extraSecrets?.[envMeta.key] || "";
                                const isSaving = savingSecretKey === envMeta.key;
                                return (
                                  <div key={`${skill.key}-${envMeta.key}`}>
                                    <div className="flex flex-wrap items-center gap-2">
                                      <div className="text-sm font-medium text-zinc-100">{envMeta.title}</div>
                                      {tonePill(envMeta.present ? "Saved" : "Needed", envMeta.present ? "good" : "warn")}
                                    </div>
                                    <p className="mt-1 text-sm leading-7 text-zinc-400">{envMeta.summary}</p>
                                    <div className="mt-3 flex flex-col gap-3 md:flex-row md:items-center">
                                      <input
                                        type="password"
                                        value={draftValue}
                                        onClick={(event) => event.stopPropagation()}
                                        onChange={(event) =>
                                          setForm((current) =>
                                            current
                                              ? {
                                                  ...current,
                                                  extraSecrets: {
                                                    ...(current.extraSecrets || {}),
                                                    [envMeta.key]: event.target.value,
                                                  },
                                                }
                                              : current,
                                          )
                                        }
                                        className="min-w-0 flex-1 rounded-2xl border border-zinc-800 bg-zinc-900/80 px-4 py-3 text-sm text-zinc-100"
                                        placeholder={envMeta.present ? `Paste a new ${envMeta.key}` : `Paste ${envMeta.key}`}
                                      />
                                      <button
                                        type="button"
                                        onClick={(event) => {
                                          event.preventDefault();
                                          event.stopPropagation();
                                          void saveSkillSecret(envMeta.key);
                                        }}
                                        disabled={isSaving || !draftValue.trim()}
                                        className="inline-flex items-center justify-center gap-2 rounded-2xl border border-emerald-500/20 bg-emerald-500/10 px-4 py-3 text-sm font-medium text-emerald-100 hover:bg-emerald-500/15 disabled:cursor-not-allowed disabled:opacity-60"
                                      >
                                        {isSaving ? (
                                          <>
                                            <LoaderCircle className="h-4 w-4 animate-spin" />
                                            Saving
                                          </>
                                        ) : (
                                          "Save"
                                        )}
                                      </button>
                                    </div>
                                    <p className="mt-2 text-xs leading-6 text-zinc-500">{envMeta.where}</p>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>

          </div>
          ) : null}

          {currentStep === 3 ? (
          <div className={`${panelClass()} p-6`}>
            <div className="flex items-start gap-3">
              <Sparkles className="mt-0.5 h-5 w-5 text-emerald-300" />
              <div>
                <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Step 3</div>
                <h2 className="mt-1 text-[1.2rem] font-semibold tracking-tight text-zinc-50">Add web search only if you want it</h2>
                <p className="mt-2 text-sm leading-7 text-zinc-400">
                  Web search is optional. If you want OpenClaw to browse the web through a specific provider, configure it here before Telegram.
                </p>
              </div>
            </div>

            <div className="mt-5 grid gap-4 lg:grid-cols-2">
              <div>
                <label className="text-sm font-medium text-zinc-100">Web search provider</label>
                <select
                  value={form.webSearchProvider}
                  onChange={(event) => setForm((current) => current ? { ...current, webSearchProvider: event.target.value, webSearchApiKey: "" } : current)}
                  className="mt-2 w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100"
                >
                  {(payload.context.options.web_search_providers || ["disabled"]).map((provider) => (
                    <option key={provider} value={provider}>
                      {provider}
                    </option>
                  ))}
                </select>
              </div>
              <div className="rounded-[22px] border border-zinc-800/80 bg-zinc-950/55 p-4">
                <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Current mode</div>
                <div className="mt-2 text-sm font-medium text-zinc-100">
                  {form.webSearchProvider === "disabled" ? "Web search disabled" : `${form.webSearchProvider} selected`}
                </div>
                <div className="mt-1 text-xs leading-6 text-zinc-500">
                  {form.webSearchProvider === "disabled" ? "Skip this if you do not need web search yet." : "You can change this later in setup."}
                </div>
              </div>
            </div>

            {form.webSearchProvider !== "disabled" && webSearchMeta ? (
              <div className="mt-4 rounded-[22px] border border-zinc-800/80 bg-zinc-950/55 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="text-sm font-medium text-zinc-100">{webSearchMeta.title}</div>
                    {tonePill(webSearchMeta.present ? "Already configured" : "Needed for this provider", webSearchMeta.present ? "good" : "warn")}
                  </div>
                  {webSearchMeta.present && !showWebSearchCredentialInput ? (
                    <button
                      type="button"
                      onClick={() => setReplaceWebSearchCredential(true)}
                      className="rounded-full border border-zinc-700 px-3 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                    >
                      Replace
                    </button>
                  ) : null}
                </div>
                <p className="mt-2 text-sm leading-7 text-zinc-400">{webSearchMeta.summary}</p>
                {webSearchMeta.present && !showWebSearchCredentialInput ? (
                  <div className="mt-4 rounded-2xl border border-emerald-500/20 bg-emerald-500/10 px-4 py-3">
                    <div className="text-xs uppercase tracking-[0.2em] text-emerald-200/80">Configured now</div>
                    <div className="mt-2 text-sm font-medium text-emerald-50">••••••••••••••••</div>
                    <div className="mt-1 text-xs leading-6 text-emerald-100/70">
                      Armorer will keep the current {webSearchMeta.key} unless you choose to replace it.
                    </div>
                  </div>
                ) : (
                  <>
                    <input
                      type="password"
                      value={form.webSearchApiKey}
                      onChange={(event) => setForm((current) => current ? { ...current, webSearchApiKey: event.target.value } : current)}
                      className="mt-4 w-full rounded-2xl border border-zinc-800 bg-zinc-900/80 px-4 py-3 text-sm text-zinc-100"
                      placeholder={webSearchMeta.present ? `Paste a new ${webSearchMeta.key}` : `Paste ${webSearchMeta.key}`}
                    />
                    {webSearchMeta.present ? (
                      <p className="mt-2 text-xs leading-6 text-zinc-500">Leave this empty if you decide not to replace the saved key.</p>
                    ) : null}
                  </>
                )}
                {webSearchMeta.where ? <p className="mt-2 text-xs leading-6 text-zinc-500">{webSearchMeta.where}</p> : null}
              </div>
            ) : null}
          </div>
          ) : null}

          {currentStep === 4 ? (
          <div className={`${panelClass()} p-6`}>
            <div className="flex items-start gap-3">
              <Bot className="mt-0.5 h-5 w-5 text-emerald-300" />
              <div>
                <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Step 4</div>
                <h2 className="mt-1 text-[1.2rem] font-semibold tracking-tight text-zinc-50">Connect Telegram once everything else is decided</h2>
                <p className="mt-2 text-sm leading-7 text-zinc-400">
                  Telegram should come late in the flow. First decide the model and skills, then connect a dedicated bot token for this OpenClaw agent.
                </p>
              </div>
            </div>

            <div className="mt-5 rounded-[22px] border border-zinc-800/80 bg-zinc-950/55 p-4">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <div className="text-sm font-medium text-zinc-100">Telegram access</div>
                  <p className="mt-1 text-sm leading-7 text-zinc-400">
                    Recommended if you want to chat with this agent through Telegram.
                  </p>
                </div>
                {tonePill(form.telegramEnabled ? "Enabled" : "Optional", form.telegramEnabled ? "good" : "neutral")}
              </div>
              <label className="mt-4 flex items-center gap-3 text-sm text-zinc-200">
                <input
                  type="checkbox"
                  checked={form.telegramEnabled}
                  onChange={(event) => setForm((current) => current ? { ...current, telegramEnabled: event.target.checked } : current)}
                />
                Enable Telegram for this OpenClaw agent
              </label>
            </div>

            {form.telegramEnabled ? (
              <>
                <div className="mt-4 rounded-[22px] border border-zinc-800/80 bg-zinc-950/55 p-4">
                  <div className="flex items-start gap-3">
                    <RadioTower className="mt-0.5 h-4 w-4 text-emerald-300" />
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-zinc-100">4a. Add the bot token for this agent</div>
                      <p className="mt-1 text-sm leading-7 text-zinc-400">
                        This token belongs to this OpenClaw agent only. Do not reuse Armorer’s own bot token here.
                      </p>
                    </div>
                  </div>
                  <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
                    {tonePill(telegramBotMeta?.present ? "Already configured" : "Needed for Telegram", telegramBotMeta?.present ? "good" : "warn")}
                    {telegramBotMeta?.present && !showTelegramBotTokenInput ? (
                      <button
                        type="button"
                        onClick={() => setReplaceTelegramBotToken(true)}
                        className="rounded-full border border-zinc-700 px-3 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                      >
                        Replace
                      </button>
                    ) : null}
                  </div>
                  {telegramBotMeta?.present && !showTelegramBotTokenInput ? (
                    <div className="mt-4 rounded-2xl border border-emerald-500/20 bg-emerald-500/10 px-4 py-3">
                      <div className="text-xs uppercase tracking-[0.2em] text-emerald-200/80">Configured now</div>
                      <div className="mt-2 text-sm font-medium text-emerald-50">••••••••••••••••</div>
                      <div className="mt-1 text-xs leading-6 text-emerald-100/70">
                        Armorer will keep the current TELEGRAM_BOT_TOKEN unless you choose to replace it.
                      </div>
                    </div>
                  ) : (
                    <>
                      <input
                        type="password"
                        value={form.telegramBotToken}
                        onChange={(event) => setForm((current) => current ? { ...current, telegramBotToken: event.target.value } : current)}
                        className="mt-4 w-full rounded-2xl border border-zinc-800 bg-zinc-900/80 px-4 py-3 text-sm text-zinc-100"
                        placeholder={telegramBotMeta?.present ? "Paste a new Telegram bot token for this OpenClaw agent" : "Telegram bot token for this OpenClaw agent"}
                      />
                      {telegramBotMeta?.present ? (
                        <p className="mt-2 text-xs leading-6 text-zinc-500">Leave this empty if you decide not to replace the saved token.</p>
                      ) : null}
                    </>
                  )}
                  {telegramBotMeta?.where ? <p className="mt-2 text-xs leading-6 text-zinc-500">{telegramBotMeta.where}</p> : null}
                </div>

                <div className="mt-4 rounded-[22px] border border-zinc-800/80 bg-zinc-950/55 p-4">
                  <div className="flex items-start gap-3">
                    <ChevronRight className="mt-0.5 h-4 w-4 text-emerald-300" />
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-zinc-100">4b. Optionally reuse your Armorer Telegram identity</div>
                      <p className="mt-1 text-sm leading-7 text-zinc-400">
                        This only reuses your chat and user IDs for allowlists. It does not reuse Armorer’s bot token.
                      </p>
                    </div>
                  </div>
                  <label className="mt-4 flex items-start gap-3 text-sm text-zinc-200">
                    <input
                      type="checkbox"
                      checked={form.reuseArmorerTelegramIdentity}
                      onChange={(event) => setForm((current) => current ? { ...current, reuseArmorerTelegramIdentity: event.target.checked } : current)}
                    />
                    <span>
                      Reuse my Armorer Telegram identity for OpenClaw allowlists.
                      <span className="mt-1 block text-xs leading-6 text-zinc-500">
                        {payload.armorer_telegram_identity.available
                          ? `Armorer has reusable IDs such as ${payload.armorer_telegram_identity.alert_chat_id || payload.armorer_telegram_identity.admin_user_ids[0] || payload.armorer_telegram_identity.admin_chat_ids[0]}.`
                          : "Armorer does not currently have a reusable Telegram identity on file."}
                      </span>
                    </span>
                  </label>
                </div>
              </>
            ) : null}
          </div>
          ) : null}

          {currentStep === 5 ? (
          <section className={`${panelClass()} p-6`}>
            <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Step 5</div>
            <h2 className="mt-2 text-[1.2rem] font-semibold tracking-tight text-zinc-50">Apply the OpenClaw setup first</h2>
            <p className="mt-2 text-sm leading-7 text-zinc-400">
              This step writes the OpenClaw config, persists the selected secrets, and starts the agent with your chosen model, skills, and Telegram settings.
            </p>
            <div className="mt-5 grid gap-3 md:grid-cols-2">
              <div className="rounded-[22px] border border-zinc-800/80 bg-zinc-950/55 p-4">
                <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Provider</div>
                <div className="mt-2 text-sm font-medium text-zinc-100">{form.provider}</div>
                <div className="mt-1 text-xs leading-6 break-all text-zinc-500">{form.model}</div>
              </div>
              <div className="rounded-[22px] border border-zinc-800/80 bg-zinc-950/55 p-4">
                <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Telegram</div>
                <div className="mt-2 text-sm font-medium text-zinc-100">{form.telegramEnabled ? "Enabled with dedicated bot token" : "Disabled"}</div>
                <div className="mt-1 text-xs leading-6 text-zinc-500">
                  {form.telegramEnabled ? "Pairing comes after setup is applied." : "You can enable Telegram later if needed."}
                </div>
              </div>
              <div className="rounded-[22px] border border-zinc-800/80 bg-zinc-950/55 p-4 md:col-span-2">
                <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Skills</div>
                <div className="mt-2 text-sm font-medium text-zinc-100">{form.enabledSkills.length ? form.enabledSkills.join(", ") : "No skills selected"}</div>
              </div>
            </div>

            {showPairStep ? (
              <div className="mt-5 rounded-[22px] border border-zinc-800/80 bg-zinc-950/55 p-4">
                <div className="text-sm font-medium text-zinc-100">What happens next</div>
                <p className="mt-1 text-sm leading-7 text-zinc-400">
                  After setup is applied and OpenClaw starts, you can finish Telegram pairing in the next step.
                </p>
                <div className="mt-4 rounded-2xl border border-zinc-800 bg-zinc-900/60 px-4 py-3 text-sm text-zinc-400">
                  Pairing only becomes meaningful after the bot token is saved and the gateway can see your bot.
                </div>
              </div>
            ) : null}

            {busy ? (
              <div className="mt-5 rounded-[24px] border border-emerald-500/20 bg-[linear-gradient(180deg,rgba(16,185,129,0.12),rgba(9,9,11,0.72))] p-5">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <div className="text-[11px] uppercase tracking-[0.24em] text-emerald-300/80">Applying now</div>
                    <h3 className="mt-2 text-[1.05rem] font-semibold text-emerald-50">{applyStages[applyStageIndex]?.title}</h3>
                    <p className="mt-2 text-sm leading-7 text-emerald-50/80">{applyStages[applyStageIndex]?.detail}</p>
                  </div>
                  <div className="rounded-2xl border border-emerald-500/20 bg-emerald-500/10 p-3">
                    <LoaderCircle className="h-5 w-5 animate-spin text-emerald-200" />
                  </div>
                </div>
                <div className="mt-5 grid gap-2 md:grid-cols-4">
                  {applyStages.map((stage, index) => {
                    const state =
                      index < applyStageIndex ? "done" : index === applyStageIndex ? "current" : "pending";
                    const klass =
                      state === "done"
                        ? "border-emerald-500/20 bg-emerald-500/10 text-emerald-100"
                        : state === "current"
                          ? "border-emerald-400/30 bg-emerald-400/10 text-emerald-50"
                          : "border-zinc-800 bg-zinc-950/70 text-zinc-500";
                    return (
                      <div key={stage.title} className={`rounded-2xl border px-4 py-3 text-sm ${klass}`}>
                        {stage.title}
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {message ? (
              <div className={`mt-5 rounded-2xl border px-4 py-3 text-sm ${feedbackBoxClass}`}>
                <div>{message}</div>
                {serveBlocked ? (
                  <div className="mt-3 flex flex-wrap items-center gap-3">
                    {showServeEnableAction ? (
                      <a
                        href={tailscaleState?.serve_enable_url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center rounded-full border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-50 hover:bg-amber-500/15"
                      >
                        Enable Tailscale Serve
                      </a>
                    ) : null}
                    <Link
                      href="/settings?tab=channels#tailscale-settings"
                      className="inline-flex items-center rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                    >
                      Open Armorer settings
                    </Link>
                    <button
                      type="button"
                      onClick={() => void refreshTailscaleStatus()}
                      disabled={refreshingTailscale}
                      className="inline-flex items-center gap-2 rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {refreshingTailscale ? (
                        <>
                          <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                          Checking
                        </>
                      ) : (
                        "Check again"
                      )}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </section>
          ) : null}

          {currentStep === 6 ? (
          <section className={`${panelClass()} p-6`}>
            <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Step 6</div>
            <h2 className="mt-2 text-[1.2rem] font-semibold tracking-tight text-zinc-50">Finish Telegram pairing</h2>
            <p className="mt-2 text-sm leading-7 text-zinc-400">
              Now that OpenClaw has been configured and started, you can finish Telegram access. If OpenClaw already recognizes your Telegram identity, no pairing code is needed.
            </p>
            <div className="mt-5 rounded-[22px] border border-zinc-800/80 bg-zinc-950/55 p-4">
              <div className="text-sm font-medium text-zinc-100">Current status</div>
              <div className="mt-2 text-sm text-zinc-300">
                {runtimeReadyForPairing
                  ? (
                    pairingPending
                      ? "Pending pairing request detected"
                      : payload.setup.telegram_detail
                        ? "OpenClaw reported a Telegram channel error"
                      : payload.setup.telegram_verified || payload.setup.telegram_linked
                        ? "Telegram is already connected"
                        : payload.setup.telegram_configured
                          ? "Telegram is configured, but pairing has not completed yet"
                          : "Runtime is ready. Send a message to the bot to trigger pairing."
                  )
                  : "OpenClaw is still starting. Armorer is waiting for the runtime to become healthy before Telegram pairing."}
              </div>
              {payload.setup.telegram_detail ? (
                <div className="mt-2 text-xs leading-6 text-zinc-500">{payload.setup.telegram_detail}</div>
              ) : null}
            </div>

            {pairingPending ? (
              <div className="mt-5 rounded-[22px] border border-emerald-500/20 bg-emerald-500/10 p-4">
                <div className="text-sm font-medium text-emerald-100">Pending Telegram pairing detected</div>
                <p className="mt-1 text-sm leading-7 text-emerald-100/80">
                  {detectedPairingUsername
                    ? `OpenClaw already sees a pending Telegram request from ${detectedPairingUsername}.`
                    : "OpenClaw already sees a pending Telegram request."} You can approve it directly from this step.
                </p>
                {detectedPairingCode ? (
                  <div className="mt-3 rounded-2xl border border-emerald-500/20 bg-zinc-950/50 px-4 py-3 text-xs uppercase tracking-[0.2em] text-emerald-100">
                    Detected code: {detectedPairingCode}
                  </div>
                ) : null}
              </div>
            ) : null}

            {telegramPairingConnected && !pairingPending ? (
              <div className="mt-5 rounded-[22px] border border-emerald-500/20 bg-emerald-500/10 p-4">
                <div className="text-sm font-medium text-emerald-100">Telegram is already authorized</div>
                <p className="mt-1 text-sm leading-7 text-emerald-100/80">
                  This OpenClaw agent already recognizes your Telegram identity, so a pairing code is optional. You can keep chatting with the bot normally unless you want to force a fresh pairing flow.
                </p>
              </div>
            ) : null}

            {!runtimeReadyForPairing ? (
              <div className="mt-5 rounded-[24px] border border-amber-500/20 bg-[linear-gradient(180deg,rgba(245,158,11,0.10),rgba(9,9,11,0.78))] p-5">
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <div className="text-[11px] uppercase tracking-[0.24em] text-amber-200/80">Runtime startup</div>
                    <div className="mt-2 text-[1.05rem] font-semibold text-amber-50">OpenClaw is still starting</div>
                    <p className="mt-2 text-sm leading-7 text-amber-100/80">
                      If you send Telegram messages before OpenClaw is running, the bot may not respond yet. Wait for the runtime to finish booting, then refresh this step.
                    </p>
                  </div>
                  <div className="rounded-2xl border border-amber-500/20 bg-amber-500/10 p-3">
                    <LoaderCircle className="h-5 w-5 animate-spin text-amber-200" />
                  </div>
                </div>
                <div className="mt-4 rounded-2xl border border-zinc-800 bg-zinc-950/60 px-4 py-3 text-sm text-zinc-300">
                  Armorer is waiting for the agent runtime to report a running or healthy state before enabling pairing.
                </div>
                <button
                  type="button"
                  onClick={() => void refreshRuntimeStatus()}
                  disabled={refreshingRuntime}
                  className="mt-4 inline-flex items-center gap-2 rounded-2xl border border-zinc-700 px-4 py-2 text-sm text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {refreshingRuntime ? <LoaderCircle className="h-4 w-4 animate-spin" /> : null}
                  {refreshingRuntime ? "Refreshing..." : "Refresh runtime status"}
                </button>
              </div>
            ) : null}

            <div className="mt-5 rounded-[22px] border border-zinc-800/80 bg-zinc-950/55 p-4">
              <div className="text-sm font-medium text-zinc-100">Pairing code</div>
              <p className="mt-1 text-sm leading-7 text-zinc-400">
                {telegramPairingConnected && !pairingPending
                  ? "A pairing code is optional because this Telegram identity is already authorized. Only use it if OpenClaw creates a fresh pairing request and asks for one."
                  : pairingPending
                    ? "You can paste the code manually, or just approve the detected request directly."
                    : "Send a message to the Telegram bot now. When OpenClaw replies with a pairing code, paste it here so Armorer can approve it and verify the channel."}
              </p>
              <input
                value={form.pairingCode}
                onChange={(event) => setForm((current) => current ? { ...current, pairingCode: event.target.value } : current)}
                className="mt-4 w-full rounded-2xl border border-zinc-800 bg-zinc-900/80 px-4 py-3 text-sm uppercase tracking-[0.2em] text-zinc-100"
                placeholder={
                  telegramPairingConnected && !pairingPending
                    ? "Optional when Telegram is already authorized"
                    : pairingPending
                      ? "Optional when a request is already detected"
                      : "Paste the Telegram pairing code"
                }
              />
              {pairingPending ? (
                <div className="mt-4 inline-flex items-center gap-2 rounded-2xl border border-amber-500/20 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
                  <MessageSquareShare className="h-4 w-4" />
                  OpenClaw already sees a pending Telegram pairing request.
                </div>
              ) : null}
              {!pairingPending && !telegramPairingConnected ? (
                <div className="mt-4 rounded-2xl border border-zinc-800 bg-zinc-950/60 px-4 py-3 text-sm text-zinc-400">
                  No pending pairing request is visible yet. Send the bot a message first, then come back and paste the code it returns.
                </div>
              ) : null}
              {telegramPairingConnected && !pairingPending ? (
                <div className="mt-4 rounded-2xl border border-zinc-800 bg-zinc-950/60 px-4 py-3 text-sm text-zinc-400">
                  OpenClaw already sees this Telegram identity as allowed. You can continue chatting without waiting for a code.
                </div>
              ) : null}
            </div>

            {message ? (
              <div className={`mt-5 rounded-2xl border px-4 py-3 text-sm ${feedbackBoxClass}`}>
                {message}
              </div>
            ) : null}
          </section>
          ) : null}
        </section>

        <aside className="space-y-6">
          <section className={`${panelClass()} p-6`}>
            <div className="flex items-start gap-3">
              <ShieldCheck className="mt-0.5 h-5 w-5 text-emerald-300" />
              <div>
                <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">What Armorer does</div>
                <p className="mt-2 text-sm leading-7 text-zinc-400">
                  Armorer writes the OpenClaw config, persists matching secrets, binds selected channels, verifies the resulting channel state, and keeps the rest of the OpenClaw onboarding inside this managed flow.
                </p>
              </div>
            </div>
            <div className="mt-4 space-y-2 text-sm text-zinc-400">
              <div>1. Keep OpenClaw local, or switch to Remote via Tailscale.</div>
              <div>2. Choose provider and model.</div>
              <div>3. Enable only the skills that are ready.</div>
              <div>4. Add a dedicated Telegram bot token for this agent.</div>
              <div>5. Optionally reuse your Armorer Telegram identity for allowlists.</div>
              <div>6. Apply setup so OpenClaw can start.</div>
              <div>7. Pair last if OpenClaw shows a pairing request.</div>
            </div>
          </section>

        </aside>
      </div>

      <section className="sticky bottom-4 z-20">
        <div className="mx-auto max-w-5xl rounded-[28px] border border-zinc-800/80 bg-[linear-gradient(180deg,rgba(24,24,27,0.94),rgba(9,9,11,0.96))] p-4 shadow-[0_18px_50px_rgba(0,0,0,0.28)] backdrop-blur">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <div className="text-[11px] uppercase tracking-[0.24em] text-zinc-500">Step {currentStep} of {wizardSteps.length}</div>
              {currentStep === 1 && !canContinueFromStep ? (
                <>
                  <p className="mt-1 text-xs text-amber-300">
                    {remoteMode && remoteChecklist.length > 0
                      ? remoteChecklist[0]
                      : "Choose a provider and model before continuing."}
                  </p>
                {serveBlocked ? (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                      {showServeEnableAction ? (
                        <a
                          href={tailscaleState?.serve_enable_url}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center rounded-full border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-[11px] font-medium text-amber-50 hover:bg-amber-500/15"
                        >
                          Enable Tailscale Serve
                        </a>
                      ) : null}
                      <Link
                        href="/settings?tab=channels#tailscale-settings"
                        className="inline-flex items-center rounded-full border border-zinc-700 px-3 py-2 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800"
                      >
                        Open Armorer settings
                      </Link>
                      <button
                        type="button"
                        onClick={() => void refreshTailscaleStatus()}
                        disabled={refreshingTailscale}
                        className="inline-flex items-center gap-2 rounded-full border border-zinc-700 px-3 py-2 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {refreshingTailscale ? (
                          <>
                            <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                            Checking
                          </>
                        ) : (
                          "Check again"
                        )}
                      </button>
                    </div>
                  ) : null}
                </>
              ) : null}
              {currentStep === 3 && !canContinueFromStep ? (
                <p className="mt-1 text-xs text-amber-300">Choose a web search provider with its matching credential, or leave web search disabled.</p>
              ) : null}
              {currentStep === 4 && !canContinueFromStep ? (
                <p className="mt-1 text-xs text-amber-300">Add the Telegram bot token, or disable Telegram for now.</p>
              ) : null}
              {currentStep === 5 && !setupApplied && showPairStep ? (
                <p className="mt-1 text-xs text-zinc-400">After setup is applied, the final pairing step will unlock automatically.</p>
              ) : null}
              {currentStep === 6 && !runtimeReadyForPairing ? (
                <p className="mt-1 text-xs text-zinc-400">Wait for OpenClaw to be running before sending Telegram messages or approving pairing.</p>
              ) : null}
              {currentStep === 6 && runtimeReadyForPairing && telegramPairingConnected && !pairingPending ? (
                <p className="mt-1 text-xs text-zinc-400">Telegram is already authorized for this agent. A pairing code is optional unless you trigger a fresh pairing request.</p>
              ) : null}
              {currentStep === 6 && runtimeReadyForPairing && !pairingActionReady && !telegramPairingConnected ? (
                <p className="mt-1 text-xs text-zinc-400">Send a Telegram message to the bot first, then paste the returned pairing code or approve the detected request.</p>
              ) : null}
            </div>
            <div className="flex items-center justify-between gap-3 sm:justify-end">
              <button
                type="button"
                onClick={goBack}
                disabled={currentStep === 1}
                className="rounded-2xl border border-zinc-700 px-5 py-3 text-sm text-zinc-200 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Back
              </button>
              {currentStep < finalStep ? (
                <button
                  type="button"
                  onClick={currentStep === 5 ? () => void applySetup() : goNext}
                  disabled={currentStep === 5 ? busy || (remoteMode && remoteChecklist.length > 0) : !canContinueFromStep}
                  className="inline-flex items-center gap-2 rounded-2xl bg-emerald-400 px-5 py-3 text-sm font-semibold text-zinc-950 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {currentStep === 5 ? (
                    <>
                      {busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                      Apply setup
                    </>
                  ) : (
                    <>
                      Continue
                      <ChevronRight className="h-4 w-4" />
                    </>
                  )}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void approvePairing()}
                  disabled={busy || (!telegramPairingConnected && !pairingActionReady)}
                  className="inline-flex items-center gap-2 rounded-2xl bg-emerald-400 px-5 py-3 text-sm font-semibold text-zinc-950 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {busy ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                  {telegramPairingConnected ? "Refresh Telegram status" : pairingPending ? "Approve detected request" : "Approve pairing"}
                </button>
              )}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
