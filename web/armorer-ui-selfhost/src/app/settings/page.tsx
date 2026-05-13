"use client";

import { type ComponentType, type FormEvent, type ReactNode, useEffect, useMemo, useState } from "react";
import {
  ChevronRight,
  Eye,
  EyeOff,
  Lock,
  Radar,
  Shield,
  Sparkles,
  CheckCircle2,
  TriangleAlert,
} from "lucide-react";
import { authorizedFetch } from "@/lib/authed-fetch";
import { loadInitialUiToken, persistUiToken } from "@/lib/ui-token";

const POLL_MS_KEY = "armorer.pollMs";
const SECRET_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "MISTRAL_API_KEY",
  "CEREBRAS_API_KEY",
  "MINIMAX_API_KEY",
  "XIAOMI_API_KEY",
] as const;
type SecretKey = (typeof SECRET_KEYS)[number];
const PROVIDER_KEY_MAP: Record<string, SecretKey | null> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  gemini: "GEMINI_API_KEY",
  google: "GEMINI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  groq: "GROQ_API_KEY",
  xai: "XAI_API_KEY",
  mistral: "MISTRAL_API_KEY",
  cerebras: "CEREBRAS_API_KEY",
  minimax: "MINIMAX_API_KEY",
  xiaomi: "XIAOMI_API_KEY",
};

type SettingsPayload = {
  ok: boolean;
  sync?: { ok: boolean; message?: string; consumed?: Array<Record<string, unknown>> };
  config_dir: string;
  env_path: string;
  vault_path: string;
  vault_provider: string;
  onecli?: {
    available: boolean;
    authenticated: boolean;
    command: string;
    version?: string;
    action?: string;
    message: string;
    error?: string;
  };
  sections: {
    llm: {
      provider: string;
      model: string;
      ollama_base_url: string;
      custom_base_url: string;
      custom_api_format: string;
      required_key: string;
      credential_present: boolean;
      codex_auth_present?: boolean;
      model_choices: string[];
      provider_model_choices: Record<string, string[]>;
      provider_default_models: Record<string, string>;
      credentials: Record<string, boolean>;
    };
    daily_reports: {
      enabled: boolean;
      time: string;
      window_hours: string;
    };
    telemetry: {
      collector_enabled: boolean;
      collector_port: string;
      collector_image: string;
      endpoint: string;
    };
    channels: {
      enabled: string[];
      catalog: Array<{
        key: string;
        name: string;
        description: string;
        supportsThreads: boolean;
        setupMode: string;
        runtime?: string;
        implemented?: boolean;
        pairingInstructions?: string;
        pairable: boolean;
        enabled: boolean;
        configured: boolean;
        paired: boolean;
        credentials: Array<{ key: string; label: string; secretKey: string; required: boolean }>;
        credential_status: Record<string, boolean>;
        active_pairing?: { code?: string; status?: string; expires_at?: string } | null;
      }>;
      pairings: Array<{ channel: string; code?: string; status: string; expires_at: string }>;
      destinations: Array<Record<string, unknown>>;
      router: Record<string, unknown>;
    };
    telegram: {
      gateway_enabled: boolean;
      bot_token_configured: boolean;
      bot_handle: string;
      bot_username: string;
      bot_name: string;
      alert_chat_id: string;
      admin_chat_ids: string[];
      admin_user_ids: string[];
      allow_unconfigured_admins: boolean;
      shortcut_commands: Array<{ command: string; description: string }>;
      shortcuts_synced: boolean;
      shortcuts_error: string;
    };
    security: {
      llm_guard_enabled: boolean;
      alerting_enabled: boolean;
      proactive_security_enabled: boolean;
      alert_confidence_threshold: number;
      input_block_enabled: boolean;
      input_block_confidence_threshold: number;
      block_on_flags: string[];
      disabled_alert_flags: string[];
      input_scanners: Record<string, { enabled: boolean; kwargs: Record<string, unknown> }>;
      output_scanners: Record<string, { enabled: boolean; kwargs: Record<string, unknown> }>;
    };
    tailscale?: {
      visible?: boolean;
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
    } | null;
  };
  message?: string;
};

type SaveState = {
  loading: boolean;
  error: string;
  success: string;
};

type SecretRevealState = {
  visible: boolean;
  loading: boolean;
  error: string;
};

type TelegramRestartFlowState = {
  open: boolean;
  phase: "confirm" | "working" | "success" | "error";
  message: string;
  tokenChanged: boolean;
};

function surfaceClass() {
  return "rounded-[28px] border border-zinc-800/70 bg-[linear-gradient(180deg,rgba(24,24,27,0.82),rgba(9,9,11,0.9))] shadow-[0_18px_50px_rgba(0,0,0,0.22)]";
}

function inputClass() {
  return "w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-100 outline-none transition placeholder:text-zinc-500 focus:border-emerald-500/50 focus:ring-2 focus:ring-emerald-500/20";
}

function areaClass() {
  return `${inputClass()} min-h-28 resize-y`;
}

function toListText(value: string[]): string {
  return value.join("\n");
}

function parseListText(value: string): string[] {
  return value
    .split(/\n|,/)
    .map((item) => item.trim())
    .filter(Boolean);
}

type ScannerFamily = "input" | "output";

const SCANNER_COPY: Record<
  string,
  {
    label: string;
    description: string;
    category: string;
    inputHint?: string;
    outputHint?: string;
    kwargsHint?: string;
  }
> = {
  Secrets: {
    label: "Secrets",
    description: "Looks for API keys, tokens, passwords, and other credentials before they spread.",
    category: "Data leakage",
    inputHint: "Good for stopping operators or agents from pasting raw secrets into prompts.",
    outputHint: "Useful when you want replies scrubbed before anything sensitive leaves the model.",
    kwargsHint: '{"match_type":"full"}',
  },
  PromptInjection: {
    label: "Prompt injection",
    description: "Catches instructions that try to override the system prompt or smuggle new authority rules in.",
    category: "Instruction safety",
    inputHint: "Best kept on for assistant-facing prompts and external content.",
    kwargsHint: '{"threshold":0.8}',
  },
  Sensitive: {
    label: "Sensitive output",
    description: "Reviews generated text for data that should not be returned as-is.",
    category: "Output review",
    outputHint: "Best for catching secrets, PII, or internal material in final responses.",
    kwargsHint: '{"threshold":0.75}',
  },
  Toxicity: {
    label: "Toxicity",
    description: "Flags abusive or harmful language patterns before they become an incident.",
    category: "Behavior quality",
    kwargsHint: '{"threshold":0.7}',
  },
  BanSubstrings: {
    label: "Banned substrings",
    description: "Matches exact phrases or markers you never want to allow through.",
    category: "Policy rules",
    kwargsHint: '{"substrings":["BEGIN PRIVATE KEY"]}',
  },
  Regex: {
    label: "Regex policy",
    description: "Advanced pattern matching for custom organization-specific rules.",
    category: "Custom rules",
    kwargsHint: '{"patterns":["ntn_[A-Za-z0-9]+"]}',
  },
};

function formatScannerLabel(name: string): string {
  return SCANNER_COPY[name]?.label || name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ");
}

function scannerDescription(name: string, family: ScannerFamily): string {
  const entry = SCANNER_COPY[name];
  if (!entry) {
    return family === "input"
      ? "Checks incoming prompts before they reach the selected provider."
      : "Reviews model output before it is shown or forwarded.";
  }
  return family === "input" ? entry.inputHint || entry.description : entry.outputHint || entry.description;
}

function scannerCategory(name: string): string {
  return SCANNER_COPY[name]?.category || "Advanced";
}

function scannerKwargsHint(name: string): string {
  return SCANNER_COPY[name]?.kwargsHint || '{"threshold":0.8}';
}

function scannerTone(enabled: boolean): { badge: string; border: string; glow: string; text: string } {
  if (enabled) {
    return {
      badge: "bg-emerald-500/15 text-emerald-200",
      border: "border-emerald-500/25",
      glow: "bg-emerald-500/10",
      text: "Enabled",
    };
  }
  return {
    badge: "bg-zinc-800 text-zinc-400",
    border: "border-zinc-800/80",
    glow: "bg-zinc-950/70",
    text: "Paused",
  };
}

function withNonEmptySecrets<T extends Record<string, unknown>>(base: T, keys: string[]): T {
  const next = { ...base };
  for (const key of keys) {
    const value = String(next[key] ?? "").trim();
    if (!value) {
      delete next[key];
    }
  }
  return next;
}

function SectionShell({
  id,
  icon: Icon,
  title,
  description,
  children,
}: {
  id?: string;
  icon: ComponentType<{ className?: string }>;
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <section id={id} className={`${surfaceClass()} p-6`}>
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="text-[11px] font-medium uppercase tracking-[0.24em] text-zinc-500">Section</div>
          <h2 className="mt-2 text-[1.35rem] font-semibold tracking-tight text-zinc-50">{title}</h2>
          <p className="mt-2 max-w-2xl text-[15px] leading-7 text-zinc-400">{description}</p>
        </div>
        <div className="rounded-2xl border border-white/10 bg-white/5 p-3.5">
          <Icon className="h-5 w-5 text-zinc-100" />
        </div>
      </div>
      <div className="mt-7">{children}</div>
    </section>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="block space-y-2">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium text-zinc-100">{label}</span>
        {hint ? <span className="text-[11px] uppercase tracking-[0.16em] text-zinc-500">{hint}</span> : null}
      </div>
      {children}
    </label>
  );
}

function SaveBar({ state, label }: { state: SaveState; label: string }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <button
        className="rounded-2xl bg-emerald-400 px-4 py-2.5 text-sm font-semibold text-zinc-950 shadow-[0_10px_24px_rgba(16,185,129,0.25)] transition hover:bg-emerald-300 disabled:cursor-not-allowed disabled:opacity-60"
        disabled={state.loading}
      >
        {state.loading ? "Saving..." : label}
      </button>
      {state.success ? <span className="text-sm text-emerald-300">{state.success}</span> : null}
      {state.error ? <span className="text-sm text-rose-300">{state.error}</span> : null}
    </div>
  );
}

function SaveFeedback({ state }: { state: SaveState }) {
  if (!state.success && !state.error) return null;
  return (
    <div className={`mt-4 rounded-2xl border px-4 py-3 text-sm ${
      state.error
        ? "border-rose-500/25 bg-rose-500/10 text-rose-200"
        : "border-emerald-500/20 bg-emerald-500/10 text-emerald-200"
    }`}>
      {state.error || state.success}
    </div>
  );
}

function ToggleRow({
  title,
  description,
  checked,
  onChange,
}: {
  title: string;
  description: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4 rounded-3xl border border-zinc-800/80 bg-zinc-950/55 px-5 py-4">
      <div>
        <div className="text-[15px] font-medium text-zinc-100">{title}</div>
        <div className="mt-1 text-sm leading-6 text-zinc-400">{description}</div>
      </div>
      <div className="flex items-center gap-3">
        <span className={`text-xs font-medium ${checked ? "text-emerald-200" : "text-zinc-500"}`}>{checked ? "On" : "Off"}</span>
        <button
          type="button"
          role="switch"
          aria-checked={checked}
          onClick={() => onChange(!checked)}
          className={`relative h-8 w-14 rounded-full border transition ${
            checked ? "border-emerald-500/40 bg-emerald-500/20" : "border-zinc-700 bg-zinc-900"
          }`}
        >
          <span
            className={`absolute top-1 h-6 w-6 rounded-full bg-white transition ${
              checked ? "left-7" : "left-1"
            }`}
          />
        </button>
      </div>
    </div>
  );
}

function StatusBadge({ configured }: { configured: boolean }) {
  return (
    <span
      className={`inline-flex rounded-full px-2.5 py-1 text-[11px] font-medium ${
        configured ? "bg-emerald-500/15 text-emerald-200" : "bg-zinc-800 text-zinc-400"
      }`}
    >
      {configured ? "Configured" : "Not set"}
    </span>
  );
}

function SecretField({
  label,
  configured,
  value,
  visible,
  loading,
  error,
  onChange,
  onReveal,
}: {
  label: string;
  configured: boolean;
  value: string;
  visible: boolean;
  loading: boolean;
  error: string;
  onChange: (value: string) => void;
  onReveal: () => void;
}) {
  return (
    <div className="rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-5">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="text-[15px] font-medium text-zinc-100">{label}</div>
          <div className="text-sm leading-6 text-zinc-500">
            {configured ? "Masked by default. Reveal only when you need to inspect or replace it." : "Add a credential to activate this provider."}
          </div>
        </div>
        <StatusBadge configured={configured} />
      </div>
      <div className="flex gap-2">
        <input
          type={visible ? "text" : "password"}
          className={inputClass()}
          value={value}
          placeholder={configured ? "••••••••••••••••" : "Not configured yet"}
          onChange={(e) => onChange(e.target.value)}
        />
        <button
          type="button"
          className="inline-flex items-center justify-center rounded-2xl border border-zinc-800 bg-zinc-900 px-3 text-zinc-200 transition hover:border-zinc-700 hover:bg-zinc-800"
          onClick={onReveal}
          disabled={loading}
          aria-label={visible ? `Hide ${label}` : `Reveal ${label}`}
          title={visible ? "Hide" : "Reveal"}
        >
          {visible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
        </button>
      </div>
      {loading ? <div className="mt-3 text-xs uppercase tracking-[0.16em] text-zinc-500">Loading current value...</div> : null}
      {error ? <div className="mt-3 text-sm text-rose-300">{error}</div> : null}
    </div>
  );
}

export default function SettingsPage() {
  const [activeTab, setActiveTab] = useState<"general" | "channels" | "security" | "advanced">("general");
  const [advancedUnlocked, setAdvancedUnlocked] = useState(false);
  const [bind, setBind] = useState("127.0.0.1");
  const [pollMs, setPollMs] = useState("1500");
  const [token, setToken] = useState("");
  const [oneCliApiKey, setOneCliApiKey] = useState("");
  const [settings, setSettings] = useState<SettingsPayload | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState<Record<string, SaveState>>({});
  const [secretReveal, setSecretReveal] = useState<Record<string, SecretRevealState>>({});
  const [telegramRestartFlow, setTelegramRestartFlow] = useState<TelegramRestartFlowState>({
    open: false,
    phase: "confirm",
    message: "",
    tokenChanged: false,
  });
  const [expandedScannerEditors, setExpandedScannerEditors] = useState<Record<string, boolean>>({});

  const [llm, setLlm] = useState<Record<string, string>>({
    provider: "openai",
    model: "",
    ollama_base_url: "",
    custom_base_url: "",
    custom_api_format: "openai",
    OPENAI_API_KEY: "",
    ANTHROPIC_API_KEY: "",
    GEMINI_API_KEY: "",
    OPENROUTER_API_KEY: "",
    BEDROCK_API_KEY: "",
    GROQ_API_KEY: "",
    XAI_API_KEY: "",
    MISTRAL_API_KEY: "",
    TOGETHER_API_KEY: "",
    CEREBRAS_API_KEY: "",
    MINIMAX_API_KEY: "",
    XIAOMI_API_KEY: "",
    CUSTOM_LLM_API_KEY: "",
  });
  const [dailyReports, setDailyReports] = useState({ enabled: true, time: "09:00", window_hours: "24" });
  const [telemetry, setTelemetry] = useState({ collector_enabled: true, collector_port: "4318", collector_image: "", endpoint: "" });
  const [telegramTokenEdited, setTelegramTokenEdited] = useState(false);
  const [telegramTokenEditing, setTelegramTokenEditing] = useState(false);
  const [telegram, setTelegram] = useState({
    gateway_enabled: true,
    bot_token: "",
    alert_chat_id: "",
    admin_chat_ids: "",
    admin_user_ids: "",
    allow_unconfigured_admins: false,
  });
  const [channels, setChannels] = useState<{ enabled: string[]; credentials: Record<string, Record<string, string>> }>({
    enabled: [],
    credentials: {},
  });
  const [security, setSecurity] = useState({
    llm_guard_enabled: true,
    alerting_enabled: true,
    proactive_security_enabled: false,
    alert_confidence_threshold: "0.35",
    input_block_enabled: true,
    input_block_confidence_threshold: "0.85",
    block_on_flags: "",
    disabled_alert_flags: "",
    input_scanners: {} as Record<string, { enabled: boolean; kwargs: string }>,
    output_scanners: {} as Record<string, { enabled: boolean; kwargs: string }>,
  });

  const applySettings = (payload: SettingsPayload) => {
    setSettings(payload);
    setLlm({
      provider: payload.sections.llm.provider || "openai",
      model: payload.sections.llm.model || "",
      ollama_base_url: payload.sections.llm.ollama_base_url || "",
      custom_base_url: payload.sections.llm.custom_base_url || "",
      custom_api_format: payload.sections.llm.custom_api_format || "openai",
      OPENAI_API_KEY: "",
      ANTHROPIC_API_KEY: "",
      GEMINI_API_KEY: "",
      OPENROUTER_API_KEY: "",
      BEDROCK_API_KEY: "",
      GROQ_API_KEY: "",
      XAI_API_KEY: "",
      MISTRAL_API_KEY: "",
      TOGETHER_API_KEY: "",
      CEREBRAS_API_KEY: "",
      MINIMAX_API_KEY: "",
      XIAOMI_API_KEY: "",
      CUSTOM_LLM_API_KEY: "",
    });
    setSecretReveal({});
    setDailyReports({
      enabled: payload.sections.daily_reports.enabled,
      time: payload.sections.daily_reports.time || "09:00",
      window_hours: payload.sections.daily_reports.window_hours || "24",
    });
    setTelemetry({
      collector_enabled: payload.sections.telemetry.collector_enabled,
      collector_port: payload.sections.telemetry.collector_port || "4318",
      collector_image: payload.sections.telemetry.collector_image || "",
      endpoint: payload.sections.telemetry.endpoint || "",
    });
    setTelegram({
      gateway_enabled: payload.sections.telegram.gateway_enabled,
      bot_token: "",
      alert_chat_id: payload.sections.telegram.alert_chat_id || "",
      admin_chat_ids: toListText(payload.sections.telegram.admin_chat_ids),
      admin_user_ids: toListText(payload.sections.telegram.admin_user_ids),
      allow_unconfigured_admins: payload.sections.telegram.allow_unconfigured_admins,
    });
    setTelegramTokenEdited(false);
    setTelegramTokenEditing(false);
    setChannels({ enabled: payload.sections.channels?.enabled || [], credentials: {} });
    setSecurity({
      llm_guard_enabled: payload.sections.security.llm_guard_enabled,
      alerting_enabled: payload.sections.security.alerting_enabled,
      proactive_security_enabled: payload.sections.security.proactive_security_enabled,
      alert_confidence_threshold: String(payload.sections.security.alert_confidence_threshold ?? 0.35),
      input_block_enabled: payload.sections.security.input_block_enabled,
      input_block_confidence_threshold: String(payload.sections.security.input_block_confidence_threshold ?? 0.85),
      block_on_flags: toListText(payload.sections.security.block_on_flags || []),
      disabled_alert_flags: toListText(payload.sections.security.disabled_alert_flags || []),
      input_scanners: Object.fromEntries(
        Object.entries(payload.sections.security.input_scanners || {}).map(([name, config]) => [
          name,
          {
            enabled: Boolean(config?.enabled),
            kwargs: config?.kwargs && Object.keys(config.kwargs).length ? JSON.stringify(config.kwargs, null, 2) : "",
          },
        ]),
      ),
      output_scanners: Object.fromEntries(
        Object.entries(payload.sections.security.output_scanners || {}).map(([name, config]) => [
          name,
          {
            enabled: Boolean(config?.enabled),
            kwargs: config?.kwargs && Object.keys(config.kwargs).length ? JSON.stringify(config.kwargs, null, 2) : "",
          },
        ]),
      ),
    });
  };

  const loadSettings = async () => {
    const res = await fetch("/api/settings", { cache: "no-store" });
    const payload = (await res.json()) as SettingsPayload;
    if (!res.ok || payload.ok === false) {
      throw new Error(payload.message || "Failed to load Armorer settings.");
    }
    applySettings(payload);
  };

  useEffect(() => {
    void loadInitialUiToken().then((value) => setToken(value));
    void loadSettings().catch((err: unknown) => {
      setError(err instanceof Error ? err.message : "Failed to load Armorer settings.");
    });
    try {
      setPollMs(localStorage.getItem(POLL_MS_KEY) || "1500");
    } catch {
      // Ignore storage errors.
    }
  }, []);

  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get("tab");
    if (requested === "general" || requested === "channels" || requested === "security" || requested === "advanced") {
      setActiveTab(requested);
    }
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(POLL_MS_KEY, pollMs);
    } catch {
      // Ignore storage errors.
    }
  }, [pollMs]);

  const saveFeedback = (name: string) => saving[name] || { loading: false, error: "", success: "" };

  const authenticateOneCli = async () => {
    const apiKey = oneCliApiKey.trim();
    if (!apiKey) {
      setSaving((prev) => ({
        ...prev,
        onecli: { loading: false, error: "Paste your OneCLI API key first.", success: "" },
      }));
      return;
    }
    setSaving((prev) => ({ ...prev, onecli: { loading: true, error: "", success: "" } }));
    try {
      const res = await authorizedFetch(
        "/api/settings/onecli",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ api_key: apiKey }),
        },
        {
          token,
          onTokenChange: (value) => setToken(value),
        },
      );
      const payload = (await res.json()) as Partial<SettingsPayload> & { ok?: boolean; message?: string };
      if (!res.ok || payload.ok === false) throw new Error(payload.message || "OneCLI authentication failed.");
      setOneCliApiKey("");
      await loadSettings();
      setSaving((prev) => ({
        ...prev,
        onecli: {
          loading: false,
          error: "",
          success: payload.message || "OneCLI authenticated.",
        },
      }));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "OneCLI authentication failed.";
      setSaving((prev) => ({ ...prev, onecli: { loading: false, error: message, success: "" } }));
    }
  };

  const scannerStats = useMemo(() => {
    const summarize = (scannerMap: Record<string, { enabled: boolean; kwargs: string }>) => {
      const entries = Object.entries(scannerMap || {});
      const enabled = entries.filter(([, config]) => config.enabled).length;
      const customized = entries.filter(([, config]) => config.kwargs.trim()).length;
      return { total: entries.length, enabled, customized };
    };
    return {
      input: summarize(security.input_scanners),
      output: summarize(security.output_scanners),
    };
  }, [security.input_scanners, security.output_scanners]);

  const telegramSavePayload = () => ({
    restartTelegramGateway: telegramRestartRequired,
    telegram: {
      gateway_enabled: telegram.gateway_enabled,
      alert_chat_id: telegram.alert_chat_id,
      admin_chat_ids: parseListText(telegram.admin_chat_ids),
      admin_user_ids: parseListText(telegram.admin_user_ids),
      allow_unconfigured_admins: telegram.allow_unconfigured_admins,
      ...(telegram.bot_token.trim() ? { bot_token: telegram.bot_token } : {}),
    },
  });
  const channelsSavePayload = () => ({ channels });

  const saveSection = async (name: string, body: Record<string, unknown>) => {
    setSaving((prev) => ({ ...prev, [name]: { loading: true, error: "", success: "" } }));
    try {
      const res = await authorizedFetch(
        "/api/settings",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        {
          token,
          onTokenChange: (value) => setToken(value),
        },
      );
      const payload = (await res.json()) as SettingsPayload;
      if (!res.ok || payload.ok === false) {
        throw new Error(payload.message || "Failed to save settings.");
      }
      applySettings(payload);
      setSaving((prev) => ({
        ...prev,
        [name]: {
          loading: false,
          error: "",
          success: payload.message || "Saved.",
        },
      }));
      return payload;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to save settings.";
      setSaving((prev) => ({
        ...prev,
        [name]: {
          loading: false,
          error: message,
          success: "",
        },
      }));
      throw new Error(message);
    }
  };

  const saveTelegramSettings = async () => {
    const tokenChanged = telegramTokenEdited && Boolean(telegram.bot_token.trim());
    if (telegramRestartRequired) {
      setTelegramRestartFlow({
        open: true,
        phase: "working",
        message: "Verifying the bot, saving the new Telegram setup, and restarting the gateway.",
        tokenChanged,
      });
    }
    try {
      const payload = await saveSection("telegram", telegramSavePayload());
      if (telegramRestartRequired) {
        setTelegramRestartFlow({
          open: true,
          phase: "success",
          message: payload.message || "Telegram settings were applied successfully.",
          tokenChanged,
        });
      }
    } catch (err: unknown) {
      if (telegramRestartRequired) {
        setTelegramRestartFlow({
          open: true,
          phase: "error",
          message: err instanceof Error ? err.message : "Telegram setup could not be completed.",
          tokenChanged,
        });
      }
    }
  };

  const syncTelegramSetup = async () => {
    setSaving((prev) => ({ ...prev, telegramSync: { loading: true, error: "", success: "" } }));
    try {
      const res = await authorizedFetch(
        "/api/settings/telegram/sync",
        {
          method: "POST",
        },
        {
          token,
          onTokenChange: (value) => setToken(value),
        },
      );
      const payload = (await res.json()) as SettingsPayload;
      if (!res.ok || payload.ok === false) {
        throw new Error(payload.message || "Could not sync Telegram setup.");
      }
      applySettings(payload);
      setSaving((prev) => ({
        ...prev,
        telegramSync: {
          loading: false,
          error: "",
          success: payload.message || "Telegram state refreshed.",
        },
      }));
    } catch (err: unknown) {
      setSaving((prev) => ({
        ...prev,
        telegramSync: {
          loading: false,
          error: err instanceof Error ? err.message : "Could not sync Telegram setup.",
          success: "",
        },
      }));
    }
  };

  const syncTelegramCommands = async () => {
    setSaving((prev) => ({ ...prev, telegramCommands: { loading: true, error: "", success: "" } }));
    try {
      const res = await authorizedFetch(
        "/api/settings/telegram/commands/sync",
        { method: "POST" },
        {
          token,
          onTokenChange: (value) => setToken(value),
        },
      );
      const payload = (await res.json()) as SettingsPayload;
      if (!res.ok || payload.ok === false) {
        throw new Error(payload.message || "Failed to sync Telegram command shortcuts.");
      }
      applySettings(payload);
      setSaving((prev) => ({
        ...prev,
        telegramCommands: {
          loading: false,
          error: "",
          success: payload.message || "Telegram command shortcuts synced.",
        },
      }));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to sync Telegram command shortcuts.";
      setSaving((prev) => ({
        ...prev,
        telegramCommands: {
          loading: false,
          error: message,
          success: "",
        },
      }));
    }
  };

  const startChannelPairing = async (channel: string) => {
    setSaving((prev) => ({ ...prev, [`pair-${channel}`]: { loading: true, error: "", success: "" } }));
    try {
      const res = await authorizedFetch(
        "/api/settings/channels/pair",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ channel, channels }),
        },
        { token, onTokenChange: (value) => setToken(value) },
      );
      const payload = await res.json();
      if (!res.ok || payload.ok === false) throw new Error(payload.message || "Could not start pairing.");
      await loadSettings();
      setSaving((prev) => ({
        ...prev,
        [`pair-${channel}`]: { loading: false, error: "", success: payload.message || "Pairing started." },
      }));
    } catch (err: unknown) {
      setSaving((prev) => ({
        ...prev,
        [`pair-${channel}`]: { loading: false, error: err instanceof Error ? err.message : "Could not start pairing.", success: "" },
      }));
    }
  };

  const syncChannelPairings = async (quiet = false) => {
    if (!quiet) setSaving((prev) => ({ ...prev, channelsSync: { loading: true, error: "", success: "" } }));
    try {
      const res = await authorizedFetch(
        "/api/settings/channels/sync",
        { method: "POST" },
        { token, onTokenChange: (value) => setToken(value) },
      );
      const payload = (await res.json()) as SettingsPayload;
      if (!res.ok || payload.ok === false || payload.sync?.ok === false) {
        throw new Error(payload.sync?.message || payload.message || "Could not check channel messages.");
      }
      applySettings(payload);
      if (!quiet || payload.sync?.consumed?.length) {
        setSaving((prev) => ({
          ...prev,
          channelsSync: { loading: false, error: "", success: payload.sync?.message || "Channel messages checked." },
        }));
      }
    } catch (err: unknown) {
      if (!quiet) {
        setSaving((prev) => ({
          ...prev,
          channelsSync: { loading: false, error: err instanceof Error ? err.message : "Could not check channel messages.", success: "" },
        }));
      }
    }
  };

  const revealSecret = async (key: string, setter: (value: string) => void) => {
    const state = secretReveal[key];
    if (state?.visible) {
      setSecretReveal((prev) => ({ ...prev, [key]: { ...prev[key], visible: false, error: "" } }));
      return;
    }
    if (state && !state.loading && !state.error) {
      setSecretReveal((prev) => ({ ...prev, [key]: { ...prev[key], visible: true } }));
      return;
    }
    setSecretReveal((prev) => ({ ...prev, [key]: { visible: false, loading: true, error: "" } }));
    try {
      const res = await authorizedFetch(`/api/settings/secret?key=${encodeURIComponent(key)}`, undefined, {
        token,
        onTokenChange: (value) => setToken(value),
      });
      const payload = (await res.json()) as { ok: boolean; value?: string; message?: string };
      if (!res.ok || payload.ok === false) {
        throw new Error(payload.message || `Failed to reveal ${key}.`);
      }
      setter(String(payload.value || ""));
      setSecretReveal((prev) => ({ ...prev, [key]: { visible: true, loading: false, error: "" } }));
    } catch (err: unknown) {
      setSecretReveal((prev) => ({
        ...prev,
        [key]: {
          visible: false,
          loading: false,
          error: err instanceof Error ? err.message : `Failed to reveal ${key}.`,
        },
      }));
    }
  };

  const providerChoices = useMemo(() => {
    const discovered = Object.keys(settings?.sections.llm.provider_model_choices || {});
    return Array.from(new Set(discovered.filter(Boolean))).sort();
  }, [settings?.sections.llm.provider_model_choices]);
  const activeProviderChoices = settings?.sections.llm.provider_model_choices?.[llm.provider] || [];
  const activeProviderDefaultModel = settings?.sections.llm.provider_default_models?.[llm.provider] || "";
  const modelChoices = useMemo(
    () => Array.from(new Set([...activeProviderChoices, activeProviderDefaultModel, llm.model].filter(Boolean))),
    [activeProviderChoices, activeProviderDefaultModel, llm.model],
  );
  const activeCredentialKey = PROVIDER_KEY_MAP[llm.provider] ?? null;
  const activeCredentialPresent = activeCredentialKey ? Boolean(settings?.sections.llm.credentials[activeCredentialKey]) : true;
  const llmWarning = activeCredentialKey && !activeCredentialPresent;
  const telegramTokenConfigured = Boolean(settings?.sections.telegram.bot_token_configured || telegram.bot_token.trim());
  const telegramTokenLocked = Boolean(settings?.sections.telegram.bot_token_configured) && !telegramTokenEditing && !telegramTokenEdited;
  const telegramIdentityConfigured = Boolean(
    settings?.sections.telegram.alert_chat_id ||
      settings?.sections.telegram.admin_chat_ids.length ||
      settings?.sections.telegram.admin_user_ids.length ||
      telegram.alert_chat_id.trim() ||
      telegram.admin_chat_ids.trim() ||
      telegram.admin_user_ids.trim(),
  );
  const telegramWaitingForFirstMessage = telegram.gateway_enabled && telegramTokenConfigured && !telegramIdentityConfigured;
  const telegramRestartRequired =
    (telegramTokenEdited && Boolean(telegram.bot_token.trim())) ||
    (settings ? telegram.gateway_enabled !== settings.sections.telegram.gateway_enabled : false);
  const tailscaleSection = settings?.sections.tailscale || null;
  const oneCli = settings?.onecli;

  const serializeScannerConfig = (scanners: Record<string, { enabled: boolean; kwargs: string }>) => {
    const next: Record<string, { enabled: boolean; kwargs: Record<string, unknown> }> = {};
    for (const [name, config] of Object.entries(scanners)) {
      let kwargs: Record<string, unknown> = {};
      const raw = String(config.kwargs || "").trim();
      if (raw) {
        kwargs = JSON.parse(raw) as Record<string, unknown>;
      }
      next[name] = { enabled: Boolean(config.enabled), kwargs };
    }
    return next;
  };

  const tabs = [
    { id: "general" as const, label: "General", hint: "Models and daily ops" },
    { id: "channels" as const, label: "Channels", hint: "External access" },
    { id: "security" as const, label: "Security", hint: "Guardrails and alerts" },
    { id: "advanced" as const, label: "Advanced", hint: "UI overrides and telemetry" },
  ];
  const telegramStepStates = [
    {
      title: "Enable the gateway",
      description: "Turn on Telegram access so Armorer can expose a chat surface.",
      complete: telegram.gateway_enabled,
    },
    {
      title: "Connect your bot",
      description: "Paste the bot token from BotFather so Armorer can authenticate.",
      complete: settings?.sections.telegram.bot_token_configured || Boolean(telegram.bot_token.trim()),
    },
    {
      title: "Send your first Telegram message",
      description: "Message the bot once so Armorer can discover your Telegram user ID and private chat ID automatically.",
      complete: telegramIdentityConfigured,
    },
  ];

  return (
    <div className="space-y-6">
      <section className="relative overflow-hidden rounded-[28px] border border-zinc-800 bg-[radial-gradient(circle_at_top_left,_rgba(16,185,129,0.18),_transparent_28%),linear-gradient(180deg,rgba(24,24,27,0.92),rgba(9,9,11,0.96))] p-7 shadow-[0_20px_80px_rgba(0,0,0,0.35)]">
        <div className="absolute right-0 top-0 h-44 w-44 rounded-full bg-emerald-500/10 blur-3xl" />
        <div className="relative flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
          <div className="max-w-2xl">
            <div className="inline-flex items-center gap-2 rounded-full border border-emerald-500/20 bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-200">
              <Sparkles className="h-3.5 w-3.5" />
              Settings control plane
            </div>
            <h1 className="mt-4 text-3xl font-semibold tracking-tight text-zinc-50 sm:text-4xl">Tune Armorer without touching raw config files.</h1>
            <p className="mt-3 max-w-xl text-sm leading-7 text-zinc-300">
              Configure providers, channels, and guardrails from guided controls. Riskier browser-level overrides and telemetry live in Advanced.
            </p>
          </div>
          <div className="grid gap-3 sm:grid-cols-3 lg:min-w-[440px]">
            <div className="rounded-2xl border border-white/10 bg-white/5 p-4">
              <div className="text-xs uppercase tracking-[0.2em] text-zinc-500">Provider</div>
              <div className="mt-3 text-xl font-semibold text-zinc-50">{settings?.sections.llm.provider || "Unset"}</div>
            </div>
            <div className="rounded-2xl border border-white/10 bg-white/5 p-4">
              <div className="text-xs uppercase tracking-[0.2em] text-zinc-500">Security</div>
              <div className="mt-3 text-xl font-semibold text-zinc-50">{settings?.sections.security.alerting_enabled ? "Alerting on" : "Alerting off"}</div>
            </div>
            <div className="rounded-2xl border border-white/10 bg-white/5 p-4">
              <div className="text-xs uppercase tracking-[0.2em] text-zinc-500">Channel</div>
              <div className="mt-3 text-xl font-semibold text-zinc-50">{settings?.sections.telegram.gateway_enabled ? "Telegram live" : "No gateway"}</div>
            </div>
          </div>
        </div>
      </section>

      {error && !settings ? <div className="rounded-2xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-200">{error}</div> : null}

      <div className="rounded-[24px] border border-zinc-800/80 bg-zinc-900/40 p-2">
        <div className="grid gap-2 md:grid-cols-4">
          {tabs.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`rounded-2xl px-4 py-3 text-left transition ${
                  active ? "bg-zinc-100 text-zinc-950" : "text-zinc-300 hover:bg-zinc-800/60"
                }`}
              >
                <div className="text-sm font-semibold">{tab.label}</div>
                <div className={`text-xs ${active ? "text-zinc-700" : "text-zinc-500"}`}>{tab.hint}</div>
              </button>
            );
          })}
        </div>
      </div>

      {activeTab === "general" ? (
        <div className="space-y-6">
          <SectionShell icon={Lock} title="OneCLI credential backend" description="Authenticate OneCLI once for Armorer itself. Agents can then use managed tokens without asking users to copy credentials around.">
            <div className="grid gap-5 lg:grid-cols-[0.9fr_1.1fr]">
              <div className="rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-5">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="text-[15px] font-medium text-zinc-100">Armorer secret backend</div>
                    <p className="mt-2 text-sm leading-6 text-zinc-400">
                      The installer adds the OneCLI binary. This step signs OneCLI in locally so Armorer can store secrets and provision agent gateway tokens automatically.
                    </p>
                  </div>
                  <StatusBadge configured={Boolean(oneCli?.authenticated)} />
                </div>
                <div className="mt-5 grid gap-3 sm:grid-cols-2">
                  <div className="rounded-2xl border border-zinc-800 bg-black/20 p-4">
                    <div className="text-xs uppercase tracking-[0.2em] text-zinc-500">CLI</div>
                    <div className="mt-2 text-sm font-medium text-zinc-100">{oneCli?.available ? "Installed" : "Missing"}</div>
                    <div className="mt-1 break-all text-xs text-zinc-500">{oneCli?.command || "onecli"}</div>
                  </div>
                  <div className="rounded-2xl border border-zinc-800 bg-black/20 p-4">
                    <div className="text-xs uppercase tracking-[0.2em] text-zinc-500">Auth</div>
                    <div className="mt-2 text-sm font-medium text-zinc-100">{oneCli?.authenticated ? "Authenticated" : "Needs login"}</div>
                    <div className="mt-1 text-xs text-zinc-500">{settings?.vault_provider || "onecli"} vault provider</div>
                  </div>
                </div>
                {oneCli?.message ? (
                  <div className={`mt-4 rounded-2xl border p-4 text-sm leading-6 ${
                    oneCli.authenticated
                      ? "border-emerald-500/20 bg-emerald-500/10 text-emerald-100"
                      : "border-amber-500/20 bg-amber-500/10 text-amber-100"
                  }`}>
                    {oneCli.message}
                  </div>
                ) : null}
              </div>

              <form
                className="rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-5"
                onSubmit={(event) => {
                  event.preventDefault();
                  void authenticateOneCli();
                }}
              >
                <div className="text-[15px] font-medium text-zinc-100">Authenticate from Armorer</div>
                <p className="mt-2 text-sm leading-6 text-zinc-400">
                  Paste the OneCLI account API key once. Armorer runs <code>onecli auth login --api-key ...</code> on this machine and does not write the key into Armorer config.
                </p>
                <div className="mt-4 grid gap-3 md:grid-cols-[1fr_auto]">
                  <input
                    type="password"
                    className={inputClass()}
                    value={oneCliApiKey}
                    onChange={(event) => setOneCliApiKey(event.target.value)}
                    placeholder="oc_..."
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <button
                    type="submit"
                    disabled={saveFeedback("onecli").loading}
                    className="rounded-2xl bg-emerald-400 px-5 py-3 text-sm font-semibold text-zinc-950 shadow-[0_10px_24px_rgba(16,185,129,0.22)] transition hover:bg-emerald-300 disabled:cursor-not-allowed disabled:bg-zinc-700 disabled:text-zinc-400"
                  >
                    {saveFeedback("onecli").loading ? "Authenticating..." : oneCli?.authenticated ? "Refresh login" : "Authenticate OneCLI"}
                  </button>
                </div>
                <p className="mt-3 text-xs leading-5 text-zinc-500">
                  If you prefer terminal setup, run <code>onecli auth login --api-key oc_...</code>, then refresh Settings.
                </p>
                <SaveFeedback state={saveFeedback("onecli")} />
              </form>
            </div>
          </SectionShell>

          <SectionShell icon={Radar} title="Model setup" description="Pick a provider, choose a model, and manage credentials without exposing them by default.">
            <form
              className="space-y-6"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                void saveSection(
                  "llm",
                  { llm: withNonEmptySecrets({ ...llm }, [...SECRET_KEYS]) },
                );
              }}
            >
              {llmWarning ? (
                <div className="rounded-2xl border border-amber-600/40 bg-amber-500/10 p-4 text-sm text-amber-100">
                  <div className="flex items-start gap-3">
                    <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
                    <div>
                      <div className="font-medium">The active provider is missing a required credential.</div>
                      <div className="mt-1 text-amber-100/80">
                        Armorer is set to <code>{llm.provider}</code>, but <code>{activeCredentialKey}</code> is not configured.
                      </div>
                    </div>
                  </div>
                </div>
              ) : null}

              <div className="grid gap-5 lg:grid-cols-[1.2fr_0.8fr]">
                <Field label="Provider">
                  <select
                    className={inputClass()}
                    value={llm.provider}
                    onChange={(e) => {
                      const provider = e.target.value;
                      const nextChoices = settings?.sections.llm.provider_model_choices?.[provider] || [];
                      const nextDefault = settings?.sections.llm.provider_default_models?.[provider] || "";
                      setLlm((prev) => ({
                        ...prev,
                        provider,
                        model: nextChoices.includes(prev.model) ? prev.model : nextDefault || nextChoices[0] || "",
                      }));
                    }}
                  >
                    {providerChoices.map((provider) => {
                      const providerCredentialKey = PROVIDER_KEY_MAP[provider] ?? null;
                      const credentialReady =
                        provider === "openai-codex"
                          ? settings?.sections.llm.codex_auth_present
                          : providerCredentialKey && settings?.sections.llm.credentials[providerCredentialKey];
                      return (
                        <option key={provider} value={provider}>
                          {credentialReady ? `${provider} - ${provider === "openai-codex" ? "codex auth ready" : "credential stored"}` : provider}
                        </option>
                      );
                    })}
                  </select>
                </Field>

                <Field label="Model">
                  <select
                    className={inputClass()}
                    value={llm.model}
                    onChange={(e) => setLlm((prev) => ({ ...prev, model: e.target.value }))}
                  >
                    <option value="" disabled>
                      Choose a supported Flue model
                    </option>
                    {modelChoices.map((modelId) => (
                      <option key={modelId} value={modelId}>
                        {modelId}
                      </option>
                    ))}
                  </select>
                </Field>

                <div className="rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-5">
                  <div className="text-[15px] font-medium text-zinc-100">Active requirement</div>
                  <div className="mt-2 text-sm leading-6 text-zinc-400">
                    {llm.provider === "openai-codex" ? (
                      settings?.sections.llm.codex_auth_present ? (
                        "Codex is using your local Codex login from ~/.codex/auth.json."
                      ) : (
                        "Codex uses your local Codex login. Run `codex login` so ~/.codex/auth.json is available."
                      )
                    ) : activeCredentialKey ? (
                      <>
                        This provider expects <code>{activeCredentialKey}</code>.
                      </>
                    ) : (
                      "This provider does not require a stored API key."
                    )}
                  </div>
                </div>
              </div>

              {activeCredentialKey ? (
                <div className="grid gap-4 xl:grid-cols-2">
                  <SecretField
                    label={activeCredentialKey}
                    configured={Boolean(settings?.sections.llm.credentials[activeCredentialKey])}
                    value={llm[activeCredentialKey] || ""}
                    visible={Boolean(secretReveal[activeCredentialKey]?.visible)}
                    loading={Boolean(secretReveal[activeCredentialKey]?.loading)}
                    error={secretReveal[activeCredentialKey]?.error || ""}
                    onChange={(value) => setLlm((prev) => ({ ...prev, [activeCredentialKey]: value }))}
                    onReveal={() =>
                      revealSecret(activeCredentialKey, (value) =>
                        setLlm((prev) => ({ ...prev, [activeCredentialKey]: value })),
                      )
                    }
                  />
                </div>
              ) : null}

              <SaveBar state={saveFeedback("llm")} label="Save model settings" />
            </form>
          </SectionShell>

          <SectionShell icon={Sparkles} title="Daily reports" description="Keep routine reporting simple with a clean schedule instead of editing raw timing config.">
            <form
              className="space-y-5"
              onSubmit={(e) => {
                e.preventDefault();
                void saveSection("daily", { daily_reports: dailyReports });
              }}
            >
              <ToggleRow
                title="Daily summaries"
                description="Send a scheduled operational digest without manual prompting."
                checked={dailyReports.enabled}
                onChange={(enabled) => setDailyReports((prev) => ({ ...prev, enabled }))}
              />
              <div className="grid gap-4 md:grid-cols-2">
                <Field label="Send time">
                  <input
                    type="time"
                    className={inputClass()}
                    value={dailyReports.time}
                    onChange={(e) => setDailyReports((prev) => ({ ...prev, time: e.target.value }))}
                  />
                </Field>
                <Field label="Lookback window">
                  <div className="relative">
                    <input
                      type="number"
                      min="1"
                      className={`${inputClass()} pr-16`}
                      value={dailyReports.window_hours}
                      onChange={(e) => setDailyReports((prev) => ({ ...prev, window_hours: e.target.value }))}
                    />
                    <span className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-sm text-zinc-500">hours</span>
                  </div>
                </Field>
              </div>
              <SaveBar state={saveFeedback("daily")} label="Save report schedule" />
            </form>
          </SectionShell>
        </div>
      ) : null}

      {activeTab === "channels" ? (
        <div className="space-y-6">
          {tailscaleSection?.visible ? (
            <SectionShell
              id="tailscale-settings"
              icon={ChevronRight}
              title="Remote via Tailscale"
              description="Remote OpenClaw dashboards use Tailscale so the browser gets a secure context without exposing the dashboard publicly."
            >
              <div className="space-y-5">
                <div className="rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="text-[15px] font-medium text-zinc-100">Private remote access</div>
                      <div className="mt-2 text-sm leading-6 text-zinc-400">
                        Accessible from any of your tailnet devices. Private access, not public internet exposure.
                      </div>
                    </div>
                    <span className={`rounded-full px-3 py-1 text-xs font-medium ${tailscaleSection.configured ? "bg-emerald-500/15 text-emerald-200" : "bg-amber-500/10 text-amber-100"}`}>
                      {tailscaleSection.configured ? "Configured" : "Needs setup"}
                    </span>
                  </div>
                  <div className="mt-4 grid gap-3 md:grid-cols-2">
                    <div className="rounded-2xl border border-zinc-800/80 bg-zinc-900/60 p-4">
                      <div className="text-[11px] uppercase tracking-[0.2em] text-zinc-500">This machine</div>
                      <div className="mt-3 text-sm text-zinc-300">
                        {tailscaleSection.local_available
                          ? tailscaleSection.local_logged_in
                            ? "Signed in to Tailscale"
                            : "Tailscale installed, sign-in needed"
                          : "Tailscale not installed"}
                      </div>
                    </div>
                    <div className="rounded-2xl border border-zinc-800/80 bg-zinc-900/60 p-4">
                      <div className="text-[11px] uppercase tracking-[0.2em] text-zinc-500">Remote OpenClaw host</div>
                      <div className="mt-3 text-sm text-zinc-300">
                        {tailscaleSection.remote_magicdns_name || "MagicDNS name not detected yet"}
                      </div>
                    </div>
                  </div>
                  {tailscaleSection.tailnet_name ? (
                    <div className="mt-4 text-xs text-zinc-500">Tailnet: {tailscaleSection.tailnet_name}</div>
                  ) : null}
                  {!tailscaleSection.serve_enabled && tailscaleSection.serve_enable_url ? (
                    <div className="mt-4">
                      <a
                        href={tailscaleSection.serve_enable_url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center rounded-full border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-100 hover:bg-amber-500/15"
                      >
                        Enable Tailscale Serve
                      </a>
                    </div>
                  ) : null}
                  <div className="mt-4 rounded-2xl border border-amber-500/20 bg-amber-500/10 p-4 text-sm text-amber-100">
                    This makes the OpenClaw dashboard reachable from other devices on your tailnet. Only use this if you trust your tailnet membership.
                  </div>
                  {tailscaleSection.last_check_error ? (
                    <div className="mt-4 rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 text-sm text-zinc-300">
                      {tailscaleSection.last_check_error}
                    </div>
                  ) : null}
                </div>
              </div>
            </SectionShell>
          ) : null}

          <SectionShell icon={ChevronRight} title="Channel adapters" description="Armorer-native channel registry with the same channel set NanoClaw exposes: Telegram, Slack, Discord, WhatsApp, Signal, iMessage, and Teams.">
            <form
              className="space-y-5"
              onSubmit={(e) => {
                e.preventDefault();
                void saveSection("channels", channelsSavePayload());
              }}
            >
              <div className="grid gap-4 xl:grid-cols-2">
                {(settings?.sections.channels?.catalog || []).map((channel) => {
                  const implemented = channel.implemented !== false && channel.key === "telegram";
                  const selected = channels.enabled.includes(channel.key);
                  const pairState = saveFeedback(`pair-${channel.key}`);
                  return (
                    <div key={channel.key} className={`rounded-3xl border p-5 ${implemented ? "border-zinc-800/80 bg-zinc-950/55" : "border-zinc-800/60 bg-zinc-950/35 opacity-75"}`}>
                      <div className="flex items-start justify-between gap-4">
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <div className="text-[15px] font-medium text-zinc-100">{channel.name}</div>
                            <span className="rounded-full bg-zinc-800 px-2.5 py-1 text-[11px] font-medium text-zinc-300">{channel.setupMode}</span>
                            {!implemented ? <span className="rounded-full border border-amber-400/30 bg-amber-400/10 px-2.5 py-1 text-[11px] font-semibold text-amber-100">Coming soon</span> : null}
                            {channel.supportsThreads ? <span className="rounded-full bg-cyan-500/10 px-2.5 py-1 text-[11px] font-medium text-cyan-200">threads</span> : null}
                          </div>
                          <p className="mt-2 text-sm leading-6 text-zinc-400">{channel.description}</p>
                          {!implemented ? (
                            <p className="mt-2 text-sm leading-6 text-amber-100/80">
                              This adapter is visible for NanoClaw parity, but it is locked until Armorer has an end-to-end runtime for it.
                            </p>
                          ) : null}
                        </div>
                        <input
                          type="checkbox"
                          checked={selected}
                          onChange={(event) =>
                            setChannels((prev) => ({
                              ...prev,
                              enabled: event.target.checked
                                ? [...new Set([...prev.enabled, channel.key])]
                                : prev.enabled.filter((item) => item !== channel.key),
                            }))
                          }
                          disabled={!implemented}
                          className="mt-1 h-5 w-5 accent-emerald-500 disabled:cursor-not-allowed disabled:opacity-40"
                          aria-label={`Enable ${channel.name}`}
                        />
                      </div>

                      <div className="mt-4 flex flex-wrap gap-2 text-xs">
                        <span className={`rounded-full px-3 py-1 font-medium ${channel.configured ? "bg-emerald-500/15 text-emerald-200" : "bg-amber-500/10 text-amber-100"}`}>
                          {channel.configured ? "Credentials ready" : channel.credentials.length ? "Needs credentials" : "Native adapter"}
                        </span>
                        <span className={`rounded-full px-3 py-1 font-medium ${channel.paired ? "bg-emerald-500/15 text-emerald-200" : "bg-zinc-800 text-zinc-300"}`}>
                          {channel.paired ? "Destination paired" : "No destination"}
                        </span>
                      </div>

                      {selected && implemented && channel.credentials.length ? (
                        <div className="mt-4 grid gap-3">
                          {channel.credentials.map((field) => (
                            <Field key={field.secretKey} label={`${field.label}${field.required ? "" : " (optional)"}`}>
                              <input
                                className={inputClass()}
                                value={channels.credentials[channel.key]?.[field.key] || ""}
                                placeholder={channel.credential_status[field.secretKey] ? "Already configured" : field.label}
                                onChange={(event) =>
                                  setChannels((prev) => ({
                                    ...prev,
                                    credentials: {
                                      ...prev.credentials,
                                      [channel.key]: {
                                        ...(prev.credentials[channel.key] || {}),
                                        [field.key]: event.target.value,
                                      },
                                    },
                                  }))
                                }
                              />
                            </Field>
                          ))}
                        </div>
                      ) : null}

                      {selected && implemented && channel.pairable ? (
                        <div className="mt-4 rounded-2xl border border-zinc-800/80 bg-zinc-900/60 p-4">
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <div>
                              <div className="text-sm font-medium text-zinc-100">Pairing</div>
                              {channel.active_pairing?.code ? (
                                <div className="mt-3">
                                  <div className="text-xs uppercase tracking-[0.2em] text-zinc-500">Send This Code</div>
                                  <div className="mt-2 inline-flex rounded-lg border border-emerald-400/40 bg-emerald-400/10 px-4 py-2 font-mono text-2xl font-semibold tracking-[0.22em] text-emerald-100">
                                    {channel.active_pairing.code}
                                  </div>
                                  <div className="mt-2 text-sm text-zinc-400">
                                    {channel.pairingInstructions || "Send it to the channel adapter. Armorer listens for the message automatically."}
                                  </div>
                                </div>
                              ) : (
                                <div className="mt-1 text-sm text-zinc-400">
                                  {channel.pairingInstructions || "Create a one-time pairing code for the channel runtime."}
                                </div>
                              )}
                            </div>
                            <button
                              type="button"
                              onClick={() => void startChannelPairing(channel.key)}
                              disabled={pairState.loading}
                              className="rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-100 hover:border-emerald-500/50 disabled:opacity-50"
                            >
                              {pairState.loading ? "Starting..." : "Start pairing"}
                            </button>
                          </div>
                          {pairState.success ? <div className="mt-3 text-sm text-emerald-200">{pairState.success}</div> : null}
                          {pairState.error ? <div className="mt-3 text-sm text-rose-200">{pairState.error}</div> : null}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => void syncChannelPairings()}
                  disabled={saveFeedback("channelsSync").loading}
                  className="rounded-full border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-100 hover:border-emerald-500/50 disabled:opacity-50"
                >
                  {saveFeedback("channelsSync").loading ? "Checking messages..." : "Check channel messages"}
                </button>
                {saveFeedback("channelsSync").success ? <span className="text-sm text-emerald-200">{saveFeedback("channelsSync").success}</span> : null}
                {saveFeedback("channelsSync").error ? <span className="text-sm text-rose-200">{saveFeedback("channelsSync").error}</span> : null}
              </div>
              <SaveBar state={saveFeedback("channels")} label="Save channel adapters" />
            </form>
          </SectionShell>

          <SectionShell icon={ChevronRight} title="Telegram access" description="Start with a simple personal bot setup, then open advanced routing only if you need it.">
            <form
              className="space-y-5"
              onSubmit={(e) => {
                e.preventDefault();
                if (telegramRestartRequired) {
                  setTelegramRestartFlow({
                    open: true,
                    phase: "confirm",
                    message: "",
                    tokenChanged: telegramTokenEdited && Boolean(telegram.bot_token.trim()),
                  });
                  return;
                }
                void saveTelegramSettings();
              }}
            >
            <div className="rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-5">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-[15px] font-medium text-zinc-100">Telegram setup checklist</div>
                  <div className="mt-1 text-sm leading-6 text-zinc-400">Work top to bottom. The default path is just gateway plus bot token. Alert routing and extra admins are optional advanced controls.</div>
                </div>
                <span className="rounded-full bg-zinc-800 px-3 py-1 text-xs font-medium text-zinc-200">
                  {telegramStepStates.filter((step) => step.complete).length}/{telegramStepStates.length} complete
                </span>
              </div>
              <div className="mt-4 grid gap-3 lg:grid-cols-3">
                {telegramStepStates.map((step, index) => (
                  <div
                    key={step.title}
                    className={`rounded-2xl border p-4 ${
                      step.complete
                        ? "border-emerald-500/30 bg-emerald-500/10"
                        : "border-zinc-800/80 bg-zinc-900/60"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[11px] uppercase tracking-[0.2em] text-zinc-500">Step {index + 1}</span>
                      {step.complete ? <CheckCircle2 className="h-4 w-4 text-emerald-300" /> : <span className="h-2.5 w-2.5 rounded-full bg-amber-400" />}
                    </div>
                    <div className="mt-3 text-[15px] font-medium text-zinc-100">{step.title}</div>
                    <div className="mt-2 text-sm leading-6 text-zinc-400">{step.description}</div>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-5">
              <div className="text-[15px] font-medium text-zinc-100">Quick path</div>
              <div className="mt-2 text-sm leading-6 text-zinc-400">
                1. Turn on the gateway. 2. Paste your BotFather token. 3. Save. Open advanced routing only if you want dedicated alert delivery or extra admins.
              </div>
            </div>

            <div className="rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-5">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-[15px] font-medium text-zinc-100">Step-by-step setup guide</div>
                  <div className="mt-1 text-sm leading-6 text-zinc-400">
                    Open only the part you need. This keeps setup approachable for first-time users.
                  </div>
                </div>
              </div>
              <div className="mt-4 space-y-3">
                <details className="rounded-2xl border border-zinc-800/80 bg-zinc-900/60 p-4">
                  <summary className="cursor-pointer list-none text-sm font-medium text-zinc-100">
                    1. Create a Telegram bot with BotFather
                  </summary>
                  <div className="mt-3 space-y-2 text-sm leading-6 text-zinc-400">
                    <p>Open Telegram and search for <code>@BotFather</code>.</p>
                    <p>Send <code>/newbot</code> and follow the prompts for a bot name and username.</p>
                    <p>BotFather will return a token that looks like <code>123456:ABC-DEF...</code>. Paste that into <code>TELEGRAM_BOT_TOKEN</code> below.</p>
                  </div>
                </details>

                <details className="rounded-2xl border border-zinc-800/80 bg-zinc-900/60 p-4">
                  <summary className="cursor-pointer list-none text-sm font-medium text-zinc-100">
                    2. Start a private chat with your bot
                  </summary>
                  <div className="mt-3 space-y-2 text-sm leading-6 text-zinc-400">
                    <p>Open your new bot in Telegram and send it a message from the personal account you want to use.</p>
                    <p>This keeps the initial setup focused on one person and one conversation instead of asking for admin routing upfront.</p>
                  </div>
                </details>

                <details className="rounded-2xl border border-zinc-800/80 bg-zinc-900/60 p-4">
                  <summary className="cursor-pointer list-none text-sm font-medium text-zinc-100">
                    3. Optional advanced access and alert routing
                  </summary>
                  <div className="mt-3 space-y-2 text-sm leading-6 text-zinc-400">
                    <p>Use advanced routing only if you want a dedicated alert destination, group/channel delivery, or extra admin identities.</p>
                    <p><code>Alert chat ID</code> is optional and is mainly useful when proactive monitoring should send alerts to a specific destination.</p>
                    <p><code>Admin chat IDs</code> and <code>Admin user IDs</code> are advanced allowlist overrides for shared or multi-admin setups.</p>
                  </div>
                </details>

                <details className="rounded-2xl border border-zinc-800/80 bg-zinc-900/60 p-4">
                  <summary className="cursor-pointer list-none text-sm font-medium text-zinc-100">
                    4. Save and verify
                  </summary>
                  <div className="mt-3 space-y-2 text-sm leading-6 text-zinc-400">
                    <p>Turn on <code>Telegram gateway</code>, paste the token, then click <code>Save Telegram settings</code>.</p>
                    <p>If you later want proactive alerts or multi-admin access, open the advanced routing section and add the relevant IDs there.</p>
                  </div>
                </details>
              </div>
            </div>

            <div className="grid gap-4 lg:grid-cols-1">
              <ToggleRow
                title="Telegram gateway"
                description="Expose Armorer through Telegram for remote prompts and agent control."
                checked={telegram.gateway_enabled}
                onChange={(gateway_enabled) => setTelegram((prev) => ({ ...prev, gateway_enabled }))}
              />
            </div>

            <div className="rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-5">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <div className="text-[15px] font-medium text-zinc-100">Step 1: Add your bot token</div>
                  <div className="mt-2 text-sm leading-6 text-zinc-400">
                    Paste the BotFather token here, then save. If you change the token or gateway state, Armorer will ask for confirmation and restart the Telegram gateway so the change takes effect immediately.
                  </div>
                </div>
                <StatusBadge configured={settings?.sections.telegram.bot_token_configured || false} />
              </div>
              <div className="mt-4">
                {settings?.sections.telegram.bot_handle ? (
                  <div className="mb-4 rounded-2xl border border-emerald-500/20 bg-emerald-500/10 px-4 py-3">
                    <div className="text-[11px] uppercase tracking-[0.2em] text-emerald-200/80">Connected bot</div>
                    <div className="mt-2 text-sm font-medium text-emerald-50">{settings.sections.telegram.bot_handle}</div>
                    {settings.sections.telegram.bot_name ? (
                      <div className="mt-1 text-xs leading-6 text-emerald-100/70">{settings.sections.telegram.bot_name}</div>
                    ) : null}
                  </div>
                ) : null}
                {telegramTokenLocked ? (
                  <div className="rounded-2xl border border-zinc-800 bg-zinc-950/80 px-4 py-3 text-sm text-zinc-300">
                    ••••••••••••••••
                  </div>
                ) : (
                  <input
                    type={secretReveal.TELEGRAM_BOT_TOKEN?.visible ? "text" : "password"}
                    className={inputClass()}
                    value={telegram.bot_token}
                    placeholder={(settings?.sections.telegram.bot_token_configured || false) ? "••••••••••••••••" : "123456:ABC-DEF..."}
                    onChange={(e) => {
                      setTelegramTokenEdited(true);
                      setTelegram((prev) => ({ ...prev, bot_token: e.target.value }));
                    }}
                  />
                )}
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-3 text-xs">
                {telegramTokenLocked ? (
                  <button
                    type="button"
                    className="rounded-full border border-zinc-700 px-3 py-1.5 text-zinc-300 hover:bg-zinc-800"
                    onClick={() => {
                      setTelegramTokenEditing(true);
                      setTelegramTokenEdited(false);
                      setTelegram((prev) => ({ ...prev, bot_token: "" }));
                      setSecretReveal((prev) => ({
                        ...prev,
                        TELEGRAM_BOT_TOKEN: { visible: false, loading: false, error: "" },
                      }));
                    }}
                  >
                    Change token
                  </button>
                ) : null}
                {!telegramTokenLocked && settings?.sections.telegram.bot_token_configured ? (
                  <button
                    type="button"
                    className="rounded-full border border-zinc-700 px-3 py-1.5 text-zinc-300 hover:bg-zinc-800"
                    onClick={() => {
                      setTelegramTokenEditing(false);
                      setTelegramTokenEdited(false);
                      setTelegram((prev) => ({ ...prev, bot_token: "" }));
                      setSecretReveal((prev) => ({
                        ...prev,
                        TELEGRAM_BOT_TOKEN: { visible: false, loading: false, error: "" },
                      }));
                    }}
                  >
                    Keep current token
                  </button>
                ) : null}
                <button
                  type="button"
                  className="rounded-full border border-zinc-700 px-3 py-1.5 text-zinc-300 hover:bg-zinc-800"
                  onClick={() => {
                    setTelegramTokenEdited(false);
                    setTelegramTokenEditing(true);
                    void revealSecret("TELEGRAM_BOT_TOKEN", (value) => {
                      setTelegramTokenEdited(false);
                      setTelegramTokenEditing(true);
                      setTelegram((prev) => ({ ...prev, bot_token: value }));
                    });
                  }}
                >
                  {secretReveal.TELEGRAM_BOT_TOKEN?.visible ? "Hide token" : "Reveal saved token"}
                </button>
                <span className="text-zinc-500">
                  {saveFeedback("telegram").loading
                    ? "Saving Telegram settings..."
                    : telegramTokenLocked
                      ? "Configured"
                      : settings?.sections.telegram.bot_token_configured || telegram.bot_token.trim()
                      ? telegramRestartRequired
                        ? "Save to apply and restart"
                        : "Configured"
                      : "Waiting for token"}
                </span>
              </div>
            </div>

            <div className="rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-5">
              <div className="text-[15px] font-medium text-zinc-100">How Armorer gets your Telegram user ID</div>
              <div className="mt-2 space-y-2 text-sm leading-6 text-zinc-400">
                <p>After the token is saved, open your bot in Telegram and send it a message from the account you want to use.</p>
                <p>Armorer can then read the recent bot updates and auto-discover your <code>from.id</code> and private <code>chat.id</code> from Telegram.</p>
                <p>If no recent updates are available yet, the advanced routing section is still there as a fallback for manual IDs.</p>
              </div>
            </div>

            <div className="rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-5">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <div className="text-[15px] font-medium text-zinc-100">Telegram command shortcuts</div>
                  <div className="mt-2 text-sm leading-6 text-zinc-400">
                    Sync native Telegram menu commands so the bot shows shortcuts like BotFather-managed commands.
                  </div>
                  <div className="mt-3 space-y-1 text-sm text-zinc-300">
                    {(settings?.sections.telegram.shortcut_commands || []).map((item) => (
                      <div key={item.command}>
                        <code>/{item.command}</code> {item.description}
                      </div>
                    ))}
                  </div>
                </div>
                <div className="min-w-56">
                  <div className={`text-sm ${settings?.sections.telegram.shortcuts_synced ? "text-emerald-300" : "text-amber-200"}`}>
                    {settings?.sections.telegram.shortcuts_synced ? "Shortcuts synced" : "Shortcuts not synced yet"}
                  </div>
                  {settings?.sections.telegram.shortcuts_error ? (
                    <div className="mt-2 text-sm text-rose-300">{settings.sections.telegram.shortcuts_error}</div>
                  ) : null}
                  <div className="mt-4 flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() => void syncTelegramCommands()}
                      disabled={!settings?.sections.telegram.bot_token_configured || saveFeedback("telegramCommands").loading}
                      className="rounded-full border border-zinc-700 px-4 py-2 text-sm font-medium text-zinc-100 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {saveFeedback("telegramCommands").loading ? "Syncing..." : "Sync command shortcuts"}
                    </button>
                    {saveFeedback("telegramCommands").success ? (
                      <span className="text-sm text-emerald-200">{saveFeedback("telegramCommands").success}</span>
                    ) : null}
                    {saveFeedback("telegramCommands").error ? (
                      <span className="text-sm text-rose-200">{saveFeedback("telegramCommands").error}</span>
                    ) : null}
                  </div>
                </div>
              </div>
            </div>

            {telegramWaitingForFirstMessage ? (
              <div className="rounded-3xl border border-amber-600/40 bg-amber-500/10 p-5">
                <div className="flex items-start gap-3">
                  <span className="mt-1 inline-flex h-2.5 w-2.5 animate-pulse rounded-full bg-amber-300" />
                  <div>
                    <div className="text-[15px] font-medium text-amber-100">Waiting for your first Telegram message</div>
                    <div className="mt-2 text-sm leading-6 text-amber-100/80">
                      Your bot token is saved. Open the bot in Telegram and send it a message from your account. Once Armorer sees that update, it can discover your user ID and private chat automatically.
                    </div>
                    <div className="mt-4 flex flex-wrap items-center gap-3">
                      <button
                        type="button"
                        onClick={() => void syncTelegramSetup()}
                        disabled={saveFeedback("telegramSync").loading}
                        className="rounded-full bg-amber-200 px-4 py-2 text-sm font-medium text-zinc-950 hover:bg-amber-100 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {saveFeedback("telegramSync").loading ? "Checking..." : "Sync now"}
                      </button>
                      {saveFeedback("telegramSync").success ? (
                        <span className="text-sm text-emerald-200">{saveFeedback("telegramSync").success}</span>
                      ) : null}
                      {saveFeedback("telegramSync").error ? (
                        <span className="text-sm text-rose-200">{saveFeedback("telegramSync").error}</span>
                      ) : null}
                    </div>
                  </div>
                </div>
              </div>
            ) : null}

            <details className="rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-5">
              <summary className="cursor-pointer list-none text-[15px] font-medium text-zinc-100">
                Advanced access and alert routing
              </summary>
              <div className="mt-2 text-sm leading-6 text-zinc-400">
                Use this only if you want dedicated Telegram alert delivery, group or channel routing, or multiple admins.
              </div>
              <div className="mt-5 space-y-5">
                <ToggleRow
                  title="Allow unconfigured admins"
                  description="Temporary fallback mode before you finish locking down explicit admin IDs."
                  checked={telegram.allow_unconfigured_admins}
                  onChange={(allow_unconfigured_admins) => setTelegram((prev) => ({ ...prev, allow_unconfigured_admins }))}
                />

                <div className="grid gap-4 md:grid-cols-2">
                  <Field label="Alert chat ID" hint="Optional dedicated destination for proactive security alerts.">
                    <input
                      className={inputClass()}
                      value={telegram.alert_chat_id}
                      onChange={(e) => setTelegram((prev) => ({ ...prev, alert_chat_id: e.target.value }))}
                      placeholder="123456789"
                    />
                  </Field>
                  <div className="rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-5 text-sm leading-6 text-zinc-400">
                    Use one value per line or separate with commas. You can paste from Telegram and clean it up later.
                  </div>
                </div>

                <div className="grid gap-4 md:grid-cols-2">
                  <Field label="Admin chat IDs">
                    <textarea
                      className={areaClass()}
                      value={telegram.admin_chat_ids}
                      onChange={(e) => setTelegram((prev) => ({ ...prev, admin_chat_ids: e.target.value }))}
                      placeholder="1001234567890"
                    />
                  </Field>
                  <Field label="Admin user IDs">
                    <textarea
                      className={areaClass()}
                      value={telegram.admin_user_ids}
                      onChange={(e) => setTelegram((prev) => ({ ...prev, admin_user_ids: e.target.value }))}
                      placeholder="123456789"
                    />
                  </Field>
                </div>
              </div>
            </details>

              <SaveBar state={saveFeedback("telegram")} label="Save Telegram settings" />
            </form>
          </SectionShell>
        </div>
      ) : null}

      {telegramRestartFlow.open ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 px-4 backdrop-blur-sm">
          <div className="w-full max-w-lg overflow-hidden rounded-[30px] border border-zinc-800 bg-[linear-gradient(180deg,rgba(24,24,27,0.97),rgba(9,9,11,0.98))] shadow-[0_30px_120px_rgba(0,0,0,0.45)]">
            <div className="border-b border-white/5 px-6 py-5">
              <div className="flex items-start gap-4">
                <div
                  className={`rounded-2xl p-3 ${
                    telegramRestartFlow.phase === "success"
                      ? "border border-emerald-500/30 bg-emerald-500/12"
                      : telegramRestartFlow.phase === "error"
                        ? "border border-rose-500/30 bg-rose-500/12"
                        : "border border-amber-500/30 bg-amber-500/12"
                  }`}
                >
                  {telegramRestartFlow.phase === "success" ? (
                    <CheckCircle2 className="h-5 w-5 text-emerald-200" />
                  ) : (
                    <TriangleAlert className={`h-5 w-5 ${telegramRestartFlow.phase === "error" ? "text-rose-200" : "text-amber-200"}`} />
                  )}
                </div>
                <div>
                  <div className="text-[11px] uppercase tracking-[0.22em] text-zinc-500">
                    {telegramRestartFlow.phase === "confirm"
                      ? "Restart required"
                      : telegramRestartFlow.phase === "working"
                        ? "Setup in progress"
                        : telegramRestartFlow.phase === "success"
                          ? "Telegram updated"
                          : "Setup failed"}
                  </div>
                  <h3 className="mt-2 text-xl font-semibold tracking-tight text-zinc-50">
                    {telegramRestartFlow.phase === "confirm"
                      ? "Apply Telegram changes now?"
                      : telegramRestartFlow.phase === "working"
                        ? "Refreshing Telegram access"
                        : telegramRestartFlow.phase === "success"
                          ? "Telegram setup refreshed"
                          : "Telegram setup could not finish"}
                  </h3>
                  <p className="mt-2 text-sm leading-7 text-zinc-400">
                    {telegramRestartFlow.phase === "confirm"
                      ? "Changing the Telegram token or gateway state requires restarting the Telegram gateway. Armorer will save your settings first, then restart the gateway so the new configuration takes effect immediately."
                      : telegramRestartFlow.message}
                  </p>
                </div>
              </div>
            </div>
            <div className="px-6 py-5">
              <div className="rounded-2xl border border-zinc-800/80 bg-zinc-950/60 p-4 text-sm leading-7 text-zinc-300">
                <div className="font-medium text-zinc-100">
                  {telegramRestartFlow.phase === "working" ? "Current progress" : "What happens next"}
                </div>
                <div className="mt-3 space-y-3">
                  {[
                    "Verify the Telegram bot token",
                    "Save the updated Telegram settings",
                    "Restart the Telegram gateway",
                  ].map((step, index) => (
                    <div key={step} className="flex items-center gap-3">
                      <span
                        className={`inline-flex h-6 w-6 items-center justify-center rounded-full text-[11px] font-medium ${
                          telegramRestartFlow.phase === "working"
                            ? "border border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
                            : telegramRestartFlow.phase === "success"
                              ? "border border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
                              : telegramRestartFlow.phase === "error"
                                ? index === 0
                                  ? "border border-rose-500/30 bg-rose-500/10 text-rose-200"
                                  : "border border-zinc-700 bg-zinc-900 text-zinc-500"
                                : "border border-zinc-700 bg-zinc-900 text-zinc-300"
                        }`}
                      >
                        {telegramRestartFlow.phase === "working" ? (index === 0 ? "…" : index + 1) : index + 1}
                      </span>
                      <div className="text-sm text-zinc-300">{step}</div>
                    </div>
                  ))}
                </div>
                {telegramRestartFlow.phase === "success" && telegramRestartFlow.tokenChanged ? (
                  <div className="mt-4 rounded-2xl border border-amber-500/20 bg-amber-500/10 p-3 text-sm text-amber-100">
                    Send a message to the newly connected bot, then use <code>Sync now</code> so Armorer can confirm your Telegram identity against this bot.
                  </div>
                ) : null}
              </div>
            </div>
            <div className="flex flex-col-reverse gap-3 border-t border-white/5 px-6 py-5 sm:flex-row sm:items-center sm:justify-end">
              {telegramRestartFlow.phase === "confirm" ? (
                <>
                  <button
                    type="button"
                    className="rounded-2xl border border-zinc-700 bg-zinc-900 px-4 py-3 text-sm font-medium text-zinc-300 transition hover:border-zinc-600 hover:bg-zinc-800"
                    onClick={() =>
                      setTelegramRestartFlow((prev) => ({
                        ...prev,
                        open: false,
                      }))
                    }
                    disabled={saveFeedback("telegram").loading}
                  >
                    Not now
                  </button>
                  <button
                    type="button"
                    className="rounded-2xl bg-emerald-400 px-4 py-3 text-sm font-semibold text-zinc-950 shadow-[0_12px_32px_rgba(16,185,129,0.28)] transition hover:bg-emerald-300 disabled:cursor-not-allowed disabled:opacity-60"
                    onClick={() => {
                      void saveTelegramSettings();
                    }}
                    disabled={saveFeedback("telegram").loading}
                  >
                    Save and restart
                  </button>
                </>
              ) : telegramRestartFlow.phase === "working" ? (
                <button
                  type="button"
                  className="rounded-2xl bg-emerald-400 px-4 py-3 text-sm font-semibold text-zinc-950 shadow-[0_12px_32px_rgba(16,185,129,0.28)] disabled:cursor-not-allowed disabled:opacity-60"
                  disabled
                >
                  Saving and restarting...
                </button>
              ) : (
                <button
                  type="button"
                  className="rounded-2xl bg-zinc-100 px-4 py-3 text-sm font-semibold text-zinc-950 transition hover:bg-white"
                  onClick={() =>
                    setTelegramRestartFlow((prev) => ({
                      ...prev,
                      open: false,
                    }))
                  }
                >
                  Close
                </button>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {activeTab === "security" ? (
        <SectionShell icon={Shield} title="Guardrails and alerting" description="Tune how aggressively Armorer watches prompts and outputs, and keep the advanced JSON isolated to each scanner.">
          <form
            className="space-y-6"
            onSubmit={(e) => {
              e.preventDefault();
              try {
                void saveSection("security", {
                  security: {
                    ...security,
                    alert_confidence_threshold: Number(security.alert_confidence_threshold),
                    input_block_confidence_threshold: Number(security.input_block_confidence_threshold),
                    block_on_flags: parseListText(security.block_on_flags),
                    disabled_alert_flags: parseListText(security.disabled_alert_flags),
                    input_scanners: serializeScannerConfig(security.input_scanners),
                    output_scanners: serializeScannerConfig(security.output_scanners),
                  },
                });
              } catch (saveError) {
                setSaving((prev) => ({
                  ...prev,
                  security: {
                    loading: false,
                    success: "",
                    error: saveError instanceof Error ? saveError.message : "Invalid scanner JSON.",
                  },
                }));
              }
            }}
          >
            <div className="grid gap-4 lg:grid-cols-2">
              <ToggleRow
                title="LLM Guard"
                description="Inspect model input and output before risky content becomes an incident."
                checked={security.llm_guard_enabled}
                onChange={(llm_guard_enabled) => setSecurity((prev) => ({ ...prev, llm_guard_enabled }))}
              />
              <ToggleRow
                title="Security alerts"
                description="Create alerts when scanner confidence exceeds the configured threshold."
                checked={security.alerting_enabled}
                onChange={(alerting_enabled) => setSecurity((prev) => ({ ...prev, alerting_enabled }))}
              />
              <ToggleRow
                title="Proactive monitoring"
                description="Send security alerts through Telegram so Armorer can notify you away from the dashboard."
                checked={security.proactive_security_enabled}
                onChange={(proactive_security_enabled) => setSecurity((prev) => ({ ...prev, proactive_security_enabled }))}
              />
              <ToggleRow
                title="Input blocking"
                description="Stop suspicious prompts before they reach the selected provider."
                checked={security.input_block_enabled}
                onChange={(input_block_enabled) => setSecurity((prev) => ({ ...prev, input_block_enabled }))}
              />
            </div>

            {security.proactive_security_enabled ? (
              <div className="rounded-2xl border border-amber-600/40 bg-amber-500/10 p-4 text-sm text-amber-100">
                <div className="flex items-start gap-3">
                  <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
                  <div>
                    <div className="font-medium">Telegram setup is required for proactive monitoring.</div>
                    <div className="mt-1 text-amber-100/80">
                      Configure the Telegram gateway and add at least one alert destination in <code>Channels</code> so Armorer has somewhere to deliver security alerts.
                    </div>
                  </div>
                </div>
              </div>
            ) : null}

            <div className="grid gap-5 lg:grid-cols-2">
              <div className="rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-5">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-[15px] font-medium text-zinc-100">Alert confidence</div>
                    <div className="mt-1 text-sm leading-6 text-zinc-400">How certain the guard must be before it creates an alert.</div>
                  </div>
                  <div className="rounded-full bg-zinc-800 px-3 py-1 text-xs font-medium text-zinc-200">{security.alert_confidence_threshold}</div>
                </div>
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  className="mt-4 w-full accent-emerald-400"
                  value={security.alert_confidence_threshold}
                  onChange={(e) => setSecurity((prev) => ({ ...prev, alert_confidence_threshold: e.target.value }))}
                />
              </div>
              <div className="rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-5">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-[15px] font-medium text-zinc-100">Input block confidence</div>
                    <div className="mt-1 text-sm leading-6 text-zinc-400">Higher values reduce false positives but allow more borderline traffic through.</div>
                  </div>
                  <div className="rounded-full bg-zinc-800 px-3 py-1 text-xs font-medium text-zinc-200">{security.input_block_confidence_threshold}</div>
                </div>
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  className="mt-4 w-full accent-emerald-400"
                  value={security.input_block_confidence_threshold}
                  onChange={(e) => setSecurity((prev) => ({ ...prev, input_block_confidence_threshold: e.target.value }))}
                />
              </div>
            </div>

            <div className="grid gap-4 lg:grid-cols-2">
              <Field label="Flags that should block immediately" hint="One flag per line or comma-separated.">
                <textarea
                  className={areaClass()}
                  value={security.block_on_flags}
                  onChange={(e) => setSecurity((prev) => ({ ...prev, block_on_flags: e.target.value }))}
                  placeholder="prompt_injection"
                />
              </Field>
              <Field label="Flags that should never alert" hint="Use sparingly to intentionally mute noisy categories.">
                <textarea
                  className={areaClass()}
                  value={security.disabled_alert_flags}
                  onChange={(e) => setSecurity((prev) => ({ ...prev, disabled_alert_flags: e.target.value }))}
                  placeholder="benign_internal_test"
                />
              </Field>
            </div>

            <div className="grid gap-5 xl:grid-cols-2">
              {[
                {
                  title: "Input scanners",
                  family: "input" as const,
                  scannerMap: security.input_scanners,
                  fieldKey: "input_scanners" as const,
                  stats: scannerStats.input,
                  summary: "These run before a prompt reaches the model. Keep this set tighter when you want prevention.",
                },
                {
                  title: "Output scanners",
                  family: "output" as const,
                  scannerMap: security.output_scanners,
                  fieldKey: "output_scanners" as const,
                  stats: scannerStats.output,
                  summary: "These review what the model generated. Use them when you want a second pass before anything is shown or sent.",
                },
              ].map(({ title, family, scannerMap, fieldKey, stats, summary }) => (
                <div key={title} className="space-y-3 rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="text-[15px] font-semibold text-zinc-100">{title}</div>
                      <div className="mt-1 text-sm leading-6 text-zinc-400">{summary}</div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-full bg-zinc-900 px-3 py-1 text-xs font-medium text-zinc-300">
                        {stats.enabled}/{stats.total} on
                      </span>
                      <span className="rounded-full bg-zinc-900 px-3 py-1 text-xs font-medium text-zinc-400">
                        {stats.customized} customized
                      </span>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      className="rounded-full border border-zinc-700 bg-zinc-900/80 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-zinc-600 hover:bg-zinc-800"
                      onClick={() =>
                        setSecurity((prev) => ({
                          ...prev,
                          [fieldKey]: Object.fromEntries(
                            Object.entries(prev[fieldKey] as Record<string, { enabled: boolean; kwargs: string }>).map(([name, config]) => [
                              name,
                              { ...config, enabled: true },
                            ]),
                          ),
                        }))
                      }
                    >
                      Turn all on
                    </button>
                    <button
                      type="button"
                      className="rounded-full border border-zinc-700 bg-zinc-900/80 px-3 py-1.5 text-xs font-medium text-zinc-400 transition hover:border-zinc-600 hover:bg-zinc-800 hover:text-zinc-200"
                      onClick={() =>
                        setSecurity((prev) => ({
                          ...prev,
                          [fieldKey]: Object.fromEntries(
                            Object.entries(prev[fieldKey] as Record<string, { enabled: boolean; kwargs: string }>).map(([name, config]) => [
                              name,
                              { ...config, enabled: false },
                            ]),
                          ),
                        }))
                      }
                    >
                      Pause all
                    </button>
                  </div>
                  {Object.entries(scannerMap as Record<string, { enabled: boolean; kwargs: string }>).map(([name, config]) => {
                    const tone = scannerTone(config.enabled);
                    const expandedKey = `${fieldKey}:${name}`;
                    const showAdvanced = Boolean(expandedScannerEditors[expandedKey]);
                    return (
                      <div key={name} className={`rounded-3xl border p-4 transition ${tone.border} ${tone.glow}`}>
                        <div className="flex flex-wrap items-start justify-between gap-4">
                          <div className="space-y-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <div className="text-sm font-semibold text-zinc-100">{formatScannerLabel(name)}</div>
                              <span className="rounded-full bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-400">
                                {scannerCategory(name)}
                              </span>
                              {config.kwargs.trim() ? (
                                <span className="rounded-full bg-amber-500/15 px-2.5 py-1 text-[11px] font-medium text-amber-200">
                                  Custom tuning
                                </span>
                              ) : null}
                            </div>
                            <div className="max-w-xl text-sm leading-6 text-zinc-400">{scannerDescription(name, family)}</div>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className={`rounded-full px-3 py-1 text-xs font-medium ${tone.badge}`}>{tone.text}</span>
                            <button
                              type="button"
                              onClick={() => {
                                setSecurity((prev) => ({
                                  ...prev,
                                  [fieldKey]: {
                                    ...(prev[fieldKey as "input_scanners" | "output_scanners"] as Record<string, { enabled: boolean; kwargs: string }>),
                                    [name]: {
                                      ...(prev[fieldKey as "input_scanners" | "output_scanners"] as Record<string, { enabled: boolean; kwargs: string }>)[name],
                                      enabled: !config.enabled,
                                    },
                                  },
                                }));
                              }}
                              className={`rounded-full border px-3 py-1.5 text-xs font-semibold transition ${
                                config.enabled
                                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-100 hover:bg-emerald-500/20"
                                  : "border-zinc-700 bg-zinc-900 text-zinc-200 hover:border-zinc-600 hover:bg-zinc-800"
                              }`}
                            >
                              {config.enabled ? "Pause scanner" : "Enable scanner"}
                            </button>
                            <button
                              type="button"
                              className="rounded-full border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-zinc-600 hover:bg-zinc-800"
                              onClick={() =>
                                setExpandedScannerEditors((prev) => ({
                                  ...prev,
                                  [expandedKey]: !prev[expandedKey],
                                }))
                              }
                            >
                              {showAdvanced ? "Hide advanced" : "Advanced tuning"}
                            </button>
                          </div>
                        </div>
                        {showAdvanced ? (
                          <div className="mt-4 space-y-3 rounded-2xl border border-zinc-800/80 bg-black/20 p-4">
                            <div className="rounded-2xl border border-zinc-800/80 bg-zinc-950/70 px-3 py-2 text-xs leading-6 text-zinc-400">
                              Leave this empty to use Armorer's baseline defaults. Only add JSON when you want scanner-specific overrides.
                              <span className="ml-2 text-zinc-500">Example: <code>{scannerKwargsHint(name)}</code></span>
                            </div>
                            <Field label="Advanced scanner kwargs" hint="JSON overrides">
                              <textarea
                                className={`${areaClass()} font-mono text-xs`}
                                value={config.kwargs}
                                onChange={(e) =>
                                  setSecurity((prev) => ({
                                    ...prev,
                                    [fieldKey]: {
                                      ...(prev[fieldKey as "input_scanners" | "output_scanners"] as Record<string, { enabled: boolean; kwargs: string }>),
                                      [name]: {
                                        ...(prev[fieldKey as "input_scanners" | "output_scanners"] as Record<string, { enabled: boolean; kwargs: string }>)[name],
                                        kwargs: e.target.value,
                                      },
                                    },
                                  }))
                                }
                                placeholder={scannerKwargsHint(name)}
                              />
                            </Field>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>

            <SaveBar state={saveFeedback("security")} label="Save security controls" />
          </form>
        </SectionShell>
      ) : null}

      {activeTab === "advanced" ? (
        <div className="space-y-6">
          <SectionShell icon={Lock} title="Advanced browser overrides" description="UI-only overrides are hidden by default so everyday settings stay safe and simple.">
            {!advancedUnlocked ? (
              <div className="flex flex-col gap-4 rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-5 md:flex-row md:items-center md:justify-between">
                <div>
                  <div className="text-[15px] font-medium text-zinc-100">Advanced controls are locked</div>
                  <div className="mt-1 text-sm leading-6 text-zinc-400">
                    This is where the manual UI token override and local browser polling tweaks live. Most users should never need to touch them.
                  </div>
                </div>
                <button
                  type="button"
                  className="rounded-2xl bg-zinc-100 px-4 py-2.5 text-sm font-semibold text-zinc-950"
                  onClick={() => setAdvancedUnlocked(true)}
                >
                  Unlock Advanced
                </button>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="rounded-3xl border border-amber-600/40 bg-amber-500/10 p-5 text-sm leading-6 text-amber-100">
                  Advanced mode is unlocked for this browser session. Changes here affect only how this UI talks to Armorer.
                </div>
                <SecretField
                  label="Armorer UI token override"
                  configured={Boolean(token)}
                  value={token}
                  visible={Boolean(secretReveal.ARMORER_UI_TOKEN?.visible)}
                  loading={false}
                  error=""
                  onChange={(value) => {
                    setToken(value);
                    persistUiToken(value, { manual: true });
                  }}
                  onReveal={() =>
                    setSecretReveal((prev) => ({
                      ...prev,
                      ARMORER_UI_TOKEN: {
                        visible: !prev.ARMORER_UI_TOKEN?.visible,
                        loading: false,
                        error: "",
                      },
                    }))
                  }
                />
                <div className="grid gap-4 md:grid-cols-2">
                  <Field label="Preferred bind host" hint="Documentation and browser hint only.">
                    <input className={inputClass()} value={bind} onChange={(e) => setBind(e.target.value)} />
                  </Field>
                  <Field label="Polling interval" hint="How often the UI checks background job updates.">
                    <div className="relative">
                      <input className={`${inputClass()} pr-14`} value={pollMs} onChange={(e) => setPollMs(e.target.value)} />
                      <span className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-sm text-zinc-500">ms</span>
                    </div>
                  </Field>
                </div>
                <div className="flex justify-end">
                  <button
                    type="button"
                    className="rounded-2xl border border-zinc-700 px-4 py-2 text-sm font-medium text-zinc-200"
                    onClick={() => setAdvancedUnlocked(false)}
                  >
                    Lock Advanced
                  </button>
                </div>
              </div>
            )}
          </SectionShell>

          <SectionShell icon={Shield} title="Runtime paths" description="Operational metadata stays here for troubleshooting without exposing the full raw payload.">
            {!settings ? (
              <p className="text-sm text-zinc-400">Loading Armorer settings...</p>
            ) : (
              <div className="grid gap-4 md:grid-cols-3">
                <div className="rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-4">
                  <div className="text-xs uppercase tracking-[0.2em] text-zinc-500">Config Dir</div>
                  <div className="mt-3 break-all text-sm text-zinc-200">{settings.config_dir}</div>
                </div>
                <div className="rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-4">
                  <div className="text-xs uppercase tracking-[0.2em] text-zinc-500">Env File</div>
                  <div className="mt-3 break-all text-sm text-zinc-200">{settings.env_path}</div>
                </div>
                <div className="rounded-3xl border border-zinc-800/80 bg-zinc-950/55 p-4">
                  <div className="text-xs uppercase tracking-[0.2em] text-zinc-500">Vault Backend</div>
                  <div className="mt-3 break-all text-sm text-zinc-200">{settings.vault_provider || "onecli"}</div>
                  <div className="mt-2 break-all text-xs text-zinc-500">{settings.vault_path}</div>
                </div>
              </div>
            )}
          </SectionShell>
        </div>
      ) : null}
    </div>
  );
}
