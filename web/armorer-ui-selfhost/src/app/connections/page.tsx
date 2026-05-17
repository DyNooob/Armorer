"use client";

import Link from "next/link";
import { type ComponentType, type FormEvent, type ReactNode, useEffect, useMemo, useState } from "react";
import {
  Cable,
  CheckCircle2,
  DatabaseZap,
  KeyRound,
  Lock,
  MessageCircle,
  RefreshCw,
  Save,
  ShieldCheck,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { authorizedFetch } from "@/lib/authed-fetch";
import { CodexLoginCard } from "@/components/codex-login-card";
import { loadInitialUiToken } from "@/lib/ui-token";

type VaultPayload = {
  ok: boolean;
  brand: string;
  vault?: {
    storage?: { healthy?: boolean; encrypted?: boolean; path?: string };
    custom_secrets?: Array<{ key: string; label: string; description?: string; updated_at?: string }>;
    counts?: { secrets?: number; model_credentials?: number; custom_secrets?: number };
  };
  llm?: {
    provider: string;
    model: string;
    required_key: string;
    credential_present: boolean;
    codex_auth_present?: boolean;
    provider_model_choices: Record<string, string[]>;
    provider_default_models: Record<string, string>;
  };
  channels?: {
    enabled: string[];
    catalog: Array<{
      key: string;
      name: string;
      description: string;
      setupMode: string;
      implemented?: boolean;
      configured: boolean;
      paired: boolean;
      pairable: boolean;
      pairingInstructions?: string;
      credentials: Array<{ key: string; label: string; secretKey: string; required: boolean }>;
      credential_status: Record<string, boolean>;
      active_pairing?: { code?: string; status?: string } | null;
    }>;
    destinations: Array<Record<string, unknown>>;
  };
  runtime?: {
    ok: boolean;
    storage?: { healthy?: boolean; encrypted?: boolean };
    model?: { ready?: boolean };
    telegram?: { ready?: boolean };
    gateway?: { ready?: boolean; mode?: string; status?: string };
  };
  message?: string;
};

type SaveState = { loading: boolean; error: string; success: string; status?: string };
type LlmValidationResult = { ok: boolean; status: string; message: string };

const emptySave: SaveState = { loading: false, error: "", success: "" };
const tabs: Array<{ id: "models" | "channels" | "secrets" | "connected" | "runtime"; label: string; icon: ComponentType<{ className?: string }> }> = [
  { id: "models", label: "Model Credentials", icon: KeyRound },
  { id: "channels", label: "Channels", icon: MessageCircle },
  { id: "secrets", label: "Custom Secrets", icon: Lock },
  { id: "connected", label: "Connected Items", icon: Cable },
  { id: "runtime", label: "Runtime", icon: DatabaseZap },
];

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

function isVaultPayload(value: unknown): value is VaultPayload {
  const body = recordValue(value);
  return Boolean(body && (recordValue(body.vault) || recordValue(body.llm) || recordValue(body.runtime)));
}

function syncResultFromPayload(payload: unknown): { ok?: boolean; message?: string } {
  const body = recordValue(payload) || {};
  const sync = recordValue(body.sync);
  const warnings = Array.isArray(sync?.warnings) ? sync.warnings.map(String).filter(Boolean) : [];
  const message = String(sync?.message || body.message || "").trim();
  return {
    ok: typeof sync?.ok === "boolean" ? sync.ok : typeof body.ok === "boolean" ? body.ok : undefined,
    message: [message, warnings.length ? `Warning: ${warnings[0]}` : ""].filter(Boolean).join(" ") || undefined,
  };
}

export default function ConnectionsPage() {
  const [payload, setPayload] = useState<VaultPayload | null>(null);
  const [token, setToken] = useState("");
  const [activeTab, setActiveTab] = useState<"models" | "channels" | "secrets" | "connected" | "runtime">("models");
  const [save, setSave] = useState<Record<string, SaveState>>({});
  const [modelForm, setModelForm] = useState({ provider: "", model: "", apiKey: "" });
  const [codexLoginJobId, setCodexLoginJobId] = useState("");
  const [telegramToken, setTelegramToken] = useState("");
  const [secretForm, setSecretForm] = useState({ name: "", value: "", description: "" });

  const feedback = (key: string) => save[key] || emptySave;
  const clearFeedback = (key: string) => {
    setSave((current) => current[key] ? { ...current, [key]: emptySave } : current);
  };

  const load = async () => {
    const currentToken = token || (await loadInitialUiToken());
    const res = await authorizedFetch("/api/vault", { cache: "no-store" }, { token: currentToken, onTokenChange: setToken });
    const next = await res.json();
    setPayload(next);
    setModelForm((current) => ({
      provider: current.provider || next.llm?.provider || "openai-codex",
      model: current.model || next.llm?.model || next.llm?.provider_default_models?.[next.llm?.provider || "openai-codex"] || "",
      apiKey: "",
    }));
  };

  useEffect(() => {
    void loadInitialUiToken().then(setToken);
    void load();
    const timer = window.setInterval(() => void load(), 10000);
    return () => window.clearInterval(timer);
  }, []);

  const providerChoices = useMemo(() => Object.keys(payload?.llm?.provider_model_choices || {}), [payload]);
  const modelChoices = payload?.llm?.provider_model_choices?.[modelForm.provider] || [];
  const telegram = payload?.channels?.catalog?.find((channel) => channel.key === "telegram");
  const lockedChannels = (payload?.channels?.catalog || []).filter((channel) => channel.key !== "telegram");
  const selectedProviderRequiresHostedValidation = requiresHostedProviderValidation(modelForm.provider);

  const submitModel = async (event: FormEvent) => {
    event.preventDefault();
    await runAction("model", async () => {
      const body = { provider: modelForm.provider, model: modelForm.model, api_key: modelForm.apiKey };
      const requiresValidation = requiresHostedProviderValidation(modelForm.provider);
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
      const next = await res.json();
      if (!res.ok || next.ok === false) throw new Error(next.message || "Could not save model credential.");
      setPayload(next);
      setModelForm((current) => ({ ...current, apiKey: "" }));
      return requiresValidation ? "Model credential validated and saved in Armorer Vault." : "Model credential saved in Armorer Vault.";
    }, requiresHostedProviderValidation(modelForm.provider) ? "Validating model credential..." : "Saving model setup...");
  };

  const startCodexLogin = async () => {
    await runAction("model", async () => {
      const res = await authorizedFetch("/api/settings/codex-login/start", { method: "POST" }, { token, onTokenChange: setToken });
      const next = await res.json();
      if (!res.ok || next.ok === false || !next.job_id) throw new Error(next.message || "Could not start Codex login.");
      setCodexLoginJobId(String(next.job_id));
      localStorage.setItem("armorer.activeJobId", String(next.job_id));
      return next.message || "Codex login started. Open the job output for the device code.";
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
      const next = await res.json();
      if (!res.ok || next.ok === false) throw new Error(next.message || "Could not save Telegram settings.");
      setPayload(next);
      setTelegramToken("");
      return "Telegram settings saved.";
    });
  };

  const startPairing = async () => {
    if (telegramToken.trim()) await saveTelegram();
    await runAction("pair", async () => {
      const res = await authorizedFetch("/api/vault/channels/telegram/pair", { method: "POST" }, { token, onTokenChange: setToken });
      const next = await res.json();
      if (!res.ok || next.ok === false) throw new Error(next.message || "Could not start Telegram pairing.");
      await load();
      return next.message || "Pairing code created.";
    });
  };

  const syncTelegram = async () => {
    await runAction("sync", async () => {
      const res = await authorizedFetch("/api/vault/channels/telegram/sync", { method: "POST" }, { token, onTokenChange: setToken });
      const next = await res.json();
      const sync = syncResultFromPayload(next);
      if (!res.ok || sync.ok === false) throw new Error(sync.message || "Could not check Telegram messages.");
      if (isVaultPayload(next)) {
        setPayload(next);
      } else {
        await load();
      }
      return sync.message || "Telegram messages checked.";
    });
  };

  const unpairTelegram = async () => {
    await runAction("unpair", async () => {
      const res = await authorizedFetch("/api/vault/channels/telegram/unpair", { method: "POST" }, { token, onTokenChange: setToken });
      const next = await res.json();
      if (!res.ok || next.ok === false) throw new Error(next.message || "Could not unpair Telegram.");
      await load();
      return next.message || "Telegram unpaired.";
    });
  };

  const submitSecret = async (event: FormEvent) => {
    event.preventDefault();
    await runAction("secret", async () => {
      const res = await authorizedFetch(
        "/api/vault/secrets",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(secretForm),
        },
        { token, onTokenChange: setToken },
      );
      const next = await res.json();
      if (!res.ok || next.ok === false) throw new Error(next.message || "Could not save custom secret.");
      setPayload(next);
      setSecretForm({ name: "", value: "", description: "" });
      return "Custom secret saved.";
    });
  };

  const deleteSecret = async (key: string) => {
    await runAction(`delete-${key}`, async () => {
      const res = await authorizedFetch(`/api/vault/secrets?key=${encodeURIComponent(key)}`, { method: "DELETE" }, { token, onTokenChange: setToken });
      const next = await res.json();
      if (!res.ok || next.ok === false) throw new Error(next.message || "Could not delete custom secret.");
      setPayload(next);
      return "Custom secret deleted.";
    });
  };

  async function runAction(key: string, action: () => Promise<string>, status = "Working...") {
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
  }

  return (
    <div className="text-zinc-100">
      <div className="flex w-full flex-col gap-5">
        <header className="flex flex-col gap-4 border-b border-zinc-800 pb-6 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <div className="flex items-center gap-2 text-sm font-medium text-emerald-300">
              <ShieldCheck className="h-4 w-4" />
              Armorer Vault
            </div>
            <h1 className="mt-2 text-3xl font-semibold tracking-normal text-white">Connections</h1>
            <p className="mt-2 max-w-2xl text-sm leading-6 text-zinc-400">
              Manage model credentials, Telegram access, custom secrets, and Vault runtime readiness from one place.
            </p>
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <HealthPill label="Vault" ok={payload?.vault?.storage?.healthy} />
            <HealthPill label="Model" ok={payload?.runtime?.model?.ready} />
            <HealthPill label="Telegram" ok={payload?.runtime?.telegram?.ready} />
            <HealthPill label="Gateway" ok={payload?.runtime?.gateway?.ready} warn />
          </div>
        </header>

        <div className="scrollbar-soft flex gap-2 overflow-x-auto pb-2">
          {tabs.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setActiveTab(id)}
              className={`inline-flex h-10 shrink-0 items-center gap-2 rounded-lg border px-3 text-sm font-medium transition ${
                activeTab === id
                  ? "border-emerald-500/40 bg-emerald-500/12 text-emerald-100"
                  : "border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:text-zinc-100"
              }`}
            >
              <Icon className="h-4 w-4" />
              {label}
            </button>
          ))}
        </div>

        {activeTab === "models" ? (
          <section className={sectionClass()}>
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-lg font-semibold text-white">Model Credentials</h2>
                <p className="mt-1 text-sm text-zinc-400">Armorer agent reads provider credentials from Armorer Vault.</p>
              </div>
              <StatusBadge ok={payload?.llm?.credential_present} good="Credential ready" bad="Needs credential" />
            </div>
            <form onSubmit={submitModel} className="mt-5 grid gap-4 lg:grid-cols-[1fr_1fr_1.3fr_auto] lg:items-end">
              <Field label="Provider">
                <select
                  className={inputClass()}
                  value={modelForm.provider}
                  onChange={(event) => {
                    const provider = event.target.value;
                    clearFeedback("model");
                    setModelForm((current) => ({
                      ...current,
                      provider,
                      model: payload?.llm?.provider_default_models?.[provider] || payload?.llm?.provider_model_choices?.[provider]?.[0] || "",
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
                <select className={inputClass()} value={modelForm.model} onChange={(event) => {
                  clearFeedback("model");
                  setModelForm((current) => ({ ...current, model: event.target.value }));
                }}>
                  {modelChoices.map((model) => (
                    <option key={model} value={model}>
                      {model}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label={modelForm.provider === "openai-codex" ? "Codex auth" : selectedProviderRequiresHostedValidation ? payload?.llm?.required_key || "API key" : "Local auth"}>
                <input
                  className={inputClass()}
                  type="password"
                  value={modelForm.apiKey}
                  onChange={(event) => {
                    clearFeedback("model");
                    setModelForm((current) => ({ ...current, apiKey: event.target.value }));
                  }}
                  placeholder={modelForm.provider === "openai-codex" ? "Codex uses local auth" : selectedProviderRequiresHostedValidation ? payload?.llm?.credential_present ? "Already saved" : "Paste credential" : "No hosted key required"}
                  disabled={!selectedProviderRequiresHostedValidation}
                />
              </Field>
              <button type="submit" disabled={feedback("model").loading} className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-emerald-500 px-4 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500">
                <Save className="h-4 w-4" />
                {feedback("model").loading ? "Saving..." : "Save"}
              </button>
            </form>
            {modelForm.provider === "openai-codex" ? (
              <div className={`mt-3 rounded-lg border px-4 py-3 text-sm leading-6 ${payload?.llm?.codex_auth_present ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-100" : "border-amber-500/30 bg-amber-500/10 text-amber-100"}`}>
                {payload?.llm?.codex_auth_present ? (
                  "Codex auth is available."
                ) : (
                  <div className="space-y-3">
                    <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                      <div>Start Codex device auth here, then use the code shown below.</div>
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
        ) : null}

        {activeTab === "channels" ? (
          <section className={sectionClass()}>
            <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
              <div>
                <h2 className="text-lg font-semibold text-white">Channels</h2>
                <p className="mt-1 text-sm text-zinc-400">Telegram is live in V1. Other channels are locked until their runtime adapters ship.</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={syncTelegram} className="inline-flex h-10 items-center gap-2 rounded-lg border border-zinc-800 px-3 text-sm text-zinc-200 hover:border-zinc-700">
                  <RefreshCw className="h-4 w-4" />
                  Check Messages
                </button>
                <button type="button" onClick={unpairTelegram} className="inline-flex h-10 items-center gap-2 rounded-lg border border-zinc-800 px-3 text-sm text-zinc-200 hover:border-zinc-700">
                  <Trash2 className="h-4 w-4" />
                  Unpair
                </button>
              </div>
            </div>

            <div className="mt-5 grid gap-4 lg:grid-cols-[1.1fr_0.9fr]">
              <div className="rounded-xl border border-zinc-800 bg-zinc-900/35 p-4">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="font-medium text-white">Telegram</div>
                    <p className="mt-1 text-sm leading-6 text-zinc-400">{telegram?.description || "Bot token with one-time chat pairing."}</p>
                  </div>
                  <StatusBadge ok={telegram?.paired} good="Paired" bad={telegram?.configured ? "Ready to pair" : "Needs token"} />
                </div>
                <div className="mt-4 grid gap-3 lg:grid-cols-[1fr_auto_auto] lg:items-end">
                  <Field label="Bot token">
                    <input
                      className={inputClass()}
                      type="password"
                      value={telegramToken}
                      onChange={(event) => setTelegramToken(event.target.value)}
                      placeholder={telegram?.configured ? "Already saved" : "Paste bot token"}
                    />
                  </Field>
                  <button type="button" onClick={saveTelegram} className="inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-zinc-700 px-3 text-sm text-zinc-100 hover:border-emerald-500/50">
                    <Save className="h-4 w-4" />
                    Save
                  </button>
                  <button type="button" onClick={startPairing} className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-emerald-500 px-3 text-sm font-semibold text-zinc-950 hover:bg-emerald-400">
                    <MessageCircle className="h-4 w-4" />
                    Start Pairing
                  </button>
                </div>
                {telegram?.active_pairing?.code ? (
                  <div className="mt-5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-4">
                    <div className="text-xs font-semibold uppercase tracking-[0.18em] text-emerald-200">Send this code to the bot</div>
                    <div className="mt-2 font-mono text-5xl font-black tracking-[0.2em] text-white">{telegram.active_pairing.code}</div>
                    <p className="mt-2 text-sm text-emerald-100">{telegram.pairingInstructions}</p>
                  </div>
                ) : null}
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
        ) : null}

        {activeTab === "secrets" ? (
          <section className={sectionClass()}>
            <h2 className="text-lg font-semibold text-white">Custom Secrets</h2>
            <p className="mt-1 text-sm text-zinc-400">Store reusable encrypted values for future Armorer workflows.</p>
            <form onSubmit={submitSecret} className="mt-5 grid gap-4 lg:grid-cols-[1fr_1.2fr_1fr_auto] lg:items-end">
              <Field label="Name">
                <input className={inputClass()} value={secretForm.name} onChange={(event) => setSecretForm((current) => ({ ...current, name: event.target.value }))} placeholder="Linear token" />
              </Field>
              <Field label="Value">
                <input className={inputClass()} type="password" value={secretForm.value} onChange={(event) => setSecretForm((current) => ({ ...current, value: event.target.value }))} placeholder="Paste secret" />
              </Field>
              <Field label="Description">
                <input className={inputClass()} value={secretForm.description} onChange={(event) => setSecretForm((current) => ({ ...current, description: event.target.value }))} placeholder="Optional" />
              </Field>
              <button type="submit" className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-emerald-500 px-4 text-sm font-semibold text-zinc-950 hover:bg-emerald-400">
                <Save className="h-4 w-4" />
                Save
              </button>
            </form>
            <Feedback state={feedback("secret")} />
            <div className="mt-5 grid gap-3">
              {(payload?.vault?.custom_secrets || []).map((secret) => (
                <div key={secret.key} className="flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-900/35 p-4 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <div className="font-medium text-white">{secret.label || secret.key}</div>
                    <div className="mt-1 break-all font-mono text-xs text-zinc-500">{secret.key}</div>
                    {secret.description ? <div className="mt-1 text-sm text-zinc-400">{secret.description}</div> : null}
                  </div>
                  <button type="button" onClick={() => void deleteSecret(secret.key)} className="inline-flex h-9 items-center justify-center gap-2 rounded-lg border border-zinc-800 px-3 text-sm text-zinc-300 hover:border-rose-500/50 hover:text-rose-100">
                    <Trash2 className="h-4 w-4" />
                    Delete
                  </button>
                </div>
              ))}
              {payload?.vault?.custom_secrets?.length ? null : <EmptyState icon={Lock} title="No custom secrets yet" body="Add a custom secret when a workflow needs a reusable credential outside model and channel setup." />}
            </div>
          </section>
        ) : null}

        {activeTab === "connected" ? (
          <section className={sectionClass()}>
            <h2 className="text-lg font-semibold text-white">Connected Items</h2>
            <p className="mt-1 text-sm text-zinc-400">V1 tracks model credentials, Telegram destinations, and custom secrets. Third-party app accounts are V2.</p>
            <div className="mt-5 grid gap-3 md:grid-cols-3">
              <Metric label="Model credentials" value={payload?.vault?.counts?.model_credentials || 0} />
              <Metric label="Custom secrets" value={payload?.vault?.counts?.custom_secrets || 0} />
              <Metric label="Telegram destinations" value={payload?.channels?.destinations?.length || 0} />
            </div>
          </section>
        ) : null}

        {activeTab === "runtime" ? (
          <section className={sectionClass()}>
            <h2 className="text-lg font-semibold text-white">Runtime</h2>
            <p className="mt-1 text-sm text-zinc-400">Armorer Vault reports storage, model, Telegram, and gateway health independently.</p>
            <div className="mt-5 grid gap-3 md:grid-cols-2">
              <RuntimeRow label="Encrypted storage" ok={payload?.runtime?.storage?.healthy} detail={payload?.vault?.storage?.path || ""} />
              <RuntimeRow label="Model credential" ok={payload?.runtime?.model?.ready} detail={payload?.llm?.provider || "unconfigured"} />
              <RuntimeRow label="Telegram channel" ok={payload?.runtime?.telegram?.ready} detail={telegram?.paired ? "destination paired" : "not paired"} />
              <RuntimeRow label="Gateway" ok={payload?.runtime?.gateway?.ready} detail={payload?.runtime?.gateway?.status || payload?.runtime?.gateway?.mode || "unavailable"} warn />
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

function HealthPill({ label, ok, warn = false }: { label: string; ok?: boolean; warn?: boolean }) {
  const Icon = ok ? CheckCircle2 : warn ? TriangleAlert : TriangleAlert;
  return (
    <div className={`rounded-lg border px-3 py-2 ${ok ? "border-emerald-500/30 bg-emerald-500/10" : warn ? "border-amber-500/25 bg-amber-500/10" : "border-zinc-800 bg-zinc-900/70"}`}>
      <div className="flex items-center gap-2 text-xs font-medium text-zinc-300">
        <Icon className={`h-4 w-4 ${ok ? "text-emerald-300" : warn ? "text-amber-300" : "text-zinc-500"}`} />
        {label}
      </div>
      <div className={`mt-1 text-sm font-semibold ${ok ? "text-emerald-100" : warn ? "text-amber-100" : "text-zinc-400"}`}>{ok ? "Healthy" : warn ? "Pending" : "Needs setup"}</div>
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

function EmptyState({ icon: Icon, title, body }: { icon: ComponentType<{ className?: string }>; title: string; body: string }) {
  return (
    <div className="rounded-lg border border-dashed border-zinc-800 p-6 text-center">
      <Icon className="mx-auto h-6 w-6 text-zinc-500" />
      <div className="mt-3 font-medium text-zinc-200">{title}</div>
      <p className="mx-auto mt-1 max-w-md text-sm leading-6 text-zinc-500">{body}</p>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/35 p-4">
      <div className="text-sm text-zinc-500">{label}</div>
      <div className="mt-2 text-2xl font-semibold text-white">{value}</div>
    </div>
  );
}

function RuntimeRow({ label, ok, detail, warn = false }: { label: string; ok?: boolean; detail: string; warn?: boolean }) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/35 p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="font-medium text-white">{label}</div>
        <StatusBadge ok={ok} good="Healthy" bad={warn ? "Pending" : "Needs setup"} />
      </div>
      <div className="mt-2 break-all text-sm text-zinc-500">{detail || "No detail available"}</div>
    </div>
  );
}
