"use client";

import Link from "next/link";
import { type ComponentType, type FormEvent, type ReactNode, useEffect, useState } from "react";
import {
  Bell,
  CheckCircle2,
  ChevronRight,
  KeyRound,
  Lock,
  MessageCircle,
  Radar,
  RefreshCw,
  Save,
  Shield,
  SlidersHorizontal,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { authorizedFetch } from "@/lib/authed-fetch";
import { CodexLoginCard } from "@/components/codex-login-card";
import { loadInitialUiToken } from "@/lib/ui-token";

type SettingsPayload = {
  ok: boolean;
  config_dir: string;
  env_path: string;
  vault_path: string;
  vault_provider: string;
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
      codex_auth_usable?: boolean;
      codex_auth_source?: string;
      codex_auth_reason?: string;
      codex_login_home?: string;
      provider_model_choices: Record<string, string[]>;
      provider_default_models: Record<string, string>;
    };
    telegram: {
      bot_token_configured: boolean;
    };
    channels: {
      enabled: string[];
      catalog: Array<{
        key: string;
        name: string;
        description: string;
        implemented?: boolean;
        configured: boolean;
        paired: boolean;
        pairable: boolean;
        pairingInstructions?: string;
        active_pairing?: { code?: string; status?: string } | null;
      }>;
      destinations: Array<Record<string, unknown>>;
    };
    daily_reports: { enabled: boolean; time: string; window_hours: string };
    telemetry: { collector_enabled: boolean; collector_port: string; collector_image: string; endpoint: string };
    security: {
      guard_status?: {
        available?: boolean;
        enabled?: boolean;
        status?: string;
        binary_path?: string;
        version?: string;
        install_source?: string;
        last_checked_at?: string;
        last_error?: string;
        message?: string;
        guard_home?: string;
      };
      guard_enabled: boolean;
      alerting_enabled: boolean;
      proactive_security_enabled: boolean;
      alert_confidence_threshold: number;
      input_block_enabled: boolean;
      input_block_confidence_threshold: number;
      block_on_flags: string[];
      disabled_alert_flags: string[];
      input_scanners: Record<string, unknown>;
      output_scanners: Record<string, unknown>;
      mcp_proxy_enabled: boolean;
    };
    advanced: {
      non_secret_settings: Array<{ key: string; value: string; source: string }>;
      secret_settings: Array<{ key: string; configured: boolean; source: string }>;
    };
  };
  message?: string;
};

type SaveState = { loading: boolean; error: string; success: string; status?: string };
type LlmValidationResult = { ok: boolean; status: string; message: string };
type SettingsTab = "setup" | "general" | "security" | "advanced";

const emptySave: SaveState = { loading: false, error: "", success: "" };
const tabs: Array<{ id: SettingsTab; label: string; icon: ComponentType<{ className?: string }> }> = [
  { id: "setup", label: "Setup", icon: CheckCircle2 },
  { id: "general", label: "General", icon: Radar },
  { id: "security", label: "Security", icon: Shield },
  { id: "advanced", label: "Advanced", icon: SlidersHorizontal },
];
const guardFlagChoices = [
  "detected:credential",
  "policy:credential_disclosure",
  "policy:dangerous_tool_call",
  "prompt_injection",
  "data_exfiltration",
  "learning:local_block_match",
];
const scannerChoices = ["semantic", "credentials", "policy", "learning", "exfiltration"];

function inputClass() {
  return "w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 outline-none transition placeholder:text-zinc-500 focus:border-emerald-500/60 focus:ring-2 focus:ring-emerald-500/15";
}

function sectionClass() {
  return "rounded-xl border border-zinc-800/80 bg-zinc-950/55 p-5";
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function providerUsesLocalAuth(provider: string): boolean {
  const normalized = String(provider || "").trim().toLowerCase();
  return !normalized
    || normalized === "openai-codex"
    || normalized === "codex"
    || normalized === "ollama"
    || normalized === "local"
    || normalized === "mock"
    || normalized === "flue"
    || normalized.startsWith("local-");
}

function requiresHostedProviderValidation(provider: string): boolean {
  return Boolean(String(provider || "").trim()) && !providerUsesLocalAuth(provider);
}

function normalizeLlmValidationResult(responseOk: boolean, payload: unknown): LlmValidationResult {
  const body = recordValue(payload) || {};
  const validation = recordValue(body.validation);
  const validationText = typeof body.validation === "string" ? body.validation : "";
  const rawStatus = String(validation?.status || body.status || validationText || "").trim().toLowerCase();
  const payloadOk = typeof body.ok === "boolean" ? body.ok : undefined;
  const validationOk = typeof validation?.ok === "boolean" ? validation.ok : undefined;
  const statusFailed = ["fail", "error", "invalid", "reject", "missing", "required", "unauthorized", "forbidden"]
    .some((term) => rawStatus.includes(term));
  const ok = responseOk && payloadOk !== false && validationOk !== false && !statusFailed;
  const message = String(validation?.message || body.message || body.detail || body.error || "").trim()
    || (ok ? "Model credential validated." : "Model credential validation failed.");
  return { ok, status: rawStatus || (ok ? "valid" : "invalid"), message };
}

async function verifyLlmCredential(body: Record<string, unknown>, token: string, onTokenChange: (token: string) => void): Promise<LlmValidationResult> {
  const res = await authorizedFetch(
    "/api/settings/verify-llm",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, live: true }),
    },
    { token, onTokenChange },
  );
  const payload = await res.json().catch(() => ({}));
  return normalizeLlmValidationResult(res.ok, payload);
}

export default function SettingsPage() {
  const [settings, setSettings] = useState<SettingsPayload | null>(null);
  const [token, setToken] = useState("");
  const [activeTab, setActiveTab] = useState<SettingsTab>("setup");
  const [save, setSave] = useState<Record<string, SaveState>>({});
  const [llm, setLlm] = useState({ provider: "", model: "", ollama_base_url: "", custom_base_url: "", custom_api_format: "openai" });
  const [modelApiKey, setModelApiKey] = useState("");
  const [codexLoginJobId, setCodexLoginJobId] = useState("");
  const [telegramToken, setTelegramToken] = useState("");
  const [dailyReports, setDailyReports] = useState({ enabled: true, time: "09:00", window_hours: "24" });
  const [telemetry, setTelemetry] = useState({ collector_enabled: true, collector_port: "4318", collector_image: "", endpoint: "" });
  const [security, setSecurity] = useState({
    guard_enabled: true,
    alerting_enabled: true,
    proactive_security_enabled: false,
    alert_confidence_threshold: 0,
    input_block_enabled: true,
    input_block_confidence_threshold: 0.85,
    block_on_flags: [] as string[],
    disabled_alert_flags: [] as string[],
    input_scanners: {} as Record<string, unknown>,
    output_scanners: {} as Record<string, unknown>,
    mcp_proxy_enabled: true,
  });

  const feedback = (key: string) => save[key] || emptySave;
  const clearFeedback = (key: string) => {
    setSave((current) => current[key] ? { ...current, [key]: emptySave } : current);
  };

  const load = async () => {
    const currentToken = token || (await loadInitialUiToken());
    const res = await authorizedFetch("/api/settings", { cache: "no-store" }, { token: currentToken, onTokenChange: setToken });
    const payload = await res.json();
    setSettings(payload);
    setLlm({
      provider: payload.sections?.llm?.provider || "openai-codex",
      model: payload.sections?.llm?.model || payload.sections?.llm?.provider_default_models?.["openai-codex"] || "",
      ollama_base_url: payload.sections?.llm?.ollama_base_url || "",
      custom_base_url: payload.sections?.llm?.custom_base_url || "",
      custom_api_format: payload.sections?.llm?.custom_api_format || "openai",
    });
    setDailyReports({
      enabled: Boolean(payload.sections?.daily_reports?.enabled),
      time: payload.sections?.daily_reports?.time || "09:00",
      window_hours: payload.sections?.daily_reports?.window_hours || "24",
    });
    setTelemetry({
      collector_enabled: Boolean(payload.sections?.telemetry?.collector_enabled),
      collector_port: payload.sections?.telemetry?.collector_port || "4318",
      collector_image: payload.sections?.telemetry?.collector_image || "",
      endpoint: payload.sections?.telemetry?.endpoint || "",
    });
    setSecurity({
      guard_enabled: Boolean(payload.sections?.security?.guard_enabled),
      alerting_enabled: Boolean(payload.sections?.security?.alerting_enabled),
      proactive_security_enabled: Boolean(payload.sections?.security?.proactive_security_enabled),
      alert_confidence_threshold: Number(payload.sections?.security?.alert_confidence_threshold || 0),
      input_block_enabled: Boolean(payload.sections?.security?.input_block_enabled),
      input_block_confidence_threshold: Number(payload.sections?.security?.input_block_confidence_threshold || 0.85),
      block_on_flags: Array.isArray(payload.sections?.security?.block_on_flags) ? payload.sections.security.block_on_flags.map(String) : [],
      disabled_alert_flags: Array.isArray(payload.sections?.security?.disabled_alert_flags) ? payload.sections.security.disabled_alert_flags.map(String) : [],
      input_scanners: recordValue(payload.sections?.security?.input_scanners) || {},
      output_scanners: recordValue(payload.sections?.security?.output_scanners) || {},
      mcp_proxy_enabled: Boolean(payload.sections?.security?.mcp_proxy_enabled ?? true),
    });
  };

  useEffect(() => {
    void loadInitialUiToken().then(setToken);
    const requestedTab = new URLSearchParams(window.location.search).get("tab");
    if (requestedTab === "setup" || requestedTab === "general" || requestedTab === "security" || requestedTab === "advanced") {
      setActiveTab(requestedTab);
    }
    void load();
  }, []);

  const providerChoices = Object.keys(settings?.sections.llm.provider_model_choices || {});
  const modelChoices = settings?.sections.llm.provider_model_choices?.[llm.provider] || [];
  const telegram = settings?.sections.channels.catalog?.find((channel) => channel.key === "telegram");
  const lockedChannels = (settings?.sections.channels.catalog || []).filter((channel) => channel.key !== "telegram");
  const selectedProviderRequiresHostedValidation = requiresHostedProviderValidation(llm.provider);
  const modelSelected = Boolean(llm.provider && llm.model);
  const credentialReady = Boolean(settings?.sections.llm.credential_present);
  const agentReady = modelSelected && credentialReady;
  const setupReadyCount = [modelSelected, credentialReady, agentReady].filter(Boolean).length;

  const selectTab = (tab: SettingsTab) => {
    setActiveTab(tab);
    const nextUrl = `${window.location.pathname}?tab=${tab}`;
    window.history.replaceState(null, "", nextUrl);
  };

  const saveSection = async (key: string, body: Record<string, unknown>) => {
    setSave((current) => ({ ...current, [key]: { loading: true, error: "", success: "", status: "Saving..." } }));
    try {
      const res = await authorizedFetch(
        "/api/settings",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        { token, onTokenChange: setToken },
      );
      const payload = await res.json();
      if (!res.ok || payload.ok === false) throw new Error(payload.message || "Could not save settings.");
      setSettings(payload);
      setSave((current) => ({ ...current, [key]: { loading: false, error: "", success: "Saved." } }));
    } catch (error) {
      setSave((current) => ({
        ...current,
        [key]: { loading: false, error: error instanceof Error ? error.message : "Could not save settings.", success: "" },
      }));
    }
  };

  const runAction = async (key: string, action: () => Promise<string>, status = "Working...") => {
    setSave((current) => ({ ...current, [key]: { loading: true, error: "", success: "", status } }));
    try {
      const success = await action();
      setSave((current) => ({ ...current, [key]: { loading: false, error: "", success } }));
    } catch (error) {
      setSave((current) => ({
        ...current,
        [key]: { loading: false, error: error instanceof Error ? error.message : "Action failed.", success: "" },
      }));
    }
  };

  const saveModelCredential = async (event: FormEvent) => {
    event.preventDefault();
    await runAction("model", async () => {
      const body = {
        provider: llm.provider,
        model: llm.model,
        api_key: modelApiKey,
        ollama_base_url: llm.ollama_base_url,
        custom_base_url: llm.custom_base_url,
        custom_api_format: llm.custom_api_format,
      };
      const requiresValidation = requiresHostedProviderValidation(llm.provider);
      if (requiresValidation) {
        const validation = await verifyLlmCredential(body, token, setToken);
        if (!validation.ok) throw new Error(`Validation failed: ${validation.message}`);
      }
      const res = await authorizedFetch(
        "/api/vault/model-credentials",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
        { token, onTokenChange: setToken },
      );
      const payload = await res.json();
      if (!res.ok || payload.ok === false) throw new Error(payload.message || "Could not save model credential.");
      setModelApiKey("");
      await load();
      return requiresValidation ? "Model credential validated and saved." : agentReady ? "Armorer agent is ready." : "Model setup saved.";
    }, requiresHostedProviderValidation(llm.provider) ? "Validating model credential..." : "Saving model setup...");
  };

  const startCodexLogin = async () => {
    await runAction("model", async () => {
      const res = await authorizedFetch("/api/settings/codex-login/start", { method: "POST" }, { token, onTokenChange: setToken });
      const payload = await res.json();
      if (!res.ok || payload.ok === false || !payload.job_id) {
        throw new Error(payload.message || "Could not start Codex login.");
      }
      setCodexLoginJobId(String(payload.job_id));
      localStorage.setItem("armorer.activeJobId", String(payload.job_id));
      return payload.message || "Codex login started. Open the job output for the device code.";
    }, "Starting Codex login...");
  };

  const saveTelegram = async () => {
    await runAction("telegram", async () => {
      const res = await authorizedFetch(
        "/api/vault/channels",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            enabled: ["telegram"],
            credentials: telegramToken.trim() ? { telegram: { bot_token: telegramToken.trim() } } : {},
          }),
        },
        { token, onTokenChange: setToken },
      );
      const payload = await res.json();
      if (!res.ok || payload.ok === false) throw new Error(payload.message || "Could not save Telegram settings.");
      setTelegramToken("");
      await load();
      return "Telegram settings saved.";
    });
  };

  const startPairing = async () => {
    if (telegramToken.trim()) await saveTelegram();
    await runAction("pair", async () => {
      const res = await authorizedFetch("/api/vault/channels/telegram/pair", { method: "POST" }, { token, onTokenChange: setToken });
      const payload = await res.json();
      if (!res.ok || payload.ok === false) throw new Error(payload.message || "Could not start Telegram pairing.");
      await load();
      return payload.message || "Pairing code created.";
    });
  };

  const syncTelegram = async () => {
    await runAction("sync", async () => {
      const res = await authorizedFetch("/api/vault/channels/telegram/sync", { method: "POST" }, { token, onTokenChange: setToken });
      const payload = await res.json();
      if (!res.ok || payload.sync?.ok === false) throw new Error(payload.sync?.message || "Could not check Telegram messages.");
      await load();
      const warnings = Array.isArray(payload.sync?.warnings) ? payload.sync.warnings.map(String).filter(Boolean) : [];
      return [payload.sync?.message || "Telegram messages checked.", warnings.length ? `Warning: ${warnings[0]}` : ""].filter(Boolean).join(" ");
    });
  };

  const unpairTelegram = async () => {
    await runAction("unpair", async () => {
      const res = await authorizedFetch("/api/vault/channels/telegram/unpair", { method: "POST" }, { token, onTokenChange: setToken });
      const payload = await res.json();
      if (!res.ok || payload.ok === false) throw new Error(payload.message || "Could not unpair Telegram.");
      await load();
      return payload.message || "Telegram unpaired.";
    });
  };

  const submitGeneral = async (event: FormEvent) => {
    event.preventDefault();
    await saveSection("general", { daily_reports: dailyReports, telemetry });
  };

  const submitSecurity = async (event: FormEvent) => {
    event.preventDefault();
    await saveSection("security", { security });
  };

  const ensureGuard = async () => {
    await runAction("guardEnsure", async () => {
      const res = await authorizedFetch("/api/settings/guard/ensure", { method: "POST" }, { token, onTokenChange: setToken });
      const payload = await res.json();
      if (!res.ok || payload.ok === false) throw new Error(payload.message || "Could not install or repair Guard.");
      await load();
      return payload.message || "Armorer Guard is ready.";
    }, "Installing or repairing Armorer Guard...");
  };

  const toggleListValue = (field: "block_on_flags" | "disabled_alert_flags", value: string) => {
    setSecurity((current) => {
      const existing = new Set(current[field]);
      if (existing.has(value)) existing.delete(value);
      else existing.add(value);
      return { ...current, [field]: [...existing].sort() };
    });
  };

  const toggleScanner = (field: "input_scanners" | "output_scanners", value: string) => {
    setSecurity((current) => ({ ...current, [field]: { ...current[field], [value]: current[field]?.[value] === false ? true : false } }));
  };

  return (
    <div className="text-zinc-100">
      <div className="flex w-full flex-col gap-5">
        <header className="border-b border-zinc-800 pb-6">
          <div className="flex items-center gap-2 text-sm font-medium text-emerald-300">
            <SlidersHorizontal className="h-4 w-4" />
            Settings
          </div>
          <h1 className="mt-2 text-3xl font-semibold tracking-normal text-white">Armorer Preferences</h1>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-zinc-400">
            Set up the Armorer agent first, then tune reports, telemetry, guardrails, and advanced runtime preferences.
          </p>
        </header>

        <div className="scrollbar-soft flex gap-2 overflow-x-auto pb-2">
          {tabs.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => selectTab(id)}
              className={`inline-flex h-10 shrink-0 items-center gap-2 rounded-lg border px-3 text-sm font-medium transition ${
                activeTab === id ? "border-emerald-500/40 bg-emerald-500/12 text-emerald-100" : "border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:text-zinc-100"
              }`}
            >
              <Icon className="h-4 w-4" />
              {label}
            </button>
          ))}
        </div>

        {activeTab === "setup" ? (
          <div className="space-y-5">
            <section className="rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-5">
              <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
                <div>
                  <div className="flex items-center gap-2 text-sm font-medium text-emerald-200">
                    <CheckCircle2 className="h-4 w-4" />
                    Armorer Setup
                  </div>
                  <h2 className="mt-2 text-2xl font-semibold text-white">{setupReadyCount}/3 ready</h2>
                  <p className="mt-1 text-sm leading-6 text-emerald-50/75">
                    Armorer is ready when the agent has a selected model and a usable credential.
                  </p>
                </div>
                <div className="grid gap-2 sm:grid-cols-3 lg:min-w-[28rem]">
                  <ReadinessStep label="Model selected" ready={modelSelected} />
                  <ReadinessStep label="Credential ready" ready={credentialReady} />
                  <ReadinessStep label="Agent ready" ready={agentReady} />
                </div>
              </div>
            </section>

            <section className={sectionClass()}>
              <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                <div>
                  <h2 className="text-lg font-semibold text-white">Armorer Agent Model</h2>
                  <p className="mt-1 text-sm text-zinc-400">Choose the model Armorer should use and store its credential in Armorer Vault.</p>
                </div>
                <StatusBadge ok={credentialReady} good="Credential ready" bad="Needs credential" />
              </div>
              <form onSubmit={saveModelCredential} className="mt-5 space-y-4">
                <div className="grid gap-4 lg:grid-cols-[1fr_1fr_1.2fr_auto] lg:items-end">
                  <Field label="Provider">
                    <select
                      className={inputClass()}
                      value={llm.provider}
                      onChange={(event) => {
                        const provider = event.target.value;
                        clearFeedback("model");
                        setLlm((current) => ({
                          ...current,
                          provider,
                          model: settings?.sections.llm.provider_default_models?.[provider] || settings?.sections.llm.provider_model_choices?.[provider]?.[0] || "",
                        }));
                      }}
                    >
                      {providerChoices.map((provider) => (
                        <option key={provider} value={provider}>
                          {provider}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Model">
                    <select className={inputClass()} value={llm.model} onChange={(event) => {
                      clearFeedback("model");
                      setLlm((current) => ({ ...current, model: event.target.value }));
                    }}>
                      {modelChoices.map((model) => (
                        <option key={model} value={model}>
                          {model}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label={llm.provider === "openai-codex" ? "Codex auth" : selectedProviderRequiresHostedValidation ? settings?.sections.llm.required_key || "API key" : "Local auth"}>
                    <input
                      className={inputClass()}
                      type="password"
                      autoComplete="new-password"
                      value={modelApiKey}
                      onChange={(event) => {
                        clearFeedback("model");
                        setModelApiKey(event.target.value);
                      }}
                      placeholder={llm.provider === "openai-codex" ? (settings?.sections.llm.codex_auth_usable ? "Codex auth detected" : settings?.sections.llm.codex_auth_present ? "Codex auth needs refresh" : "Use device auth below") : selectedProviderRequiresHostedValidation ? credentialReady ? "Already saved" : "Paste credential" : "No hosted key required"}
                      disabled={!selectedProviderRequiresHostedValidation}
                    />
                  </Field>
                  <button type="submit" disabled={feedback("model").loading} className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-emerald-500 px-4 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500">
                    <Save className="h-4 w-4" />
                    {feedback("model").loading ? "Saving..." : "Save"}
                  </button>
                </div>
                <details className="rounded-lg border border-zinc-800 bg-zinc-900/35 p-4" open={Boolean(llm.ollama_base_url || llm.custom_base_url)}>
                  <summary className="cursor-pointer text-sm font-medium text-zinc-200">Custom endpoint</summary>
                  <p className="mt-2 text-sm leading-6 text-zinc-500">Use this only when the selected provider should go through a local server, proxy, or compatible gateway.</p>
                  <div className="mt-4 grid gap-4 md:grid-cols-3">
                    <Field label="Ollama base URL">
                      <input className={inputClass()} value={llm.ollama_base_url} onChange={(event) => {
                        clearFeedback("model");
                        setLlm((current) => ({ ...current, ollama_base_url: event.target.value }));
                      }} placeholder="http://localhost:11434" />
                    </Field>
                    <Field label="Custom base URL">
                      <input className={inputClass()} value={llm.custom_base_url} onChange={(event) => {
                        clearFeedback("model");
                        setLlm((current) => ({ ...current, custom_base_url: event.target.value }));
                      }} placeholder="https://..." />
                    </Field>
                    <Field label="API format">
                      <select className={inputClass()} value={llm.custom_api_format} onChange={(event) => {
                        clearFeedback("model");
                        setLlm((current) => ({ ...current, custom_api_format: event.target.value }));
                      }}>
                        <option value="openai">OpenAI-compatible</option>
                        <option value="anthropic">Anthropic-compatible</option>
                      </select>
                    </Field>
                  </div>
                </details>
              </form>
              {llm.provider === "openai-codex" ? (
                <div className={`mt-3 rounded-lg border px-4 py-3 text-sm leading-6 ${settings?.sections.llm.codex_auth_usable ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-100" : "border-amber-500/30 bg-amber-500/10 text-amber-100"}`}>
                  {settings?.sections.llm.codex_auth_usable ? (
                    `Codex auth is available${settings?.sections.llm.codex_auth_source ? ` from ${settings.sections.llm.codex_auth_source}.` : "."}`
                  ) : settings?.sections.llm.codex_auth_present ? (
                    settings.sections.llm.codex_auth_reason || "Codex auth needs to be refreshed."
                  ) : (
                    <div className="space-y-3">
                      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                        <div>
                          Codex uses device auth. Start it here, then use the code shown below.
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() => void startCodexLogin()}
                            disabled={feedback("model").loading}
                            className="inline-flex h-9 items-center justify-center rounded-lg border border-amber-300/25 bg-amber-300/10 px-3 text-xs font-semibold text-amber-100 transition hover:bg-amber-300/15 disabled:cursor-not-allowed disabled:opacity-60"
                          >
                            {feedback("model").loading ? "Starting..." : "Start Codex login"}
                          </button>
                        </div>
                      </div>
                      {codexLoginJobId ? <CodexLoginCard jobId={codexLoginJobId} /> : null}
                    </div>
                  )}
                </div>
              ) : null}
              <Feedback state={feedback("model")} />
            </section>

            <section className={sectionClass()}>
              <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                <div>
                  <h2 className="text-lg font-semibold text-white">Remote Access</h2>
                  <p className="mt-1 text-sm text-zinc-400">Telegram is optional, but it lets you talk to Armorer outside the browser.</p>
                </div>
                <StatusBadge ok={telegram?.paired} good="Telegram paired" bad={telegram?.configured ? "Ready to pair" : "Optional"} />
              </div>

              <div className="mt-5 grid gap-4 lg:grid-cols-[1.1fr_0.9fr]">
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/35 p-4">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2 font-medium text-white">
                        <MessageCircle className="h-4 w-4 text-emerald-300" />
                        Telegram
                      </div>
                      <p className="mt-1 text-sm leading-6 text-zinc-400">{telegram?.description || "Bot token with one-time chat pairing."}</p>
                    </div>
                    <ReadinessStep label="Telegram paired" ready={Boolean(telegram?.paired)} optional />
                  </div>
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      void saveTelegram();
                    }}
                    className="mt-4 grid gap-3 lg:grid-cols-[1fr_auto_auto] lg:items-end"
                  >
                    <Field label="Bot token">
                      <input
                        className={inputClass()}
                        type="password"
                        autoComplete="new-password"
                        value={telegramToken}
                        onChange={(event) => setTelegramToken(event.target.value)}
                        placeholder={telegram?.configured ? "Already saved" : "Paste bot token"}
                      />
                    </Field>
                    <button type="submit" className="inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-zinc-700 px-3 text-sm text-zinc-100 hover:border-emerald-500/50">
                      <Save className="h-4 w-4" />
                      Save
                    </button>
                    <button type="button" onClick={startPairing} className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-emerald-500 px-3 text-sm font-semibold text-zinc-950 hover:bg-emerald-400">
                      <MessageCircle className="h-4 w-4" />
                      Start Pairing
                    </button>
                  </form>
                  {telegram?.active_pairing?.code ? (
                    <div className="mt-5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-4">
                      <div className="text-xs font-semibold uppercase tracking-[0.18em] text-emerald-200">Send this code to the bot</div>
                      <div className="mt-2 font-mono text-5xl font-black tracking-normal text-white">{telegram.active_pairing.code}</div>
                      <p className="mt-2 text-sm text-emerald-100">{telegram.pairingInstructions}</p>
                    </div>
                  ) : null}
                  <div className="mt-4 flex flex-wrap gap-2">
                    <button type="button" onClick={syncTelegram} className="inline-flex h-10 items-center gap-2 rounded-lg border border-zinc-800 px-3 text-sm text-zinc-200 hover:border-zinc-700">
                      <RefreshCw className="h-4 w-4" />
                      Check Messages
                    </button>
                    <button type="button" onClick={unpairTelegram} className="inline-flex h-10 items-center gap-2 rounded-lg border border-zinc-800 px-3 text-sm text-zinc-200 hover:border-zinc-700">
                      <Trash2 className="h-4 w-4" />
                      Unpair
                    </button>
                  </div>
                  <Feedback state={feedback("telegram")} />
                  <Feedback state={feedback("pair")} />
                  <Feedback state={feedback("sync")} />
                  <Feedback state={feedback("unpair")} />
                </div>

                <div className="grid gap-3">
                  {lockedChannels.map((channel) => (
                    <div key={channel.key} className="flex items-start justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-950/45 p-4 opacity-75">
                      <div>
                        <div className="font-medium text-zinc-100">{channel.name}</div>
                        <p className="mt-1 text-sm leading-6 text-zinc-500">{channel.description}</p>
                      </div>
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-zinc-700 px-2.5 py-1 text-xs text-zinc-400">
                        <Lock className="h-3.5 w-3.5" />
                        Coming soon
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </section>

            <section className="rounded-xl border border-zinc-800 bg-zinc-900/35 p-4">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <div className="flex items-center gap-2 font-medium text-zinc-100">
                    <KeyRound className="h-4 w-4 text-zinc-400" />
                    Armorer Vault
                  </div>
                  <p className="mt-1 text-sm text-zinc-400">Manage custom secrets, connected items, and runtime details from Connections.</p>
                </div>
                <Link href="/connections" className="inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-zinc-700 px-4 text-sm font-semibold text-zinc-100 hover:bg-zinc-800">
                  Open Connections
                  <ChevronRight className="h-4 w-4" />
                </Link>
              </div>
            </section>
          </div>
        ) : null}

        {activeTab === "general" ? (
          <form onSubmit={submitGeneral} className={`${sectionClass()} space-y-6`}>
            <div>
              <h2 className="text-lg font-semibold text-white">Reports And Telemetry</h2>
              <div className="mt-4 grid gap-4 md:grid-cols-3">
                <Toggle label="Daily reports" checked={dailyReports.enabled} onChange={(enabled) => setDailyReports((current) => ({ ...current, enabled }))} />
                <Field label="Report time">
                  <input className={inputClass()} value={dailyReports.time} onChange={(event) => setDailyReports((current) => ({ ...current, time: event.target.value }))} />
                </Field>
                <Field label="Window hours">
                  <input className={inputClass()} value={dailyReports.window_hours} onChange={(event) => setDailyReports((current) => ({ ...current, window_hours: event.target.value }))} />
                </Field>
                <Toggle label="OTel collector" checked={telemetry.collector_enabled} onChange={(enabled) => setTelemetry((current) => ({ ...current, collector_enabled: enabled }))} />
                <Field label="Collector port">
                  <input className={inputClass()} value={telemetry.collector_port} onChange={(event) => setTelemetry((current) => ({ ...current, collector_port: event.target.value }))} />
                </Field>
                <Field label="OTel endpoint">
                  <input className={inputClass()} value={telemetry.endpoint} onChange={(event) => setTelemetry((current) => ({ ...current, endpoint: event.target.value }))} placeholder="Optional" />
                </Field>
              </div>
            </div>

            <SaveBar state={feedback("general")} />
          </form>
        ) : null}

        {activeTab === "security" ? (
          <form onSubmit={submitSecurity} className={`${sectionClass()} space-y-5`}>
            <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
              <div>
                <h2 className="text-lg font-semibold text-white">Armorer Guard</h2>
                <p className="mt-1 text-sm leading-6 text-zinc-400">Local scanning for Armorer core tasks and managed MCP-capable apps.</p>
              </div>
              <StatusBadge
                ok={settings?.sections.security.guard_status?.available && settings?.sections.security.guard_status?.enabled}
                good="Guard active"
                bad={settings?.sections.security.guard_status?.available ? "Installed but disabled" : "Guard missing"}
              />
            </div>
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/35 p-4">
              <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                <div>
                  <div className="text-sm font-semibold text-white">{guardStateText(settings?.sections.security.guard_status)}</div>
                  <div className="mt-2 grid gap-1 text-xs text-zinc-500">
                    <span>Version: {settings?.sections.security.guard_status?.version || "unknown"}</span>
                    <span className="break-all">Binary: {settings?.sections.security.guard_status?.binary_path || "not resolved"}</span>
                    <span className="break-all">Home: {settings?.sections.security.guard_status?.guard_home || ""}</span>
                    {settings?.sections.security.guard_status?.last_error ? <span className="text-amber-200">Last error: {settings.sections.security.guard_status.last_error}</span> : null}
                  </div>
                </div>
                <button type="button" onClick={ensureGuard} disabled={feedback("guardEnsure").loading} className="inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-lg bg-emerald-500 px-4 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500">
                  <RefreshCw className="h-4 w-4" />
                  {feedback("guardEnsure").loading ? "Working..." : "Install or repair Guard"}
                </button>
              </div>
              <Feedback state={feedback("guardEnsure")} />
            </div>
            <div className="grid gap-4 md:grid-cols-2">
              <Toggle label="Guard enabled" checked={security.guard_enabled} onChange={(value) => setSecurity((current) => ({ ...current, guard_enabled: value }))} />
              <Toggle label="Alerting enabled" checked={security.alerting_enabled} onChange={(value) => setSecurity((current) => ({ ...current, alerting_enabled: value }))} />
              <Toggle label="Proactive checks" checked={security.proactive_security_enabled} onChange={(value) => setSecurity((current) => ({ ...current, proactive_security_enabled: value }))} />
              <Toggle label="Input blocking" checked={security.input_block_enabled} onChange={(value) => setSecurity((current) => ({ ...current, input_block_enabled: value }))} />
              <Toggle label="MCP proxy for managed apps" checked={security.mcp_proxy_enabled} onChange={(value) => setSecurity((current) => ({ ...current, mcp_proxy_enabled: value }))} />
              <Field label="Alert confidence threshold">
                <input className={inputClass()} type="number" min="0" max="1" step="0.01" value={security.alert_confidence_threshold} onChange={(event) => setSecurity((current) => ({ ...current, alert_confidence_threshold: Number(event.target.value) }))} />
              </Field>
              <Field label="Input block threshold">
                <input className={inputClass()} type="number" min="0" max="1" step="0.01" value={security.input_block_confidence_threshold} onChange={(event) => setSecurity((current) => ({ ...current, input_block_confidence_threshold: Number(event.target.value) }))} />
              </Field>
            </div>
            <div className="grid gap-4 lg:grid-cols-2">
              <ChipGroup title="Block on flags" values={guardFlagChoices} selected={security.block_on_flags} onToggle={(value) => toggleListValue("block_on_flags", value)} />
              <ChipGroup title="Muted alert flags" values={guardFlagChoices} selected={security.disabled_alert_flags} onToggle={(value) => toggleListValue("disabled_alert_flags", value)} muted />
              <ChipGroup title="Input scanners" values={scannerChoices} selected={enabledScannerNames(security.input_scanners)} onToggle={(value) => toggleScanner("input_scanners", value)} />
              <ChipGroup title="Output scanners" values={scannerChoices} selected={enabledScannerNames(security.output_scanners)} onToggle={(value) => toggleScanner("output_scanners", value)} />
            </div>
            <SaveBar state={feedback("security")} />
          </form>
        ) : null}

        {activeTab === "advanced" ? (
          <section className={sectionClass()}>
            <h2 className="text-lg font-semibold text-white">Advanced</h2>
            <p className="mt-1 text-sm text-zinc-400">Read-only view of active Armorer settings and secret metadata.</p>
            <div className="mt-5 grid gap-4 lg:grid-cols-2">
              <AdvancedList title="Non-secret settings" rows={settings?.sections.advanced.non_secret_settings || []} />
              <AdvancedList title="Secret metadata" rows={(settings?.sections.advanced.secret_settings || []).map((item) => ({ key: item.key, value: item.configured ? "configured" : "missing", source: item.source }))} />
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-2 block text-xs font-medium uppercase tracking-[0.14em] text-zinc-500">{label}</span>
      {children}
    </label>
  );
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="flex min-h-10 items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-900/40 px-3 py-2 text-sm text-zinc-200">
      <span>{label}</span>
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} className="h-4 w-4 accent-emerald-500" />
    </label>
  );
}

function ChipGroup({ title, values, selected, onToggle, muted = false }: { title: string; values: string[]; selected: string[]; onToggle: (value: string) => void; muted?: boolean }) {
  const active = new Set(selected);
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/35 p-4">
      <div className="text-sm font-semibold text-white">{title}</div>
      <div className="mt-3 flex flex-wrap gap-2">
        {values.map((value) => {
          const checked = active.has(value);
          return (
            <button
              key={value}
              type="button"
              onClick={() => onToggle(value)}
              className={`rounded-full border px-3 py-1.5 text-xs font-medium transition ${
                checked
                  ? muted ? "border-amber-400/35 bg-amber-400/10 text-amber-100" : "border-emerald-400/35 bg-emerald-400/10 text-emerald-100"
                  : "border-zinc-800 bg-zinc-950/50 text-zinc-500 hover:text-zinc-200"
              }`}
            >
              {value}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function enabledScannerNames(record: Record<string, unknown>) {
  return scannerChoices.filter((name) => record[name] !== false);
}

function guardStateText(status?: SettingsPayload["sections"]["security"]["guard_status"]) {
  if (!status?.available) return "Missing Cargo: install Cargo or set ARMORER_GUARD_BIN";
  if (!status.enabled) return "Installed but disabled";
  return "Active: scans Armorer core tasks and managed runtimes";
}

function ReadinessStep({ label, ready, optional = false }: { label: string; ready: boolean; optional?: boolean }) {
  const Icon = ready ? CheckCircle2 : optional ? TriangleAlert : TriangleAlert;
  return (
    <div className={`rounded-lg border px-3 py-2 ${ready ? "border-emerald-500/30 bg-emerald-500/10" : optional ? "border-zinc-700 bg-zinc-950/50" : "border-amber-500/25 bg-amber-500/10"}`}>
      <div className="flex items-center gap-2 text-xs font-medium text-zinc-300">
        <Icon className={`h-4 w-4 ${ready ? "text-emerald-300" : optional ? "text-zinc-500" : "text-amber-300"}`} />
        {label}
      </div>
      <div className={`mt-1 text-sm font-semibold ${ready ? "text-emerald-100" : optional ? "text-zinc-400" : "text-amber-100"}`}>{ready ? "Ready" : optional ? "Optional" : "Needs setup"}</div>
    </div>
  );
}

function StatusBadge({ ok, good, bad }: { ok?: boolean; good: string; bad: string }) {
  return <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${ok ? "bg-emerald-500/15 text-emerald-200" : "bg-amber-500/10 text-amber-100"}`}>{ok ? good : bad}</span>;
}

function Feedback({ state }: { state: SaveState }) {
  if (!state.loading && !state.error && !state.success) return null;
  if (state.loading) return <div className="mt-3 text-sm text-amber-100">{state.status || "Working..."}</div>;
  return <div className={`mt-3 text-sm ${state.error ? "text-rose-200" : "text-emerald-200"}`}>{state.error || state.success}</div>;
}

function SaveBar({ state }: { state: SaveState }) {
  return (
    <div className="flex flex-wrap items-center gap-3 border-t border-zinc-800 pt-5">
      <button type="submit" className="inline-flex h-10 items-center gap-2 rounded-lg bg-emerald-500 px-4 text-sm font-semibold text-zinc-950 hover:bg-emerald-400" disabled={state.loading}>
        <Save className="h-4 w-4" />
        {state.loading ? "Saving..." : "Save"}
      </button>
      {state.loading ? <span className="text-sm text-amber-100">{state.status || "Saving..."}</span> : null}
      {state.success ? <span className="text-sm text-emerald-200">{state.success}</span> : null}
      {state.error ? <span className="text-sm text-rose-200">{state.error}</span> : null}
    </div>
  );
}

function AdvancedList({ title, rows }: { title: string; rows: Array<{ key: string; value: string; source: string }> }) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/35 p-4">
      <div className="flex items-center gap-2 font-medium text-white">
        <Bell className="h-4 w-4 text-zinc-400" />
        {title}
      </div>
      <div className="mt-4 max-h-[32rem] overflow-auto rounded-lg border border-zinc-800">
        {rows.map((row) => (
          <div key={row.key} className="grid gap-1 border-b border-zinc-800 px-3 py-2 text-sm last:border-0">
            <div className="break-all font-mono text-zinc-200">{row.key}</div>
            <div className="break-all text-xs text-zinc-500">{row.value || row.source}</div>
          </div>
        ))}
        {rows.length ? null : <div className="px-3 py-6 text-center text-sm text-zinc-500">No settings found.</div>}
      </div>
    </div>
  );
}
