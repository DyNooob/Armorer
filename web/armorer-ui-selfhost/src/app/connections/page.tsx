"use client";

import { type ComponentType, type FormEvent, type ReactNode, useEffect, useMemo, useState } from "react";
import {
  Cable,
  CheckCircle2,
  Copy,
  DatabaseZap,
  ExternalLink,
  CircleHelp,
  KeyRound,
  Lock,
  MessageCircle,
  PlugZap,
  RefreshCw,
  Save,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import { useSearchParams } from "next/navigation";
import { authorizedFetch } from "@/lib/authed-fetch";
import { CodexLoginCard } from "@/components/codex-login-card";
import { loadInitialUiToken } from "@/lib/ui-token";

type VaultPayload = {
  ok: boolean;
  brand: string;
  vault?: {
    storage?: { healthy?: boolean; encrypted?: boolean; path?: string };
    custom_secrets?: Array<{ key: string; label: string; description?: string; updated_at?: string }>;
    counts?: { secrets?: number; model_credentials?: number; custom_secrets?: number; connections?: number; connection_grants?: number };
  };
  installed_agent_credentials?: {
    count?: number;
    configured_count?: number;
    agents_with_credentials?: number;
    note?: string;
    agents?: Array<{
      alias: string;
      agent_id?: string;
      name?: string;
      credentials: Array<InstalledAgentCredential>;
    }>;
    credentials?: Array<InstalledAgentCredential & { agent_alias?: string; agent_id?: string }>;
  };
  connections?: {
    catalog: Array<ConnectionProvider>;
    connections: Array<ConnectionAccount>;
    grants: Array<ConnectionGrant>;
    counts: { oauth_clients?: number; connections?: number; grants?: number };
  };
  llm?: {
    provider: string;
    model: string;
    required_key: string;
    credential_present: boolean;
    codex_auth_present?: boolean;
    codex_auth_usable?: boolean;
    codex_auth_reason?: string;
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

type InstalledAgentCredential = {
  env_key: string;
  vault_key: string;
  configured: boolean;
  service?: string;
  description?: string;
};

type ConnectionGrant = {
  id: string;
  connection_id: string;
  grantee_type: string;
  grantee_id: string;
  access: string;
  scopes: string[];
  tools: string[];
  default_for_provider?: boolean;
};

type ConnectionAccount = {
  id: string;
  provider: string;
  oauth_client_id?: string;
  oauth_client_label?: string;
  account_label: string;
  account_id: string;
  scopes: string[];
  capabilities: string[];
  health?: { ok?: boolean; message?: string; checked_at?: string };
  grants?: ConnectionGrant[];
  expires_at?: string;
};

type OAuthClient = {
  id: string;
  provider: string;
  label: string;
  client_id: string;
  redirect_uri: string;
  configured: boolean;
  default_for_provider?: boolean;
  created_at?: string;
  updated_at?: string;
};

type ConnectionProvider = {
  key: string;
  name: string;
  description: string;
  implemented: boolean;
  default_scopes: string[];
  optional_scopes: string[];
  capabilities: string[];
  tools: string[];
  configured: boolean;
  auth_type?: "oauth_user_owned" | "api_token";
  oauth_client?: { client_id: string; redirect_uri: string; configured: boolean } | null;
  oauth_clients?: OAuthClient[];
  connected_accounts: ConnectionAccount[];
};

type InstalledAgent = {
  alias: string;
  agent_id?: string;
  name?: string;
};

type ConnectionGrantForm = {
  target: "armorer" | "installed";
  agentId: string;
  tools: string[];
  defaultForProvider: boolean;
};

type ConnectionForm = {
  label: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  includeSend: boolean;
  includeDrive: boolean;
  includeSheets: boolean;
  includeCalendar: boolean;
  grantAgent: string;
  defaultForProvider: boolean;
  token: string;
};

type SaveState = { loading: boolean; error: string; success: string; status?: string };
type LlmValidationResult = { ok: boolean; status: string; message: string };

const emptySave: SaveState = { loading: false, error: "", success: "" };
const tabs: Array<{ id: "models" | "channels" | "secrets" | "connected" | "runtime"; label: string; icon: ComponentType<{ className?: string }> }> = [
  { id: "models", label: "Model Credentials", icon: KeyRound },
  { id: "channels", label: "Channels", icon: MessageCircle },
  { id: "secrets", label: "Secrets", icon: Lock },
  { id: "connected", label: "Connections", icon: Cable },
  { id: "runtime", label: "Runtime", icon: DatabaseZap },
];

const oauthFieldHelp = {
  appLabel: "A friendly name only Armorer uses, like Personal Gmail or Ops Notion. This becomes the OAuth app tab label.",
  redirectUri: "Copy this exact URL into the OAuth app settings in Google Cloud or Notion. The provider sends users back here after approval.",
  clientId: "The public identifier for the OAuth app you created with the provider. It is safe to display, but Armorer still stores it with the app config.",
  clientSecret: "The private secret for that OAuth app. Armorer encrypts it in Vault and never shows it again after saving.",
  defaultApp: "Use this OAuth app when Armorer needs a provider default and no specific app was selected.",
  notionToken: "Paste the secret token from a Notion internal integration. Armorer encrypts it in Vault and uses it only for approved Notion tools.",
};

const googleScopes = {
  gmailRead: "https://www.googleapis.com/auth/gmail.readonly",
  gmailSend: "https://www.googleapis.com/auth/gmail.send",
  driveRead: "https://www.googleapis.com/auth/drive.metadata.readonly",
  driveWrite: "https://www.googleapis.com/auth/drive.file",
  sheetsRead: "https://www.googleapis.com/auth/spreadsheets.readonly",
  sheetsWrite: "https://www.googleapis.com/auth/spreadsheets",
  calendarRead: "https://www.googleapis.com/auth/calendar.events.readonly",
  calendarWrite: "https://www.googleapis.com/auth/calendar.events",
};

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

function providerConnectionSummary(provider: ConnectionProvider): string {
  if (!provider.implemented) return "Coming soon";
  if (provider.auth_type === "api_token") {
    const workspaceCount = provider.connected_accounts.length;
    return `${workspaceCount} workspace${workspaceCount === 1 ? "" : "s"}`;
  }
  if (provider.oauth_clients?.length) {
    return `${provider.oauth_clients.length} apps · ${provider.connected_accounts.length} accounts`;
  }
  return "Available";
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

export default function ConnectionsPage() {
  const searchParams = useSearchParams();
  const [payload, setPayload] = useState<VaultPayload | null>(null);
  const [token, setToken] = useState("");
  const [activeTab, setActiveTab] = useState<"models" | "channels" | "secrets" | "connected" | "runtime">("models");
  const [save, setSave] = useState<Record<string, SaveState>>({});
  const [modelForm, setModelForm] = useState({ provider: "", model: "", apiKey: "" });
  const [codexLoginJobId, setCodexLoginJobId] = useState("");
  const [telegramToken, setTelegramToken] = useState("");
  const [secretForm, setSecretForm] = useState({ name: "", value: "", description: "" });
  const [connectionForms, setConnectionForms] = useState<Record<string, ConnectionForm>>({});
  const [grantForms, setGrantForms] = useState<Record<string, ConnectionGrantForm>>({});
  const [installedAgents, setInstalledAgents] = useState<InstalledAgent[]>([]);
  const [selectedConnectionKey, setSelectedConnectionKey] = useState("gmail");
  const [connectionModalKey, setConnectionModalKey] = useState<string | null>(null);
  const [selectedOAuthClientIds, setSelectedOAuthClientIds] = useState<Record<string, string>>({});
  const [newOAuthAppOpen, setNewOAuthAppOpen] = useState<Record<string, boolean>>({});
  const [providerModalTabs, setProviderModalTabs] = useState<Record<string, "how" | "apps" | "accounts" | "grants">>({});
  const [accountDetailTabs, setAccountDetailTabs] = useState<Record<string, "overview" | "permissions" | "grants" | "diagnostics">>({});

  const feedback = (key: string) => save[key] || emptySave;
  const clearFeedback = (key: string) => {
    setSave((current) => current[key] ? { ...current, [key]: emptySave } : current);
  };

  const load = async () => {
    const currentToken = token || (await loadInitialUiToken());
    const res = await authorizedFetch("/api/vault", { cache: "no-store" }, { token: currentToken, onTokenChange: setToken });
    const next = await res.json();
    setPayload(next);
    void loadInstalledAgents(currentToken);
    setModelForm((current) => ({
      provider: current.provider || next.llm?.provider || "openai-codex",
      model: current.model || next.llm?.model || next.llm?.provider_default_models?.[next.llm?.provider || "openai-codex"] || "",
      apiKey: "",
    }));
    setConnectionForms((current) => {
      const origin = typeof window === "undefined" ? "http://127.0.0.1:3099" : window.location.origin;
      const forms = { ...current };
      for (const provider of next.connections?.catalog || []) {
        if (!provider.implemented) continue;
        const oauthClients = provider.oauth_clients?.length ? provider.oauth_clients : provider.oauth_client ? [{ ...provider.oauth_client, id: `${provider.key}_default`, provider: provider.key, label: `${provider.name} OAuth App`, default_for_provider: true }] : [];
        forms[newOAuthClientFormKey(provider.key)] = forms[newOAuthClientFormKey(provider.key)] || {
          label: "",
          clientId: "",
          clientSecret: "",
          redirectUri: `${origin}/api/vault/connections/oauth/callback`,
          includeSend: false,
          includeDrive: false,
          includeSheets: false,
          includeCalendar: false,
          grantAgent: "",
          defaultForProvider: oauthClients.length === 0,
          token: "",
        };
        for (const client of oauthClients) {
          forms[client.id] = {
            label: forms[client.id]?.label || client.label || `${provider.name} OAuth App`,
            clientId: forms[client.id]?.clientId || client.client_id || "",
            clientSecret: forms[client.id]?.clientSecret || "",
            redirectUri: forms[client.id]?.redirectUri || client.redirect_uri || `${origin}/api/vault/connections/oauth/callback`,
            includeSend: forms[client.id]?.includeSend || false,
            includeDrive: forms[client.id]?.includeDrive || false,
            includeSheets: forms[client.id]?.includeSheets || false,
            includeCalendar: forms[client.id]?.includeCalendar || false,
            grantAgent: forms[client.id]?.grantAgent || "",
            defaultForProvider: forms[client.id]?.defaultForProvider ?? Boolean(client.default_for_provider),
            token: forms[client.id]?.token || "",
          };
        }
      }
      return forms;
    });
    setGrantForms((current) => {
      const forms = { ...current };
      for (const connection of next.connections?.connections || []) {
        const provider = next.connections?.catalog?.find((item: ConnectionProvider) => item.key === connection.provider);
        if (!provider) continue;
        const existingArmorerGrant = connection.grants?.find((grant: ConnectionGrant) => grant.grantee_type === "armorer_agent" && grant.grantee_id === "armorer");
        forms[connection.id] = forms[connection.id] || {
          target: "armorer",
          agentId: "",
          tools: existingArmorerGrant?.tools?.length ? existingArmorerGrant.tools : defaultGrantTools(provider, connection),
          defaultForProvider: Boolean(existingArmorerGrant?.default_for_provider),
        };
      }
      return forms;
    });
    setSelectedOAuthClientIds((current) => {
      const selected = { ...current };
      for (const provider of next.connections?.catalog || []) {
        if (!provider.implemented || selected[provider.key]) continue;
        const oauthClients = provider.oauth_clients || [];
        const defaultClient = oauthClients.find((client: OAuthClient) => client.default_for_provider) || oauthClients[0];
        if (defaultClient) selected[provider.key] = defaultClient.id;
      }
      return selected;
    });
  };

  const loadInstalledAgents = async (currentToken: string) => {
    try {
      const res = await authorizedFetch("/api/agents/installed", { cache: "no-store" }, { token: currentToken, onTokenChange: setToken });
      const next = await res.json();
      if (res.ok && next?.ok !== false) setInstalledAgents(Array.isArray(next.agents) ? next.agents : []);
    } catch {
      setInstalledAgents([]);
    }
  };

  useEffect(() => {
    void loadInitialUiToken().then(setToken);
    void load();
    const timer = window.setInterval(() => void load(), 10000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const tab = searchParams.get("tab");
    if (tab === "models" || tab === "channels" || tab === "secrets" || tab === "connected" || tab === "runtime") setActiveTab(tab);
  }, [searchParams]);

  useEffect(() => {
    if (!connectionModalKey) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setConnectionModalKey(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [connectionModalKey]);

  const providerChoices = useMemo(() => Object.keys(payload?.llm?.provider_model_choices || {}), [payload]);
  const modelChoices = payload?.llm?.provider_model_choices?.[modelForm.provider] || [];
  const telegram = payload?.channels?.catalog?.find((channel) => channel.key === "telegram");
  const lockedChannels = (payload?.channels?.catalog || []).filter((channel) => channel.key !== "telegram");
  const selectedProviderRequiresHostedValidation = requiresHostedProviderValidation(modelForm.provider);
  const connectionCatalog = payload?.connections?.catalog || [];
  const activeConnectionProviders = connectionCatalog.filter((provider) => provider.implemented);
  const lockedConnectionProviders = connectionCatalog.filter((provider) => !provider.implemented);
  const selectedConnectionProvider = activeConnectionProviders.find((provider) => provider.key === selectedConnectionKey) || activeConnectionProviders[0] || null;
  const modalConnectionProvider = activeConnectionProviders.find((provider) => provider.key === connectionModalKey) || null;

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
      if (!res.ok || next.sync?.ok === false) throw new Error(next.sync?.message || "Could not check Telegram messages.");
      setPayload(next);
      return next.sync?.message || "Telegram messages checked.";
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

  const updateConnectionForm = (formKey: string, patch: Partial<ConnectionForm>) => {
    setConnectionForms((current) => ({ ...current, [formKey]: { ...connectionForm(formKey), ...patch } }));
  };

  const saveOAuthClient = async (provider: ConnectionProvider, formKey: string, client?: OAuthClient) => {
    const form = connectionForm(formKey);
    await runAction(`oauth-client-${formKey}`, async () => {
      const savedLabel = form.label || client?.label || `${provider.name} OAuth App`;
      const res = await authorizedFetch(
        "/api/vault/connections/oauth-client",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            oauth_client_id: client?.id,
            provider: provider.key,
            label: savedLabel,
            client_id: form.clientId,
            client_secret: form.clientSecret,
            redirect_uri: form.redirectUri,
            default_for_provider: form.defaultForProvider,
          }),
        },
        { token, onTokenChange: setToken },
      );
      const next = await res.json();
      if (!res.ok || next.ok === false) throw new Error(next.message || `Could not save ${provider.name} OAuth app.`);
      setPayload(next);
      const savedClient = next.connections?.catalog
        ?.find((item: ConnectionProvider) => item.key === provider.key)
        ?.oauth_clients?.find((item: OAuthClient) => client ? item.id === client.id : item.client_id === form.clientId && item.label === savedLabel);
      if (savedClient) {
        setSelectedOAuthClientIds((current) => ({ ...current, [provider.key]: savedClient.id }));
        setNewOAuthAppOpen((current) => ({ ...current, [provider.key]: false }));
      }
      updateConnectionForm(formKey, { clientSecret: "", label: client ? form.label : "", clientId: client ? form.clientId : "", defaultForProvider: client ? form.defaultForProvider : false });
      return `${provider.name} OAuth app saved.`;
    });
  };

  const deleteOAuthClient = async (client: OAuthClient) => {
    await runAction(`delete-oauth-client-${client.id}`, async () => {
      const res = await authorizedFetch(`/api/vault/connections/oauth-client?oauth_client_id=${encodeURIComponent(client.id)}`, { method: "DELETE" }, { token, onTokenChange: setToken });
      const next = await res.json();
      if (!res.ok || next.ok === false) throw new Error(next.message || "Could not delete OAuth app.");
      setPayload(next);
      return "OAuth app deleted.";
    });
  };

  const startOAuth = async (provider: ConnectionProvider, client?: OAuthClient) => {
    const oauthClients = provider.oauth_clients || [];
    const selectedClient = client || (oauthClients.length === 1 ? oauthClients[0] : oauthClients.find((item) => item.default_for_provider));
    if (!selectedClient) {
      setNewOAuthAppOpen((current) => ({ ...current, [provider.key]: true }));
      setSave((current) => ({ ...current, [`oauth-start-${provider.key}`]: { loading: false, error: "Choose an OAuth app before adding an account.", success: "" } }));
      return;
    }
    const form = connectionForm(selectedClient.id);
    const scopes = oauthScopesForConnection(provider, form);
    await runAction(`oauth-start-${selectedClient.id}`, async () => {
      const res = await authorizedFetch(
        "/api/vault/connections/oauth/start",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: provider.key, oauth_client_id: selectedClient.id, scopes }),
        },
        { token, onTokenChange: setToken },
      );
      const next = await res.json();
      if (!res.ok || next.ok === false) throw new Error(next.message || `Could not start ${provider.name} OAuth.`);
      window.location.href = String(next.auth_url || "");
      return `Opening ${provider.name} authorization.`;
    });
  };

  const saveTokenConnection = async (provider: ConnectionProvider, formKey: string) => {
    const form = connectionForm(formKey);
    await runAction(`token-connection-${provider.key}`, async () => {
      const res = await authorizedFetch(
        "/api/vault/connections/token",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: provider.key, label: form.label, token: form.token }),
        },
        { token, onTokenChange: setToken },
      );
      const next = await res.json();
      if (!res.ok || next.ok === false) throw new Error(next.message || `Could not connect ${provider.name}.`);
      setPayload(next);
      updateConnectionForm(formKey, { token: "" });
      return `${provider.name} connected.`;
    });
  };

  const testConnection = async (connection: ConnectionAccount) => {
    await runAction(`test-${connection.id}`, async () => {
      const res = await authorizedFetch(`/api/vault/connections/${encodeURIComponent(connection.id)}/test`, { method: "POST" }, { token, onTokenChange: setToken });
      const next = await res.json();
      if (!res.ok || next.ok === false) throw new Error(next.message || next.health?.message || "Connection test failed.");
      await load();
      return "Connection health check passed.";
    });
  };

  const deleteConnection = async (connection: ConnectionAccount) => {
    await runAction(`delete-connection-${connection.id}`, async () => {
      const res = await authorizedFetch(`/api/vault/connections/${encodeURIComponent(connection.id)}`, { method: "DELETE" }, { token, onTokenChange: setToken });
      const next = await res.json();
      if (!res.ok || next.ok === false) throw new Error(next.message || "Could not delete connection.");
      setPayload(next);
      return "Connection deleted.";
    });
  };

  const connectionGrantForm = (provider: ConnectionProvider, connection: ConnectionAccount): ConnectionGrantForm => {
    return grantForms[connection.id] || {
      target: "armorer",
      agentId: "",
      tools: defaultGrantTools(provider, connection),
      defaultForProvider: false,
    };
  };

  const updateGrantForm = (connectionId: string, patch: Partial<ConnectionGrantForm>) => {
    setGrantForms((current) => ({
      ...current,
      [connectionId]: { ...(current[connectionId] || { target: "armorer", agentId: "", tools: [], defaultForProvider: false }), ...patch },
    }));
  };

  const toggleGrantTool = (provider: ConnectionProvider, connection: ConnectionAccount, tool: string) => {
    if (!connectionSupportsTool(provider, connection, tool)) return;
    const form = connectionGrantForm(provider, connection);
    const tools = form.tools.includes(tool) ? form.tools.filter((item) => item !== tool) : [...form.tools, tool];
    updateGrantForm(connection.id, { tools });
  };

  const grantConnection = async (provider: ConnectionProvider, connection: ConnectionAccount) => {
    const form = connectionGrantForm(provider, connection);
    const target = form.target;
    const granteeId = target === "armorer" ? "armorer" : form.agentId.trim();
    if (!granteeId) {
      setSave((current) => ({ ...current, [`grant-${connection.id}`]: { loading: false, error: "Agent alias is required.", success: "" } }));
      return;
    }
    const tools = form.tools.filter((tool) => provider.tools.includes(tool));
    if (!tools.length) {
      setSave((current) => ({ ...current, [`grant-${connection.id}`]: { loading: false, error: "Select at least one permission.", success: "" } }));
      return;
    }
    const unavailableTool = tools.find((tool) => !connectionSupportsTool(provider, connection, tool));
    if (unavailableTool) {
      setSave((current) => ({
        ...current,
        [`grant-${connection.id}`]: {
          loading: false,
          error: grantUnavailableMessage(connection, unavailableTool),
          success: "",
        },
      }));
      return;
    }
    await runAction(`grant-${connection.id}`, async () => {
      const res = await authorizedFetch(
        `/api/vault/connections/${encodeURIComponent(connection.id)}/grants`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            grantee_type: target === "armorer" ? "armorer_agent" : "installed_agent",
            grantee_id: granteeId,
            access: grantAccessForTools(tools),
            scopes: scopesForTools(provider, connection, tools),
            tools,
            default_for_provider: form.defaultForProvider,
          }),
        },
        { token, onTokenChange: setToken },
      );
      const next = await res.json();
      if (!res.ok || next.ok === false) throw new Error(next.message || "Could not grant connection access.");
      setPayload(next);
      return target === "armorer" ? "Updated Armorer agent grant." : `Updated ${granteeId} grant.`;
    });
  };

  const revokeGrant = async (grant: ConnectionGrant) => {
    await runAction(`revoke-${grant.id}`, async () => {
      const res = await authorizedFetch(`/api/vault/connections/${encodeURIComponent(grant.connection_id)}/grants?grant_id=${encodeURIComponent(grant.id)}`, { method: "DELETE" }, { token, onTokenChange: setToken });
      const next = await res.json();
      if (!res.ok || next.ok === false) throw new Error(next.message || "Could not revoke grant.");
      setPayload(next);
      return "Grant revoked.";
    });
  };

  function connectionForm(provider: string) {
    const origin = typeof window === "undefined" ? "http://127.0.0.1:3099" : window.location.origin;
    return connectionForms[provider] || {
      label: "",
      clientId: "",
      clientSecret: "",
      redirectUri: `${origin}/api/vault/connections/oauth/callback`,
      includeSend: false,
      includeDrive: false,
      includeSheets: false,
      includeCalendar: false,
      grantAgent: "",
      defaultForProvider: false,
      token: "",
    };
  }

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
              <div className={`mt-3 rounded-lg border px-4 py-3 text-sm leading-6 ${payload?.llm?.codex_auth_usable ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-100" : "border-amber-500/30 bg-amber-500/10 text-amber-100"}`}>
                {payload?.llm?.codex_auth_usable ? (
                  "Codex auth is available."
                ) : payload?.llm?.codex_auth_present ? (
                  payload.llm.codex_auth_reason || "Codex auth needs to be refreshed."
                ) : (
                  <div className="space-y-3">
                    <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                      <div>Start Codex device auth here, then use the code shown below.</div>
                      <button
                        type="button"
                        onClick={() => void startCodexLogin()}
                        disabled={feedback("model").loading}
                        className="inline-flex h-9 items-center justify-center rounded-lg border border-amber-300/25 bg-amber-300/10 px-3 text-xs font-semibold text-amber-100 transition hover:bg-amber-300/15 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {feedback("model").loading ? "Starting..." : "Start Codex login"}
                      </button>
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
            <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
              <div>
                <h2 className="text-lg font-semibold text-white">Secrets</h2>
                <p className="mt-1 text-sm text-zinc-400">Review agent-scoped credentials and store reusable encrypted values for Armorer workflows.</p>
              </div>
              <div className="grid grid-cols-3 gap-2 sm:min-w-[360px]">
                <Metric label="Total" value={payload?.vault?.counts?.secrets || 0} compact />
                <Metric label="Agent scoped" value={payload?.installed_agent_credentials?.configured_count || 0} compact />
                <Metric label="Custom" value={payload?.vault?.counts?.custom_secrets || 0} compact />
              </div>
            </div>

            <div className="mt-5">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold uppercase tracking-[0.16em] text-zinc-500">Installed Agent Credentials</h3>
                  <p className="mt-1 text-sm text-zinc-400">Credentials assigned to installed agents are shown here redacted and supplied only to that agent runtime.</p>
                </div>
                <StatusBadge ok={(payload?.installed_agent_credentials?.configured_count || 0) > 0} good="Configured" bad="None" />
              </div>
              <div className="mt-3 grid gap-3">
                {(payload?.installed_agent_credentials?.agents || []).map((agent) => (
                  <div key={agent.alias} className="rounded-lg border border-zinc-800 bg-zinc-900/35 p-4">
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                      <div>
                        <div className="font-medium text-white">{agent.name || agent.alias}</div>
                        <div className="mt-1 font-mono text-xs text-zinc-500">{agent.alias}</div>
                      </div>
                      <span className="inline-flex w-fit items-center gap-1 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-xs text-emerald-100">
                        <ShieldCheck className="h-3.5 w-3.5" />
                        Agent scoped
                      </span>
                    </div>
                    <div className="mt-4 grid gap-2 md:grid-cols-2">
                      {agent.credentials.map((credential) => (
                        <div key={`${agent.alias}:${credential.env_key}:${credential.vault_key}`} className="rounded-lg border border-zinc-800/80 bg-zinc-950/45 p-3">
                          <div className="flex items-start justify-between gap-3">
                            <div>
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-medium text-zinc-100">{credential.service || "credential"}</span>
                                <span className="rounded-full border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-400">{credential.env_key}</span>
                              </div>
                              <div className="mt-2 break-all font-mono text-xs text-zinc-500">{credential.vault_key}</div>
                            </div>
                            <StatusBadge ok={credential.configured} good="Stored" bad="Missing" />
                          </div>
                          <div className="mt-3 font-mono text-xs text-zinc-600">value: [redacted]</div>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
                {payload?.installed_agent_credentials?.agents?.length ? null : (
                  <EmptyState icon={ShieldCheck} title="No installed agent credentials yet" body="When Guard captures an explicit credential assignment or setup saves an agent credential, it will appear here redacted." />
                )}
              </div>
            </div>

            <div className="mt-8 border-t border-zinc-800 pt-5">
              <h3 className="text-sm font-semibold uppercase tracking-[0.16em] text-zinc-500">Custom Secrets</h3>
              <p className="mt-1 text-sm text-zinc-400">Store reusable encrypted values that are not tied to one installed agent.</p>
            </div>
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
            <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
              <div>
                <h2 className="text-lg font-semibold text-white">Connections</h2>
                <p className="mt-1 max-w-2xl text-sm leading-6 text-zinc-400">
                  Connect tool accounts with provider OAuth apps or integration tokens. Armorer stores credentials in Armorer Vault, then grants access explicitly to Armorer or installed agents.
                </p>
              </div>
              <div className="grid grid-cols-3 gap-2 text-center">
                <Metric label="OAuth apps" value={payload?.connections?.counts?.oauth_clients || 0} compact />
                <Metric label="Accounts" value={payload?.connections?.counts?.connections || 0} compact />
                <Metric label="Grants" value={payload?.connections?.counts?.grants || 0} compact />
              </div>
            </div>

            <div className="mt-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              {[...activeConnectionProviders, ...lockedConnectionProviders].map((provider) => {
                const selected = selectedConnectionProvider?.key === provider.key;
                return (
                  <button
                    key={provider.key}
                    type="button"
                    onClick={() => {
                      if (!provider.implemented) return;
                      setSelectedConnectionKey(provider.key);
                      setConnectionModalKey(provider.key);
                    }}
                    disabled={!provider.implemented}
                    className={`group relative min-h-36 overflow-hidden rounded-xl border p-4 text-left transition ${
                      selected
                        ? "border-emerald-400/60 bg-emerald-500/10 shadow-[0_0_40px_rgba(16,185,129,0.08)]"
                        : provider.implemented
                          ? "border-zinc-800 bg-zinc-950/70 hover:border-emerald-500/35 hover:bg-zinc-900/70"
                          : "border-zinc-800 bg-zinc-950/35 opacity-65"
                    }`}
                  >
                    <div className="absolute inset-x-4 top-0 h-px bg-gradient-to-r from-transparent via-emerald-300/40 to-transparent opacity-0 transition group-hover:opacity-100" />
                    <div className="flex items-start justify-between gap-3">
                      <ProviderLogo provider={provider.key} locked={!provider.implemented} />
                      <span className={`rounded-full border px-2 py-1 text-[11px] font-medium ${provider.implemented ? "border-emerald-500/25 text-emerald-200" : "border-zinc-700 text-zinc-500"}`}>
                        {providerConnectionSummary(provider)}
                      </span>
                    </div>
                    <div className="mt-4 font-semibold text-white">{provider.name}</div>
                    <p className="mt-1 line-clamp-2 text-sm leading-6 text-zinc-500">{provider.description}</p>
                  </button>
                );
              })}
            </div>

            {modalConnectionProvider ? (
              <div
                className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 backdrop-blur-md sm:p-6"
                role="dialog"
                aria-modal="true"
                aria-label={`${modalConnectionProvider.name} connection setup`}
                onMouseDown={(event) => {
                  if (event.target === event.currentTarget) setConnectionModalKey(null);
                }}
              >
                <div className="scrollbar-soft max-h-[92vh] w-full max-w-6xl overflow-y-auto rounded-2xl border border-zinc-800 bg-zinc-950/95 p-4 shadow-2xl shadow-black/60 sm:p-5">
              {activeConnectionProviders.filter((provider) => provider.key === modalConnectionProvider.key).map((provider) => {
                const instructions = connectionInstructions(provider.key);
                const tokenAuth = provider.auth_type === "api_token";
                const oauthClients = provider.oauth_clients || [];
                const newFormKey = newOAuthClientFormKey(provider.key);
                const newForm = connectionForm(newFormKey);
	                const selectedOAuthClientId = selectedOAuthClientIds[provider.key] || oauthClients.find((client) => client.default_for_provider)?.id || oauthClients[0]?.id || "";
	                const selectedClient = oauthClients.find((client) => client.id === selectedOAuthClientId) || oauthClients[0];
	                const selectedForm = selectedClient ? connectionForm(selectedClient.id) : null;
	                const creatingOAuthApp = !tokenAuth && (!oauthClients.length || Boolean(newOAuthAppOpen[provider.key]));
	                const visibleConnections = tokenAuth
	                  ? provider.connected_accounts
	                  : creatingOAuthApp || !selectedClient
	                  ? []
	                  : provider.connected_accounts.filter((connection) => connection.oauth_client_id === selectedClient.id);
	                const modalTab: string = "previous";
                return (
                  <div key={provider.key} className="relative overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/30 p-4">
                    <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-emerald-300/50 to-transparent" />
                    <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                      <div className="flex items-start gap-4">
                        <ProviderLogo provider={provider.key} />
                        <div className="flex items-center gap-2">
                          <div>
                            <div className="text-xs font-semibold uppercase tracking-[0.18em] text-emerald-300/80">Connection setup</div>
                            <div className="mt-1 flex flex-wrap items-center gap-2">
                              <h3 className="text-xl font-semibold text-white">{provider.name}</h3>
                              <StatusBadge ok={provider.connected_accounts.length > 0} good="Connected" bad={provider.configured ? "Ready to connect" : tokenAuth ? "Needs token" : "Needs OAuth app"} />
                            </div>
                            <p className="mt-2 max-w-2xl text-sm leading-6 text-zinc-400">{provider.description}</p>
                          </div>
                        </div>
                      </div>
	                      <div className="flex flex-wrap gap-2">
	                        {!tokenAuth && !creatingOAuthApp && selectedClient ? (
			                        <button
			                          type="button"
			                          onClick={() => void startOAuth(provider, selectedClient)}
			                          className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-emerald-500 px-3 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
			                        >
			                          <ExternalLink className="h-4 w-4" />
			                          Add Account
			                        </button>
	                        ) : null}
	                        <button
                          type="button"
                          onClick={() => setConnectionModalKey(null)}
                          className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-zinc-800 text-zinc-300 transition hover:border-zinc-700 hover:text-white"
                          aria-label="Close connection setup"
                        >
                          <X className="h-4 w-4" />
                        </button>
                      </div>
	                    </div>

		                      <div className="mt-4 rounded-xl border border-emerald-500/15 bg-emerald-500/[0.04] p-4">
		                      <div className="flex flex-col gap-4 xl:flex-row xl:items-start xl:justify-between">
	                        <div>
	                          <div className="text-xs font-semibold uppercase tracking-[0.16em] text-emerald-300/80">How to connect</div>
	                          <p className="mt-2 max-w-2xl text-sm leading-6 text-emerald-50/80">{instructions.summary}</p>
	                          <p className="mt-3 max-w-2xl text-sm leading-6 text-zinc-400">
	                            {tokenAuth
	                              ? "Create a Notion internal integration, share pages or databases with it, then paste its secret token here."
	                              : "Create one named OAuth app for each client ID/client secret you want to use. Then add accounts from the OAuth app that should own that authorization flow."}
	                          </p>
	                        </div>
                        <div className="grid gap-2 text-sm text-zinc-300 md:grid-cols-2 xl:min-w-[520px]">
                          {instructions.steps.map((step, index) => (
                            <div key={step.label} className="flex gap-3 rounded-lg border border-zinc-800/80 bg-black/20 px-3 py-2">
                              <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-xs font-bold text-emerald-200">{index + 1}</span>
                              <span className="leading-6">
                                {step.href ? (
                                  <a href={step.href} target="_blank" rel="noreferrer" className="inline-flex items-start gap-2 text-emerald-100 transition hover:text-emerald-50">
                                    <span>{step.label}</span>
                                    <span className="mt-1 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md border border-emerald-500/25 bg-emerald-500/10 text-emerald-200">
                                      <ExternalLink className="h-3.5 w-3.5" />
                                    </span>
                                  </a>
                                ) : (
                                  step.label
                                )}
                              </span>
                            </div>
                          ))}
		                        </div>
		                      </div>
			                      {!tokenAuth ? <div className="mt-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
			                        <div className="scrollbar-soft flex w-full gap-1 overflow-x-auto rounded-lg border border-emerald-500/20 bg-black/20 p-1">
			                          {oauthClients.map((client) => {
			                            const tabForm = connectionForm(client.id);
			                            const tabLabel = tabForm.label || client.label || `${provider.name} OAuth App`;
			                            const active = !creatingOAuthApp && selectedClient?.id === client.id;
			                            return (
			                              <button
			                                key={client.id}
			                                type="button"
			                                onClick={() => {
			                                  setSelectedOAuthClientIds((current) => ({ ...current, [provider.key]: client.id }));
			                                  setNewOAuthAppOpen((current) => ({ ...current, [provider.key]: false }));
			                                }}
			                                className={`h-9 max-w-[220px] shrink-0 truncate rounded-md px-3 text-sm font-medium transition ${
			                                  active ? "bg-emerald-500 text-zinc-950" : "text-emerald-100 hover:bg-emerald-500/10"
			                                }`}
			                                title={tabLabel}
			                              >
			                                {tabLabel}
			                              </button>
			                            );
			                          })}
			                          <button
			                            type="button"
			                            onClick={() => setNewOAuthAppOpen((current) => ({ ...current, [provider.key]: true }))}
			                            className={`h-9 shrink-0 rounded-md px-3 text-sm font-medium transition ${
			                              creatingOAuthApp
			                                ? "bg-emerald-500 text-zinc-950"
			                                : "text-emerald-100 hover:bg-emerald-500/10"
			                            }`}
			                          >
			                            New OAuth App
			                          </button>
			                        </div>
			                        <p className="max-w-xl text-xs leading-5 text-zinc-400">
			                          Saved OAuth apps appear as named tabs. Rename one with its App label field, then save it.
			                        </p>
			                      </div> : null}
			                    </div>

                    <div className="mt-4 grid gap-3 lg:grid-cols-[1fr_1fr]">
	                      <div className="rounded-lg border border-zinc-800 bg-zinc-950/45 p-4">
	                        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
	                          <div>
	                            <div className="text-xs font-semibold uppercase tracking-[0.16em] text-zinc-500">{tokenAuth ? "Integration token" : "OAuth app"}</div>
	                            <p className="mt-1 text-sm leading-6 text-zinc-400">
	                              {tokenAuth ? "Paste a Notion internal integration token. Armorer stores it encrypted in Vault." : creatingOAuthApp ? "Create a named client ID/client secret for this provider." : "Choose which OAuth app/client config this connection should use."}
	                            </p>
	                          </div>
	                        </div>

	                        {tokenAuth ? (
	                          <div className="mt-3 rounded-lg border border-emerald-500/20 bg-emerald-500/[0.04] p-3">
	                            <div className="grid gap-3 md:grid-cols-2">
	                              <Field label="Workspace label" help="A friendly name for this Notion workspace in Armorer, like Team Wiki or Product Docs.">
	                                <input className={inputClass()} value={newForm.label} onChange={(event) => updateConnectionForm(newFormKey, { label: event.target.value })} placeholder="e.g. Product Notion" />
	                              </Field>
	                              <Field label="Internal integration token" help={oauthFieldHelp.notionToken}>
	                                <input className={inputClass()} type="password" value={newForm.token} onChange={(event) => updateConnectionForm(newFormKey, { token: event.target.value })} placeholder="secret_..." />
	                              </Field>
	                            </div>
	                            <div className="mt-3 rounded-lg border border-zinc-800 bg-zinc-950/50 p-3 text-sm leading-6 text-zinc-400">
	                              After creating the token, open the Notion pages or databases Armorer should use, choose Share, and invite the integration. Notion tokens only see pages shared with that integration.
	                            </div>
	                            <div className="mt-3 flex flex-wrap items-center gap-2">
	                              <button type="button" onClick={() => void saveTokenConnection(provider, newFormKey)} className="inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-emerald-500/40 px-3 text-sm text-emerald-100 hover:bg-emerald-500/10">
	                                <Save className="h-4 w-4" />
	                                Save and test token
	                              </button>
	                              <Feedback state={feedback(`token-connection-${provider.key}`)} />
	                            </div>
	                          </div>
	                        ) : null}

	                        {!tokenAuth && !creatingOAuthApp && oauthClients.length ? (
	                          <div className="mt-3 grid gap-3">
	                            {selectedClient && selectedForm ? (
	                              <div className="rounded-lg border border-zinc-800/80 bg-zinc-950/50 p-3">
	                                <div className="mb-3 flex flex-wrap items-center gap-2">
	                                  <span className="font-medium text-zinc-100">{selectedForm.label || selectedClient.label}</span>
	                                  {selectedClient.default_for_provider ? <span className="rounded-full border border-emerald-400/40 bg-emerald-400/15 px-2 py-0.5 text-[11px] text-emerald-100">Default app</span> : null}
	                                  <span className="rounded-full border border-zinc-800 px-2 py-0.5 text-[11px] text-zinc-400">
	                                    {provider.connected_accounts.filter((connection) => connection.oauth_client_id === selectedClient.id).length} account{provider.connected_accounts.filter((connection) => connection.oauth_client_id === selectedClient.id).length === 1 ? "" : "s"}
	                                  </span>
	                                </div>
                                <div className="grid gap-3 md:grid-cols-2">
	                                  <Field label="App label" help={oauthFieldHelp.appLabel}>
	                                    <input className={inputClass()} value={selectedForm.label} onChange={(event) => updateConnectionForm(selectedClient.id, { label: event.target.value })} />
	                                  </Field>
	                                  <Field label="Redirect URI" help={oauthFieldHelp.redirectUri}>
                                    <div className="flex gap-2">
                                      <input className={inputClass()} value={selectedForm.redirectUri} onChange={(event) => updateConnectionForm(selectedClient.id, { redirectUri: event.target.value })} />
                                      <button type="button" onClick={() => void navigator.clipboard?.writeText(selectedForm.redirectUri)} className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-zinc-800 text-zinc-300 hover:border-emerald-500/50">
                                        <Copy className="h-4 w-4" />
                                      </button>
                                    </div>
                                  </Field>
	                                  <Field label="Client ID" help={oauthFieldHelp.clientId}>
	                                    <input className={inputClass()} value={selectedForm.clientId} onChange={(event) => updateConnectionForm(selectedClient.id, { clientId: event.target.value })} />
	                                  </Field>
	                                  <Field label="Client Secret" help={oauthFieldHelp.clientSecret}>
	                                    <input className={inputClass()} type="password" value={selectedForm.clientSecret} onChange={(event) => updateConnectionForm(selectedClient.id, { clientSecret: event.target.value })} placeholder="Already saved" />
	                                  </Field>
                                </div>
	                                {provider.key === "gmail" ? <GoogleWorkspaceScopeToggles form={selectedForm} onChange={(patch) => updateConnectionForm(selectedClient.id, patch)} /> : null}
	                                <p className="mt-3 text-xs leading-5 text-zinc-500">Renaming this app updates its tab label after you save.</p>
	                                <div className="mt-3 flex flex-wrap items-center gap-2">
                                  <button type="button" onClick={() => void startOAuth(provider, selectedClient)} className="inline-flex h-9 items-center justify-center gap-2 rounded-lg bg-emerald-500 px-3 text-sm font-semibold text-zinc-950 hover:bg-emerald-400">
                                    <ExternalLink className="h-4 w-4" />
                                    Add account with this app
                                  </button>
                                  <button type="button" onClick={() => void saveOAuthClient(provider, selectedClient.id, selectedClient)} className="inline-flex h-9 items-center justify-center gap-2 rounded-lg border border-zinc-700 px-3 text-sm text-zinc-100 hover:border-emerald-500/50">
                                    <Save className="h-4 w-4" />
                                    Save app
                                  </button>
                                  <button type="button" onClick={() => void deleteOAuthClient(selectedClient)} className="inline-flex h-9 items-center justify-center gap-2 rounded-lg border border-zinc-800 px-3 text-sm text-zinc-400 hover:border-rose-500/50 hover:text-rose-100">
                                    <Trash2 className="h-4 w-4" />
                                    Delete app
                                  </button>
                                  <Feedback state={feedback(`oauth-client-${selectedClient.id}`)} />
                                  <Feedback state={feedback(`oauth-start-${selectedClient.id}`)} />
                                  <Feedback state={feedback(`delete-oauth-client-${selectedClient.id}`)} />
                                </div>
                              </div>
                            ) : null}
                          </div>
	                        ) : !tokenAuth && !creatingOAuthApp ? (
	                          <EmptyState icon={PlugZap} title={`No ${provider.name} OAuth app yet`} body="Create an OAuth app before adding accounts." />
	                        ) : null}

	                        {!tokenAuth && creatingOAuthApp ? (
                          <div className="mt-3 rounded-lg border border-emerald-500/20 bg-emerald-500/[0.04] p-3">
                            <div className="text-xs font-semibold uppercase tracking-[0.16em] text-emerald-300/80">Create OAuth app</div>
                            <div className="mt-3 grid gap-3">
	                              <Field label="App label" help={oauthFieldHelp.appLabel}>
	                                <input className={inputClass()} value={newForm.label} onChange={(event) => updateConnectionForm(newFormKey, { label: event.target.value })} placeholder={`e.g. Ops ${provider.name} App`} />
	                              </Field>
	                              <Field label="Redirect URI" help={oauthFieldHelp.redirectUri}>
                                <div className="flex gap-2">
                                  <input className={inputClass()} value={newForm.redirectUri} onChange={(event) => updateConnectionForm(newFormKey, { redirectUri: event.target.value })} />
                                  <button type="button" onClick={() => void navigator.clipboard?.writeText(newForm.redirectUri)} className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-zinc-800 text-zinc-300 hover:border-emerald-500/50">
                                    <Copy className="h-4 w-4" />
                                  </button>
                                </div>
                              </Field>
                              <div className="grid gap-3 md:grid-cols-2">
	                                <Field label="Client ID" help={oauthFieldHelp.clientId}>
	                                  <input className={inputClass()} value={newForm.clientId} onChange={(event) => updateConnectionForm(newFormKey, { clientId: event.target.value })} placeholder="Paste OAuth client ID" />
	                                </Field>
	                                <Field label="Client Secret" help={oauthFieldHelp.clientSecret}>
	                                  <input className={inputClass()} type="password" value={newForm.clientSecret} onChange={(event) => updateConnectionForm(newFormKey, { clientSecret: event.target.value })} placeholder="Paste OAuth client secret" />
	                                </Field>
                              </div>
	                              {provider.key === "gmail" ? <GoogleWorkspaceScopeToggles form={newForm} onChange={(patch) => updateConnectionForm(newFormKey, patch)} /> : null}
	                              <div className="flex items-start gap-2 rounded-lg border border-zinc-800 bg-zinc-950/50 p-3 text-sm text-zinc-300">
	                                <input type="checkbox" checked={newForm.defaultForProvider} onChange={(event) => updateConnectionForm(newFormKey, { defaultForProvider: event.target.checked })} className="mt-1 h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-emerald-500" />
	                                <span>
	                                  <span className="inline-flex items-center gap-2 font-medium text-zinc-100">
	                                    Default OAuth app for {provider.name}
	                                    <InfoButton label="Default OAuth app" help={oauthFieldHelp.defaultApp} />
	                                  </span>
	                                  <span className="mt-1 block text-xs leading-5 text-zinc-500">Use this app when no specific OAuth app is selected.</span>
	                                </span>
	                              </div>
                              <div className="flex flex-wrap items-center gap-2">
                                <button type="button" onClick={() => void saveOAuthClient(provider, newFormKey)} className="inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-emerald-500/40 px-3 text-sm text-emerald-100 hover:bg-emerald-500/10">
                                  <Save className="h-4 w-4" />
                                  Create OAuth App
                                </button>
                                <Feedback state={feedback(`oauth-client-${newFormKey}`)} />
                              </div>
                            </div>
                          </div>
                        ) : null}
                      </div>

                      <div className="rounded-lg border border-zinc-800 bg-zinc-950/45 p-4">
                        <div className="text-xs font-semibold uppercase tracking-[0.16em] text-zinc-500">Scopes and tools</div>
                        <div className="mt-3 flex flex-wrap gap-2">
                          {[...provider.default_scopes, ...provider.optional_scopes, ...provider.capabilities].map((item) => (
                            <span key={item} className="rounded-full border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-300">{shortScope(item)}</span>
                          ))}
                        </div>
                        <div className="mt-4 grid gap-2">
                          {provider.tools.map((tool) => (
                            <div key={tool} className="flex items-center justify-between rounded-lg border border-zinc-800/80 px-3 py-2 text-sm">
                              <span className="font-mono text-zinc-300">{tool}</span>
                              <span className={`text-xs ${tool.includes("send") || tool.includes("update") ? "text-amber-200" : "text-emerald-200"}`}>{tool.includes("send") || tool.includes("update") ? "write grant" : "read grant"}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>

	                    <div className="mt-4 grid gap-3">
	                      {visibleConnections.map((connection) => {
                        const grantForm = connectionGrantForm(provider, connection);
                        const options = grantToolOptions(provider);
                        return (
                          <div key={connection.id} className="rounded-lg border border-zinc-800 bg-zinc-950/55 p-4">
                            <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                              <div>
                                <div className="flex flex-wrap items-center gap-2">
                                  <div className="font-medium text-white">{connection.account_label}</div>
                                  <StatusBadge ok={connection.health?.ok !== false} good="Healthy" bad="Needs check" />
                                  <span className="rounded-full border border-zinc-800 px-2 py-0.5 text-[11px] text-zinc-400">{tokenAuth ? "internal token" : `via ${connection.oauth_client_label || "Default app"}`}</span>
                                </div>
                                <div className="mt-1 break-all font-mono text-xs text-zinc-500">{connection.id}</div>
                                <div className="mt-2 flex flex-wrap gap-2">
                                  {connection.scopes.map((scope) => <span key={scope} className="rounded-full bg-zinc-900 px-2 py-1 text-xs text-zinc-400">{shortScope(scope)}</span>)}
                                </div>
                                {provider.key === "gmail" ? <GoogleWorkspacePermissionStatus connection={connection} /> : null}
                              </div>
                              <div className="flex flex-wrap gap-2">
                                <button type="button" onClick={() => void testConnection(connection)} className="inline-flex h-9 items-center gap-2 rounded-lg border border-zinc-800 px-3 text-sm text-zinc-200 hover:border-zinc-700">
                                  <RefreshCw className="h-4 w-4" />
                                  Test Permissions
                                </button>
                                <button type="button" onClick={() => void deleteConnection(connection)} className="inline-flex h-9 items-center gap-2 rounded-lg border border-zinc-800 px-3 text-sm text-zinc-300 hover:border-rose-500/50 hover:text-rose-100">
                                  <Trash2 className="h-4 w-4" />
                                  Delete
                                </button>
                              </div>
                            </div>
                            <div className="mt-4 rounded-xl border border-emerald-500/15 bg-zinc-950/45 p-4">
                              <GrantComposer
                                connection={connection}
                                grantForm={grantForm}
                                installedAgents={installedAgents}
                                options={options}
                                provider={provider}
                                onGrant={() => void grantConnection(provider, connection)}
                                onRevoke={(grant) => void revokeGrant(grant)}
                                onTarget={(target) => updateGrantForm(connection.id, { target })}
                                onAgentId={(agentId) => updateGrantForm(connection.id, { agentId })}
                                onDefault={(defaultForProvider) => updateGrantForm(connection.id, { defaultForProvider })}
                                onTool={(tool) => toggleGrantTool(provider, connection, tool)}
                              />
                            </div>
                            <Feedback state={feedback(`test-${connection.id}`)} />
                            <Feedback state={feedback(`grant-${connection.id}`)} />
                            <Feedback state={feedback(`delete-connection-${connection.id}`)} />
                          </div>
                        );
                      })}
	                      {visibleConnections.length ? null : (
	                        <EmptyState
	                          icon={PlugZap}
	                          title={tokenAuth ? `No ${provider.name} workspace connected yet` : creatingOAuthApp ? `No accounts for this new ${provider.name} OAuth app yet` : `No accounts connected with ${selectedForm?.label || selectedClient?.label || provider.name}`}
	                          body={tokenAuth ? "Paste and save a Notion internal integration token to add a workspace." : creatingOAuthApp ? "Save this OAuth app first, then add accounts from the saved app tab." : "Add an account from the selected OAuth app to keep accounts separated by client ID and client secret."}
	                        />
	                      )}
	                    </div>

	                    {modalTab === "apps" ? <div className="mt-4 grid gap-3">
	                      <div className="rounded-lg border border-emerald-500/20 bg-emerald-500/[0.04] p-4">
	                        <div className="text-xs font-semibold uppercase tracking-[0.16em] text-emerald-300/80">Create OAuth app</div>
	                        <div className="mt-3 grid gap-3">
	                          <Field label="App label">
	                            <input className={inputClass()} value={newForm.label} onChange={(event) => updateConnectionForm(newFormKey, { label: event.target.value })} placeholder={`e.g. Ops ${provider.name} App`} />
	                          </Field>
	                          <Field label="Redirect URI">
	                            <div className="flex gap-2">
	                              <input className={inputClass()} value={newForm.redirectUri} onChange={(event) => updateConnectionForm(newFormKey, { redirectUri: event.target.value })} />
	                              <button type="button" onClick={() => void navigator.clipboard?.writeText(newForm.redirectUri)} className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-zinc-800 text-zinc-300 hover:border-emerald-500/50">
	                                <Copy className="h-4 w-4" />
	                              </button>
	                            </div>
	                          </Field>
	                          <div className="grid gap-3 md:grid-cols-2">
	                            <Field label="Client ID">
	                              <input className={inputClass()} value={newForm.clientId} onChange={(event) => updateConnectionForm(newFormKey, { clientId: event.target.value })} placeholder="Paste OAuth client ID" />
	                            </Field>
	                            <Field label="Client Secret">
	                              <input className={inputClass()} type="password" value={newForm.clientSecret} onChange={(event) => updateConnectionForm(newFormKey, { clientSecret: event.target.value })} placeholder="Paste OAuth client secret" />
	                            </Field>
	                          </div>
	                          <label className="flex items-start gap-2 rounded-lg border border-zinc-800 bg-zinc-950/50 p-3 text-sm text-zinc-300">
	                            <input type="checkbox" checked={newForm.defaultForProvider} onChange={(event) => updateConnectionForm(newFormKey, { defaultForProvider: event.target.checked })} className="mt-1 h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-emerald-500" />
	                            <span>
	                              <span className="font-medium text-zinc-100">Default OAuth app for {provider.name}</span>
	                              <span className="mt-1 block text-xs leading-5 text-zinc-500">Use this app when only a provider is selected and no specific OAuth app is chosen.</span>
	                            </span>
	                          </label>
	                          <div className="flex flex-wrap items-center gap-2">
	                            <button type="button" onClick={() => void saveOAuthClient(provider, newFormKey)} className="inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-emerald-500/40 px-3 text-sm text-emerald-100 hover:bg-emerald-500/10">
	                              <Save className="h-4 w-4" />
	                              Create OAuth App
	                            </button>
	                            <Feedback state={feedback(`oauth-client-${newFormKey}`)} />
	                          </div>
	                        </div>
	                      </div>

	                      {oauthClients.map((client) => {
	                        const appForm = connectionForm(client.id);
	                        const accountCount = provider.connected_accounts.filter((connection) => connection.oauth_client_id === client.id).length;
	                        return (
	                          <div key={client.id} className="rounded-lg border border-zinc-800 bg-zinc-950/55 p-4">
	                            <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
	                              <div>
	                                <div className="flex flex-wrap items-center gap-2">
	                                  <div className="font-medium text-white">{client.label}</div>
	                                  {client.default_for_provider ? <span className="rounded-full border border-emerald-400/40 bg-emerald-400/15 px-2 py-0.5 text-[11px] text-emerald-100">Default app</span> : null}
	                                  <span className="rounded-full border border-zinc-800 px-2 py-0.5 text-[11px] text-zinc-400">{accountCount} account{accountCount === 1 ? "" : "s"}</span>
	                                </div>
	                                <div className="mt-1 break-all font-mono text-xs text-zinc-500">{client.id}</div>
	                              </div>
	                              <button type="button" onClick={() => void startOAuth(provider, client)} className="inline-flex h-9 items-center justify-center gap-2 rounded-lg bg-emerald-500 px-3 text-sm font-semibold text-zinc-950 hover:bg-emerald-400">
	                                <ExternalLink className="h-4 w-4" />
	                                Add account with this app
	                              </button>
	                            </div>
	                            <div className="mt-3 grid gap-3 md:grid-cols-2">
	                              <Field label="App label">
	                                <input className={inputClass()} value={appForm.label} onChange={(event) => updateConnectionForm(client.id, { label: event.target.value })} />
	                              </Field>
	                              <Field label="Redirect URI">
	                                <div className="flex gap-2">
	                                  <input className={inputClass()} value={appForm.redirectUri} onChange={(event) => updateConnectionForm(client.id, { redirectUri: event.target.value })} />
	                                  <button type="button" onClick={() => void navigator.clipboard?.writeText(appForm.redirectUri)} className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-zinc-800 text-zinc-300 hover:border-emerald-500/50">
	                                    <Copy className="h-4 w-4" />
	                                  </button>
	                                </div>
	                              </Field>
	                              <Field label="Client ID">
	                                <input className={inputClass()} value={appForm.clientId} onChange={(event) => updateConnectionForm(client.id, { clientId: event.target.value })} />
	                              </Field>
	                              <Field label="Client Secret">
	                                <input className={inputClass()} type="password" value={appForm.clientSecret} onChange={(event) => updateConnectionForm(client.id, { clientSecret: event.target.value })} placeholder="Already saved" />
	                              </Field>
	                            </div>
	                            {provider.key === "gmail" ? <GoogleWorkspaceScopeToggles form={appForm} onChange={(patch) => updateConnectionForm(client.id, patch)} /> : null}
	                            <div className="mt-3 flex flex-wrap items-center gap-2">
	                              <button type="button" onClick={() => void saveOAuthClient(provider, client.id, client)} className="inline-flex h-9 items-center justify-center gap-2 rounded-lg border border-zinc-700 px-3 text-sm text-zinc-100 hover:border-emerald-500/50">
	                                <Save className="h-4 w-4" />
	                                Save app
	                              </button>
	                              <button type="button" onClick={() => void deleteOAuthClient(client)} className="inline-flex h-9 items-center justify-center gap-2 rounded-lg border border-zinc-800 px-3 text-sm text-zinc-400 hover:border-rose-500/50 hover:text-rose-100">
	                                <Trash2 className="h-4 w-4" />
	                                Delete app
	                              </button>
	                              <Feedback state={feedback(`oauth-client-${client.id}`)} />
	                              <Feedback state={feedback(`oauth-start-${client.id}`)} />
	                              <Feedback state={feedback(`delete-oauth-client-${client.id}`)} />
	                            </div>
	                          </div>
	                        );
	                      })}
	                    </div> : null}

	                    {modalTab === "how" ? <div className="mt-4 rounded-lg border border-zinc-800 bg-zinc-950/45 p-4">
	                        <div className="text-xs font-semibold uppercase tracking-[0.16em] text-zinc-500">Scopes and tools</div>
                        <div className="mt-3 flex flex-wrap gap-2">
                          {[...provider.default_scopes, ...provider.optional_scopes, ...provider.capabilities].map((item) => (
                            <span key={item} className="rounded-full border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-300">{shortScope(item)}</span>
                          ))}
                        </div>
                        <div className="mt-4 grid gap-2">
                          {provider.tools.map((tool) => (
                            <div key={tool} className="flex items-center justify-between rounded-lg border border-zinc-800/80 px-3 py-2 text-sm">
                              <span className="font-mono text-zinc-300">{tool}</span>
                              <span className={`text-xs ${tool.includes("send") || tool.includes("update") ? "text-amber-200" : "text-emerald-200"}`}>{tool.includes("send") || tool.includes("update") ? "write grant" : "read grant"}</span>
                            </div>
                          ))}
	                        </div>
	                      </div> : null}

	                    {modalTab === "accounts" ? (
	                      <div className="mt-4 grid gap-3">
	                        {oauthClients.map((client) => (
	                          <div key={client.id} className="rounded-xl border border-zinc-800/80 bg-zinc-950/35 p-3">
	                            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
	                              <div>
	                                <div className="text-sm font-medium text-zinc-100">{client.label}</div>
	                                <div className="mt-1 font-mono text-xs text-zinc-500">{client.id}</div>
	                              </div>
	                              <button type="button" onClick={() => void startOAuth(provider, client)} className="inline-flex h-9 items-center justify-center gap-2 rounded-lg bg-emerald-500 px-3 text-sm font-semibold text-zinc-950 hover:bg-emerald-400">
	                                <ExternalLink className="h-4 w-4" />
	                                Add account with this app
	                              </button>
	                            </div>
	                          </div>
	                        ))}
	                        {provider.connected_accounts.map((connection) => {
	                          const grantForm = connectionGrantForm(provider, connection);
	                          const options = grantToolOptions(provider);
	                          const accountTab = accountDetailTabs[connection.id] || "overview";
	                          return (
	                            <div key={connection.id} className="rounded-lg border border-zinc-800 bg-zinc-950/55 p-4">
	                              <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
	                                <div>
	                                  <div className="flex flex-wrap items-center gap-2">
	                                    <div className="font-medium text-white">{connection.account_label}</div>
	                                    <StatusBadge ok={connection.health?.ok !== false} good="Healthy" bad="Needs check" />
	                                  </div>
	                                  <div className="mt-1 break-all font-mono text-xs text-zinc-500">{connection.id}</div>
	                                  <div className="mt-1 text-xs text-zinc-500">OAuth app: <span className="text-zinc-300">{connection.oauth_client_label || connection.oauth_client_id || "Default app"}</span></div>
	                                </div>
	                                <div className="flex flex-wrap gap-2">
	                                  <button type="button" onClick={() => void testConnection(connection)} className="inline-flex h-9 items-center gap-2 rounded-lg border border-zinc-800 px-3 text-sm text-zinc-200 hover:border-zinc-700">
	                                    <RefreshCw className="h-4 w-4" />
	                                    Test Permissions
	                                  </button>
	                                  <button type="button" onClick={() => void deleteConnection(connection)} className="inline-flex h-9 items-center gap-2 rounded-lg border border-zinc-800 px-3 text-sm text-zinc-300 hover:border-rose-500/50 hover:text-rose-100">
	                                    <Trash2 className="h-4 w-4" />
	                                    Delete
	                                  </button>
	                                </div>
	                              </div>
	                              <div className="mt-4 flex gap-2 overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950/60 p-1">
	                                {(["overview", "permissions", "grants", "diagnostics"] as const).map((id) => (
	                                  <button key={id} type="button" onClick={() => setAccountDetailTabs((current) => ({ ...current, [connection.id]: id }))} className={`h-8 shrink-0 rounded-md px-2.5 text-xs capitalize transition ${accountTab === id ? "bg-emerald-500 text-zinc-950" : "text-zinc-500 hover:bg-zinc-900 hover:text-zinc-200"}`}>
	                                    {id === "grants" ? "Agent Grants" : id}
	                                  </button>
	                                ))}
	                              </div>
	                              {accountTab === "overview" ? (
	                                <div className="mt-3 grid gap-2 rounded-lg border border-zinc-800 bg-zinc-950/45 p-3 text-sm text-zinc-400 md:grid-cols-2">
	                                  <div>Account: <span className="text-zinc-100">{connection.account_label}</span></div>
	                                  <div>OAuth app: <span className="text-zinc-100">{connection.oauth_client_label || "Default app"}</span></div>
	                                  <div>Connection ID: <span className="font-mono text-xs text-zinc-300">{connection.id}</span></div>
	                                  <div>Expires: <span className="text-zinc-300">{connection.expires_at || "provider-managed"}</span></div>
	                                </div>
	                              ) : null}
	                              {accountTab === "permissions" ? (
	                                <div className="mt-3 rounded-lg border border-zinc-800 bg-zinc-950/45 p-3">
	                                  <div className="flex flex-wrap gap-2">
	                                    {connection.scopes.map((scope) => <span key={scope} className="rounded-full bg-zinc-900 px-2 py-1 text-xs text-zinc-400">{shortScope(scope)}</span>)}
	                                    {connection.capabilities.map((capability) => <span key={capability} className="rounded-full border border-emerald-500/20 bg-emerald-500/10 px-2 py-1 text-xs text-emerald-100">{grantToolLabel(capability)}</span>)}
	                                  </div>
	                                  {provider.key === "gmail" ? <GoogleWorkspacePermissionStatus connection={connection} /> : null}
	                                </div>
	                              ) : null}
	                              {accountTab === "grants" ? (
	                                <div className="mt-4 rounded-xl border border-emerald-500/15 bg-zinc-950/45 p-4">
	                                  <GrantComposer
	                                    connection={connection}
	                                    grantForm={grantForm}
	                                    installedAgents={installedAgents}
	                                    options={options}
	                                    provider={provider}
	                                    onGrant={() => void grantConnection(provider, connection)}
	                                    onRevoke={(grant) => void revokeGrant(grant)}
	                                    onTarget={(target) => updateGrantForm(connection.id, { target })}
	                                    onAgentId={(agentId) => updateGrantForm(connection.id, { agentId })}
	                                    onDefault={(defaultForProvider) => updateGrantForm(connection.id, { defaultForProvider })}
	                                    onTool={(tool) => toggleGrantTool(provider, connection, tool)}
	                                  />
	                                </div>
	                              ) : null}
	                              {accountTab === "diagnostics" ? (
	                                <div className="mt-3 rounded-lg border border-zinc-800 bg-zinc-950/45 p-3 text-sm text-zinc-400">
	                                  <div>Last check: <span className="text-zinc-300">{connection.health?.checked_at || "not checked"}</span></div>
	                                  <div className="mt-1">Status: <span className="text-zinc-300">{connection.health?.message || "No diagnostics yet."}</span></div>
	                                </div>
	                              ) : null}
	                              <Feedback state={feedback(`test-${connection.id}`)} />
	                              <Feedback state={feedback(`grant-${connection.id}`)} />
	                              <Feedback state={feedback(`delete-connection-${connection.id}`)} />
	                            </div>
	                          );
	                        })}
	                        {provider.connected_accounts.length ? null : (
	                          <EmptyState icon={PlugZap} title={`No ${provider.name} account connected`} body="Create an OAuth app, then add an account from that app." />
	                        )}
	                      </div>
	                    ) : null}
	                    {modalTab === "grants" ? (
	                      <div className="mt-4 grid gap-2">
	                        {provider.connected_accounts.flatMap((connection) => (connection.grants || []).map((grant) => ({ connection, grant }))).map(({ connection, grant }) => (
	                          <div key={grant.id} className="rounded-lg border border-zinc-800 bg-zinc-950/55 p-3 text-sm">
	                            <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
	                              <div>
	                                <div className="flex flex-wrap items-center gap-2">
	                                  <span className="font-medium text-zinc-100">{grant.grantee_id}</span>
	                                  <span className="rounded-full border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-500">{grant.grantee_type === "armorer_agent" ? "Armorer" : "Installed agent"}</span>
	                                  {grant.default_for_provider ? <span className="rounded-full border border-emerald-400/40 bg-emerald-400/15 px-2 py-0.5 text-[11px] text-emerald-100">Default</span> : null}
	                                </div>
	                                <div className="mt-1 text-xs text-zinc-500">{connection.account_label} · {connection.oauth_client_label || "Default app"}</div>
	                                <div className="mt-2 flex flex-wrap gap-1.5">
	                                  {grant.tools.map((tool) => <span key={tool} className={`rounded-md border px-2 py-1 text-xs ${tool.includes("send") || tool.includes("update") ? "border-amber-500/25 bg-amber-500/10 text-amber-100" : "border-emerald-500/20 bg-emerald-500/10 text-emerald-100"}`}>{grantToolLabel(tool)}</span>)}
	                                </div>
	                              </div>
	                              <button type="button" onClick={() => void revokeGrant(grant)} className="text-left text-xs font-medium text-rose-200 hover:text-rose-100">Revoke</button>
	                            </div>
	                          </div>
	                        ))}
	                        {provider.connected_accounts.some((connection) => connection.grants?.length) ? null : <EmptyState icon={PlugZap} title={`No ${provider.name} grants yet`} body="Open an account card to grant exact permissions to Armorer or an installed agent." />}
	                      </div>
	                    ) : null}
                  </div>
                );
              })}
                </div>
              </div>
            ) : null}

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

function gmailHasSendScope(connection: ConnectionAccount) {
  return connection.scopes.includes(googleScopes.gmailSend);
}

function grantToolOptions(provider: ConnectionProvider) {
  if (provider.key === "gmail") {
    return [
      { tool: "gmail.search", label: "Gmail search", description: "Find matching messages and return message IDs." },
      { tool: "gmail.read", label: "Gmail read", description: "Open message metadata and readable content." },
      { tool: "gmail.send", label: "Gmail send", description: "Send email from this Gmail account.", disabledLabel: "Reconnect Google Workspace with Gmail send permission first." },
      { tool: "drive.search", label: "Drive search", description: "Find files in Drive.", disabledLabel: "Reconnect with Drive permission first." },
      { tool: "drive.metadata", label: "Drive metadata", description: "Read file metadata.", disabledLabel: "Reconnect with Drive permission first." },
      { tool: "drive.export", label: "Drive export", description: "Export readable Drive files.", disabledLabel: "Reconnect with Drive permission first." },
      { tool: "drive.create", label: "Drive create", description: "Create files using the approved Drive scope.", disabledLabel: "Reconnect with Drive write permission first." },
      { tool: "sheets.read", label: "Sheets read", description: "Read spreadsheet values.", disabledLabel: "Reconnect with Sheets permission first." },
      { tool: "sheets.append", label: "Sheets append", description: "Append spreadsheet rows.", disabledLabel: "Reconnect with Sheets write permission first." },
      { tool: "sheets.update", label: "Sheets update", description: "Update spreadsheet values.", disabledLabel: "Reconnect with Sheets write permission first." },
      { tool: "calendar.list", label: "Calendar list", description: "List calendar events.", disabledLabel: "Reconnect with Calendar permission first." },
      { tool: "calendar.freebusy", label: "Calendar free/busy", description: "Check calendar availability.", disabledLabel: "Reconnect with Calendar permission first." },
      { tool: "calendar.create", label: "Calendar create", description: "Create calendar events.", disabledLabel: "Reconnect with Calendar write permission first." },
      { tool: "calendar.update", label: "Calendar update", description: "Update calendar events.", disabledLabel: "Reconnect with Calendar write permission first." },
    ];
  }
  return provider.tools.map((tool) => ({
    tool,
    label: tool.split(".").pop()?.replace(/^\w/, (letter) => letter.toUpperCase()) || tool,
    description: tool.includes("update") ? "Allows write operations for this tool." : "Allows this read operation.",
    disabledLabel: "Connection does not have this permission.",
  }));
}

function grantToolLabel(tool: string) {
  if (tool === "gmail.search") return "Gmail search";
  if (tool === "gmail.read") return "Gmail read";
  if (tool === "gmail.send") return "Gmail send";
  if (tool === "drive.search") return "Drive search";
  if (tool === "drive.metadata") return "Drive metadata";
  if (tool === "drive.export") return "Drive export";
  if (tool === "drive.create") return "Drive create";
  if (tool === "sheets.read") return "Sheets read";
  if (tool === "sheets.append") return "Sheets append";
  if (tool === "sheets.update") return "Sheets update";
  if (tool === "calendar.list") return "Calendar list";
  if (tool === "calendar.freebusy") return "Calendar free/busy";
  if (tool === "calendar.create") return "Calendar create";
  if (tool === "calendar.update") return "Calendar update";
  return tool.split(".").pop()?.replace(/^\w/, (letter) => letter.toUpperCase()) || tool;
}

function defaultGrantTools(provider: ConnectionProvider, connection: ConnectionAccount) {
  const tools = grantToolOptions(provider)
    .filter((option) => connectionSupportsTool(provider, connection, option.tool))
    .filter((option) => !option.tool.includes("send") && !option.tool.includes("update"))
    .map((option) => option.tool);
  if (provider.key === "gmail" && tools.includes("gmail.search")) return ["gmail.search"];
  return tools.slice(0, 1);
}

function connectionSupportsTool(provider: ConnectionProvider, connection: ConnectionAccount, tool: string) {
  if (provider.key === "gmail") {
    if (tool === "gmail.send") return gmailHasSendScope(connection);
    if (tool === "gmail.search" || tool === "gmail.read") return connection.scopes.includes(googleScopes.gmailRead);
    if (tool === "drive.create") return connection.scopes.includes(googleScopes.driveWrite);
    if (tool === "drive.search" || tool === "drive.metadata" || tool === "drive.export") return hasAnyScope(connection, [googleScopes.driveRead, googleScopes.driveWrite]);
    if (tool === "sheets.append" || tool === "sheets.update") return connection.scopes.includes(googleScopes.sheetsWrite);
    if (tool === "sheets.read") return hasAnyScope(connection, [googleScopes.sheetsRead, googleScopes.sheetsWrite]);
    if (tool === "calendar.create" || tool === "calendar.update") return connection.scopes.includes(googleScopes.calendarWrite);
    if (tool === "calendar.list" || tool === "calendar.freebusy") return hasAnyScope(connection, [googleScopes.calendarRead, googleScopes.calendarWrite]);
  }
  return provider.tools.includes(tool);
}

function grantUnavailableMessage(connection: ConnectionAccount, tool: string) {
  if (connection.provider === "gmail" && tool === "gmail.send") return "Reconnect Google Workspace with Gmail send permission enabled before granting send access.";
  return `${connection.account_label} is not authorized for ${tool}.`;
}

function grantAccessForTools(tools: string[]) {
  if (tools.some((tool) => tool.includes("send"))) return "send";
  if (tools.some((tool) => tool.includes("update") || tool.includes("insert") || tool.includes("comment"))) return "write";
  return tools.length > 1 ? "custom" : "read";
}

function scopesForTools(provider: ConnectionProvider, connection: ConnectionAccount, tools: string[]) {
  if (provider.key !== "gmail") return connection.scopes;
  const scopes = new Set<string>();
  if (tools.some((tool) => tool === "gmail.search" || tool === "gmail.read")) scopes.add(googleScopes.gmailRead);
  if (tools.includes("gmail.send") && gmailHasSendScope(connection)) scopes.add(googleScopes.gmailSend);
  if (tools.some((tool) => tool.startsWith("drive.")) && hasAnyScope(connection, [googleScopes.driveRead, googleScopes.driveWrite])) scopes.add(connection.scopes.includes(googleScopes.driveWrite) ? googleScopes.driveWrite : googleScopes.driveRead);
  if (tools.some((tool) => tool.startsWith("sheets.")) && hasAnyScope(connection, [googleScopes.sheetsRead, googleScopes.sheetsWrite])) scopes.add(connection.scopes.includes(googleScopes.sheetsWrite) ? googleScopes.sheetsWrite : googleScopes.sheetsRead);
  if (tools.some((tool) => tool.startsWith("calendar.")) && hasAnyScope(connection, [googleScopes.calendarRead, googleScopes.calendarWrite])) scopes.add(connection.scopes.includes(googleScopes.calendarWrite) ? googleScopes.calendarWrite : googleScopes.calendarRead);
  return Array.from(scopes);
}

function oauthScopesForConnection(provider: ConnectionProvider, form: ConnectionForm) {
  if (provider.key !== "gmail") return provider.default_scopes;
  const scopes = new Set<string>([googleScopes.gmailRead]);
  if (form.includeSend) scopes.add(googleScopes.gmailSend);
  if (form.includeDrive) {
    scopes.add(googleScopes.driveRead);
    scopes.add(googleScopes.driveWrite);
  }
  if (form.includeSheets) {
    scopes.add(googleScopes.sheetsRead);
    scopes.add(googleScopes.sheetsWrite);
  }
  if (form.includeCalendar) {
    scopes.add(googleScopes.calendarRead);
    scopes.add(googleScopes.calendarWrite);
  }
  return Array.from(scopes);
}

function newOAuthClientFormKey(provider: string) {
  return `${provider}__new_oauth_app`;
}

function hasAnyScope(connection: ConnectionAccount, scopes: string[]) {
  return scopes.some((scope) => connection.scopes.includes(scope));
}

function GoogleWorkspaceScopeToggles({ form, onChange }: { form: ConnectionForm; onChange: (patch: Partial<ConnectionForm>) => void }) {
  const items: Array<{ key: keyof Pick<ConnectionForm, "includeSend" | "includeDrive" | "includeSheets" | "includeCalendar">; title: string; body: string }> = [
    { key: "includeSend", title: "Gmail send", body: "Allow approved agents to send email from this account." },
    { key: "includeDrive", title: "Google Drive", body: "Allow approved agents to search, inspect, export, and create Drive files." },
    { key: "includeSheets", title: "Google Sheets", body: "Allow approved agents to read, append, and update spreadsheet values." },
    { key: "includeCalendar", title: "Google Calendar", body: "Allow approved agents to list availability and create or update events." },
  ];
  return (
    <div className="mt-3 rounded-lg border border-zinc-800 bg-zinc-900/35 p-3">
      <div className="text-xs font-semibold uppercase tracking-[0.16em] text-zinc-500">Google Workspace permissions</div>
      <p className="mt-1 text-xs leading-5 text-zinc-500">Gmail search/read is always requested. Turn on extra services before adding an account.</p>
      <div className="mt-3 grid gap-2 md:grid-cols-2">
        {items.map((item) => (
          <label key={item.key} className="flex cursor-pointer items-start gap-2 rounded-lg border border-zinc-800 bg-zinc-950/50 p-3 text-sm text-zinc-300">
            <input type="checkbox" checked={Boolean(form[item.key])} onChange={(event) => onChange({ [item.key]: event.target.checked })} className="mt-1 h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-emerald-500" />
            <span>
              <span className="font-medium text-zinc-100">{item.title}</span>
              <span className="mt-1 block text-xs leading-5 text-zinc-500">{item.body}</span>
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}

function GrantComposer({
  connection,
  grantForm,
  installedAgents,
  options,
  provider,
  onAgentId,
  onDefault,
  onGrant,
  onRevoke,
  onTarget,
  onTool,
}: {
  connection: ConnectionAccount;
  grantForm: ConnectionGrantForm;
  installedAgents: InstalledAgent[];
  options: ReturnType<typeof grantToolOptions>;
  provider: ConnectionProvider;
  onAgentId: (agentId: string) => void;
  onDefault: (defaultForProvider: boolean) => void;
  onGrant: () => void;
  onRevoke: (grant: ConnectionGrant) => void;
  onTarget: (target: "armorer" | "installed") => void;
  onTool: (tool: string) => void;
}) {
  return (
    <div>
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <div className="text-xs font-semibold uppercase tracking-[0.16em] text-emerald-300/80">Grant permissions</div>
          <p className="mt-1 text-sm leading-6 text-zinc-400">Choose one agent and the exact tools it can use from this account.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => onTarget("armorer")} className={`h-9 rounded-lg border px-3 text-sm transition ${grantForm.target === "armorer" ? "border-emerald-400/50 bg-emerald-500/15 text-emerald-100" : "border-zinc-800 text-zinc-400 hover:text-zinc-100"}`}>Armorer</button>
          <button type="button" onClick={() => onTarget("installed")} className={`h-9 rounded-lg border px-3 text-sm transition ${grantForm.target === "installed" ? "border-emerald-400/50 bg-emerald-500/15 text-emerald-100" : "border-zinc-800 text-zinc-400 hover:text-zinc-100"}`}>Installed agent</button>
        </div>
      </div>
      {grantForm.target === "installed" ? (
        <div className="mt-3 grid gap-3 md:grid-cols-[1fr_1fr]">
          <Field label="Installed agent">
            <select className={inputClass()} value={grantForm.agentId} onChange={(event) => onAgentId(event.target.value)}>
              <option value="">Choose agent</option>
              {installedAgents.map((agent) => <option key={agent.alias} value={agent.alias}>{agent.alias}</option>)}
            </select>
          </Field>
          <Field label="Manual alias">
            <input className={inputClass()} value={grantForm.agentId} onChange={(event) => onAgentId(event.target.value)} placeholder="Agent alias, e.g. NanoClaw3" />
          </Field>
        </div>
      ) : null}
      <div className="mt-3 grid gap-2 md:grid-cols-3">
        {options.map((option) => {
          const disabled = !connectionSupportsTool(provider, connection, option.tool);
          const selected = grantForm.tools.includes(option.tool);
          return (
            <button key={option.tool} type="button" onClick={() => onTool(option.tool)} disabled={disabled} className={`group min-h-24 rounded-xl border p-3 text-left transition ${selected ? "border-emerald-400/50 bg-emerald-500/12 text-emerald-50" : disabled ? "cursor-not-allowed border-zinc-800 bg-zinc-950/60 text-zinc-600" : "border-zinc-800 bg-zinc-950/60 text-zinc-300 hover:border-emerald-500/35 hover:text-zinc-100"}`}>
              <div className="flex items-start justify-between gap-2">
                <div className="font-medium">{option.label}</div>
                <span className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md border ${selected ? "border-emerald-400/60 bg-emerald-400/20 text-emerald-100" : "border-zinc-700 text-zinc-500"}`}>{selected ? <CheckCircle2 className="h-3.5 w-3.5" /> : null}</span>
              </div>
              <p className="mt-2 text-xs leading-5 opacity-75">{disabled ? option.disabledLabel || "Needs OAuth scope" : option.description}</p>
            </button>
          );
        })}
      </div>
      <label className="mt-3 flex cursor-pointer items-start gap-3 rounded-lg border border-zinc-800/80 bg-zinc-950/50 p-3">
        <input type="checkbox" checked={grantForm.defaultForProvider} onChange={(event) => onDefault(event.target.checked)} className="mt-1 h-4 w-4 rounded border-zinc-700 bg-zinc-950 text-emerald-500 focus:ring-emerald-500/30" />
        <span>
          <span className="block text-sm font-medium text-zinc-100">Default for this agent</span>
          <span className="mt-1 block text-xs leading-5 text-zinc-500">Use this account automatically when the selected agent has multiple {provider.name} grants.</span>
        </span>
      </label>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="text-xs text-zinc-500">Selected: <span className="font-mono text-zinc-300">{grantForm.tools.length ? grantForm.tools.join(", ") : "none"}</span></div>
        <button type="button" onClick={onGrant} className="inline-flex h-10 items-center justify-center rounded-lg bg-emerald-500 px-4 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400">Save Grant</button>
      </div>
      {connection.grants?.length ? (
        <div className="mt-3 grid gap-2">
          {connection.grants.map((grant) => (
            <div key={grant.id} className="rounded-lg border border-zinc-800/70 bg-zinc-900/30 px-3 py-3 text-sm">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-zinc-100">{grant.grantee_id}</span>
                    <span className="rounded-full border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-500">{grant.grantee_type === "armorer_agent" ? "Armorer" : "Installed agent"}</span>
                    {grant.default_for_provider ? <span className="rounded-full border border-emerald-400/40 bg-emerald-400/15 px-2 py-0.5 text-[11px] font-medium text-emerald-100">Default</span> : null}
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {grant.tools.map((tool) => <span key={tool} className={`rounded-md border px-2 py-1 text-xs ${tool.includes("send") || tool.includes("update") ? "border-amber-500/25 bg-amber-500/10 text-amber-100" : "border-emerald-500/20 bg-emerald-500/10 text-emerald-100"}`}>{grantToolLabel(tool)}</span>)}
                  </div>
                </div>
                <button type="button" onClick={() => onRevoke(grant)} className="text-left text-xs font-medium text-rose-200 hover:text-rose-100">Revoke</button>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Field({ label, help, children }: { label: string; help?: string; children: ReactNode }) {
  return (
    <div className="block">
      <div className="mb-2 flex items-center gap-2">
        <span className="block text-xs font-medium uppercase tracking-[0.14em] text-zinc-500">{label}</span>
        {help ? <InfoButton label={label} help={help} /> : null}
      </div>
      {children}
    </div>
  );
}

function InfoButton({ label, help }: { label: string; help: string }) {
  return (
    <span className="group relative inline-flex">
      <button
        type="button"
        aria-label={`${label} info`}
        className="inline-flex h-5 w-5 items-center justify-center rounded-md border border-zinc-800 bg-zinc-950 text-zinc-500 transition hover:border-emerald-500/40 hover:text-emerald-200 focus:border-emerald-500/60 focus:text-emerald-100 focus:outline-none focus:ring-2 focus:ring-emerald-500/20"
      >
        <CircleHelp className="h-3.5 w-3.5" />
      </button>
      <span className="pointer-events-none absolute left-1/2 top-7 z-30 hidden w-64 -translate-x-1/2 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-xs normal-case leading-5 tracking-normal text-zinc-300 shadow-2xl shadow-black/50 group-hover:block group-focus-within:block">
        {help}
      </span>
    </span>
  );
}

function HealthPill({ label, ok, warn = false }: { label: string; ok?: boolean; warn?: boolean }) {
  const Icon = ok ? CheckCircle2 : TriangleAlert;
  let shellClass = "border-zinc-800 bg-zinc-900/70";
  let iconClass = "text-zinc-500";
  let textClass = "text-zinc-400";
  let status = "Needs setup";
  if (ok) {
    shellClass = "border-emerald-500/30 bg-emerald-500/10";
    iconClass = "text-emerald-300";
    textClass = "text-emerald-100";
    status = "Healthy";
  } else if (warn) {
    shellClass = "border-amber-500/25 bg-amber-500/10";
    iconClass = "text-amber-300";
    textClass = "text-amber-100";
    status = "Pending";
  }
  return (
    <div className={`rounded-lg border px-3 py-2 ${shellClass}`}>
      <div className="flex items-center gap-2 text-xs font-medium text-zinc-300">
        <Icon className={`h-4 w-4 ${iconClass}`} />
        {label}
      </div>
      <div className={`mt-1 text-sm font-semibold ${textClass}`}>{status}</div>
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

function Metric({ label, value, compact = false }: { label: string; value: number; compact?: boolean }) {
  return (
    <div className={`rounded-lg border border-zinc-800 bg-zinc-900/35 ${compact ? "p-3" : "p-4"}`}>
      <div className="text-sm text-zinc-500">{label}</div>
      <div className={`${compact ? "mt-1 text-lg" : "mt-2 text-2xl"} font-semibold text-white`}>{value}</div>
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

function GoogleWorkspacePermissionStatus({ connection }: { connection: ConnectionAccount }) {
  const readReady = connection.scopes.includes(googleScopes.gmailRead);
  const sendReady = gmailHasSendScope(connection);
  const driveReady = hasAnyScope(connection, [googleScopes.driveRead, googleScopes.driveWrite]);
  const sheetsReady = hasAnyScope(connection, [googleScopes.sheetsRead, googleScopes.sheetsWrite]);
  const calendarReady = hasAnyScope(connection, [googleScopes.calendarRead, googleScopes.calendarWrite]);
  return (
    <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
      <PermissionPill label="Gmail read" ok={readReady} />
      <PermissionPill label="Gmail send" ok={sendReady} />
      <PermissionPill label="Drive" ok={driveReady} />
      <PermissionPill label="Sheets" ok={sheetsReady} />
      <PermissionPill label="Calendar" ok={calendarReady} />
    </div>
  );
}

function PermissionPill({ label, ok }: { label: string; ok: boolean }) {
  return (
    <div className={`rounded-lg border px-3 py-2 text-xs ${ok ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-100" : "border-amber-500/20 bg-amber-500/10 text-amber-100"}`}>
      <div className="font-semibold">{label}</div>
      <div className="mt-1 text-[11px] opacity-80">{ok ? "Ready" : "Needs OAuth scope"}</div>
    </div>
  );
}

function ProviderLogo({ provider, locked = false }: { provider: string; locked?: boolean }) {
  return (
    <div className={`relative flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl border ${locked ? "border-zinc-800 bg-zinc-950 opacity-55" : "border-zinc-700/70 bg-zinc-950 shadow-[0_0_35px_rgba(16,185,129,0.08)]"}`}>
      <div className="absolute inset-1 rounded-xl bg-gradient-to-br from-white/10 via-transparent to-emerald-400/10" />
      <div className="relative flex h-10 w-10 items-center justify-center overflow-hidden rounded-xl bg-white shadow-sm">
        <BrandLogo provider={provider} muted={locked} />
      </div>
    </div>
  );
}

function BrandLogo({ provider, muted = false }: { provider: string; muted?: boolean }) {
  const className = muted ? "h-8 w-8 grayscale" : "h-8 w-8";
  switch (provider) {
    case "gmail":
      return (
        <svg viewBox="0 0 64 64" className={className} aria-hidden="true">
          <path fill="#4285F4" d="M32 28.5v9.7h13.7A12.9 12.9 0 0 1 32 48.1 16.1 16.1 0 0 1 17.6 39l-8 6.2A25.8 25.8 0 0 0 32 58c14.8 0 25-10.4 25-25.1 0-1.7-.2-3-.4-4.4H32Z" />
          <path fill="#34A853" d="M17.6 39A16.1 16.1 0 0 1 17.6 25l-8-6.2a25.8 25.8 0 0 0 0 26.4l8-6.2Z" />
          <path fill="#FBBC04" d="M32 15.9c4 0 7.5 1.4 10.3 4.1l7.7-7.7A26 26 0 0 0 9.6 18.8l8 6.2A16.1 16.1 0 0 1 32 15.9Z" />
          <path fill="#EA4335" d="m50 12.3-7.7 7.7A14.6 14.6 0 0 0 32 15.9 16.1 16.1 0 0 0 17.6 25l-8-6.2A25.8 25.8 0 0 1 50 12.3Z" />
        </svg>
      );
    case "notion":
      return (
        <svg viewBox="0 0 64 64" className={className} aria-hidden="true">
          <rect x="6" y="6" width="52" height="52" rx="6" fill="#fff" />
          <rect x="6" y="6" width="52" height="52" rx="6" fill="none" stroke="#111" strokeWidth="4" />
          <text x="32" y="43" textAnchor="middle" fontFamily="Georgia, serif" fontSize="34" fontWeight="700" fill="#111">N</text>
        </svg>
      );
    case "google-calendar":
      return (
        <svg viewBox="0 0 64 64" className={className} aria-hidden="true">
          <rect x="10" y="8" width="44" height="48" rx="6" fill="#fff" />
          <path fill="#4285F4" d="M10 18a6 6 0 0 1 6-6h32a6 6 0 0 1 6 6v8H10v-8Z" />
          <path fill="#34A853" d="M10 46h11v10h-5a6 6 0 0 1-6-6v-4Z" />
          <path fill="#FBBC04" d="M43 46h11v4a6 6 0 0 1-6 6h-5V46Z" />
          <text x="32" y="43" textAnchor="middle" fontFamily="Arial, sans-serif" fontSize="19" fontWeight="800" fill="#4285F4">31</text>
        </svg>
      );
    case "google-drive":
      return (
        <svg viewBox="0 0 64 64" className={className} aria-hidden="true">
          <path fill="#0F9D58" d="M25 8h14l19 33H44L25 8Z" />
          <path fill="#4285F4" d="M17 56h38l7-12H24l-7 12Z" />
          <path fill="#F4B400" d="M6 44 25 8l7 12-19 36-7-12Z" />
          <path fill="#1E88E5" d="M24 44h38l-7 12H17l7-12Z" opacity=".9" />
        </svg>
      );
    case "slack":
      return (
        <svg viewBox="0 0 64 64" className={className} aria-hidden="true">
          <rect x="20" y="6" width="10" height="24" rx="5" fill="#36C5F0" />
          <rect x="8" y="20" width="22" height="10" rx="5" fill="#36C5F0" />
          <rect x="34" y="8" width="10" height="22" rx="5" fill="#2EB67D" />
          <rect x="34" y="20" width="22" height="10" rx="5" fill="#2EB67D" />
          <rect x="34" y="34" width="10" height="24" rx="5" fill="#ECB22E" />
          <rect x="34" y="34" width="22" height="10" rx="5" fill="#ECB22E" />
          <rect x="20" y="34" width="10" height="22" rx="5" fill="#E01E5A" />
          <rect x="8" y="34" width="22" height="10" rx="5" fill="#E01E5A" />
          <rect x="24" y="24" width="16" height="16" rx="3" fill="#fff" />
        </svg>
      );
    case "github":
      return (
        <svg viewBox="0 0 64 64" className={className} aria-hidden="true">
          <circle cx="32" cy="32" r="29" fill="#181717" />
          <path
            fill="#fff"
            d="M32 11.7c-11.4 0-20.7 9.3-20.7 20.8 0 9.1 5.9 16.8 14.1 19.6 1 .2 1.4-.4 1.4-1v-3.7c-5.7 1.2-6.9-2.4-6.9-2.4-.9-2.4-2.3-3-2.3-3-1.9-1.3.1-1.3.1-1.3 2.1.1 3.2 2.2 3.2 2.2 1.8 3.2 4.9 2.3 6.1 1.7.2-1.4.7-2.3 1.3-2.8-4.6-.5-9.4-2.3-9.4-10.2 0-2.3.8-4.1 2.1-5.6-.2-.5-.9-2.7.2-5.5 0 0 1.8-.6 5.8 2.1a19.8 19.8 0 0 1 10.5 0c4-2.7 5.8-2.1 5.8-2.1 1.1 2.8.4 5 .2 5.5 1.3 1.5 2.1 3.3 2.1 5.6 0 7.9-4.8 9.7-9.4 10.2.8.7 1.4 1.9 1.4 3.9v5.8c0 .6.4 1.2 1.4 1 8.2-2.8 14.1-10.5 14.1-19.6C52.7 21 43.4 11.7 32 11.7Z"
          />
        </svg>
      );
    case "jira":
      return (
        <svg viewBox="0 0 64 64" className={className} aria-hidden="true">
          <path fill="#2684FF" d="M55 9H30c0 6.5 5.3 11.8 11.8 11.8H46v4.1c0 6.5 5.3 11.8 11.8 11.8V11.8A2.8 2.8 0 0 0 55 9Z" />
          <path fill="#0052CC" d="M42.7 21.3H18c0 6.5 5.3 11.8 11.8 11.8H34v4.2c0 6.5 5.3 11.8 11.8 11.8V24.4a3.1 3.1 0 0 0-3.1-3.1Z" />
          <path fill="#0065FF" d="M30.4 33.6H6c0 6.5 5.3 11.8 11.8 11.8H22v4.1c0 6.5 5.3 11.8 11.8 11.8V37a3.4 3.4 0 0 0-3.4-3.4Z" />
        </svg>
      );
    case "linear":
      return (
        <svg viewBox="0 0 64 64" className={className} aria-hidden="true">
          <rect width="64" height="64" rx="14" fill="#5E6AD2" />
          <path fill="#fff" d="M14 44.5 44.5 14a20.6 20.6 0 0 1 4.1 3.1L17.1 48.6a20.5 20.5 0 0 1-3.1-4.1Zm-3-10.7L33.8 11a20.6 20.6 0 0 1 5.1 1.1L12.1 38.9a20.6 20.6 0 0 1-1.1-5.1Zm9.2 18.5 32.1-32.1c.8 1.6 1.4 3.3 1.8 5.1L25.3 54.1a20.6 20.6 0 0 1-5.1-1.8ZM10.4 27.1A21 21 0 0 1 27.1 10.4L10.4 27.1Z" opacity=".95" />
        </svg>
      );
    default:
      return <PlugZap className="h-5 w-5 text-zinc-900" />;
  }
}

function connectionInstructions(provider: string) {
  if (provider === "gmail") {
    return {
      summary: "Create one Google OAuth client, add this redirect URI, then connect a Google Workspace account. Gmail read is the base permission; Drive, Sheets, Calendar, and Gmail send are optional toggles before account authorization.",
      steps: [
        { label: "Enable Gmail, Drive, Sheets, and Calendar APIs in Google Cloud as needed.", href: "https://console.cloud.google.com/apis/library" },
        { label: "Configure the OAuth consent screen.", href: "https://console.cloud.google.com/apis/credentials/consent" },
        { label: "Create an OAuth client and add the redirect URI shown below.", href: "https://console.cloud.google.com/apis/credentials" },
        { label: "Paste the client ID and client secret, choose service permissions, save, then add an account." },
      ],
    };
  }
  if (provider === "notion") {
    return {
      summary: "Create a Notion internal integration, copy its secret token, then share the pages or databases Armorer should be able to use.",
      steps: [
        { label: "Open Notion integrations and create an internal integration.", href: "https://www.notion.so/my-integrations" },
        { label: "Copy the integration secret token from Notion." },
        { label: "Share the target pages or databases with that integration in Notion." },
        { label: "Paste the token here, save, then grant exact tools to Armorer or installed agents." },
      ],
    };
  }
  return {
    summary: "This connection is not active yet. The tile is here so the future catalog shape is visible without letting users configure unsupported providers.",
    steps: [{ label: "Provider support is coming soon." }, { label: "Connection setup will appear here when the adapter ships." }],
  };
}

function shortScope(value: string) {
  return String(value || "")
    .replace("https://www.googleapis.com/auth/", "")
    .replace(/^gmail\./, "gmail.")
    .replace(/^notion\./, "notion.");
}
