import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { ArmorerConfigStoreOptions } from "./config.js";
import { writeJsonAtomic } from "./storage.js";

type JsonRecord = Record<string, unknown>;

export interface ChannelCredentialField {
  key: string;
  label: string;
  secretKey: string;
  required: boolean;
}

export interface ChannelCatalogEntry {
  key: string;
  name: string;
  description: string;
  supportsThreads: boolean;
  setupMode: "token" | "credentials" | "pairing" | "native";
  pairable: boolean;
  runtime: "live" | "external" | "native" | "planned";
  pairingInstructions: string;
  credentials: ChannelCredentialField[];
}

interface ChannelState {
  version: 1;
  enabled: string[];
  pairings: ChannelPairingRecord[];
  destinations: ChannelDestinationRecord[];
}

interface ChannelPairingRecord {
  id: string;
  channel: string;
  code: string;
  status: "pending" | "consumed" | "expired" | "cancelled";
  created_at: string;
  expires_at: string;
  consumed_at?: string;
  platform_id?: string;
  user_id?: string;
}

interface ChannelDestinationRecord {
  id: string;
  channel: string;
  platform_id: string;
  thread_id: string | null;
  display_name: string;
  is_group: boolean;
  role: "admin" | "operator" | "alert";
  created_at: string;
}

export const ARMORER_CHANNEL_CATALOG: ChannelCatalogEntry[] = [
  {
    key: "telegram",
    name: "Telegram",
    description: "BotFather token with one-time chat pairing, matching NanoClaw's default guided setup.",
    supportsThreads: false,
    setupMode: "pairing",
    pairable: true,
    runtime: "live",
    pairingInstructions: "Send the exact 4-digit code to the Telegram bot. Armorer consumes it live, registers the chat, and replies when pairing succeeds.",
    credentials: [{ key: "bot_token", label: "Bot token", secretKey: "ARMORER_TELEGRAM_BOT_TOKEN", required: true }]
  },
  {
    key: "slack",
    name: "Slack",
    description: "Slack app credentials for event routing, slash commands, and channel delivery.",
    supportsThreads: true,
    setupMode: "credentials",
    pairable: false,
    runtime: "planned",
    pairingInstructions: "Create the Slack app credentials now; live event routing will use the same channel registry contract.",
    credentials: [
      { key: "bot_token", label: "Bot token", secretKey: "ARMORER_SLACK_BOT_TOKEN", required: true },
      { key: "signing_secret", label: "Signing secret", secretKey: "ARMORER_SLACK_SIGNING_SECRET", required: true },
      { key: "app_token", label: "App token", secretKey: "ARMORER_SLACK_APP_TOKEN", required: false }
    ]
  },
  {
    key: "discord",
    name: "Discord",
    description: "Discord bot credentials with DM/channel routing support.",
    supportsThreads: true,
    setupMode: "credentials",
    pairable: false,
    runtime: "planned",
    pairingInstructions: "Create the Discord bot credentials now; live gateway routing will use the same channel registry contract.",
    credentials: [
      { key: "bot_token", label: "Bot token", secretKey: "ARMORER_DISCORD_BOT_TOKEN", required: true },
      { key: "application_id", label: "Application ID", secretKey: "ARMORER_DISCORD_APPLICATION_ID", required: true },
      { key: "public_key", label: "Public key", secretKey: "ARMORER_DISCORD_PUBLIC_KEY", required: true }
    ]
  },
  {
    key: "whatsapp",
    name: "WhatsApp",
    description: "WhatsApp pairing-code or QR setup, modeled after NanoClaw's channel installer.",
    supportsThreads: false,
    setupMode: "pairing",
    pairable: true,
    runtime: "external",
    pairingInstructions: "Use the WhatsApp pairing code from the external adapter runtime, then bind the destination into this registry.",
    credentials: [{ key: "phone_number", label: "Phone number", secretKey: "ARMORER_WHATSAPP_PHONE_NUMBER", required: false }]
  },
  {
    key: "signal",
    name: "Signal",
    description: "Signal CLI account pairing and message delivery.",
    supportsThreads: false,
    setupMode: "pairing",
    pairable: true,
    runtime: "external",
    pairingInstructions: "Use Signal CLI pairing in the runtime context, then bind the destination into this registry.",
    credentials: [{ key: "phone_number", label: "Phone number", secretKey: "ARMORER_SIGNAL_PHONE_NUMBER", required: true }]
  },
  {
    key: "imessage",
    name: "iMessage",
    description: "Host-native macOS messaging adapter.",
    supportsThreads: false,
    setupMode: "native",
    pairable: false,
    runtime: "native",
    pairingInstructions: "Use the macOS Messages adapter on the host; no token is required.",
    credentials: []
  },
  {
    key: "teams",
    name: "Teams",
    description: "Microsoft Teams bot setup with Azure app credentials.",
    supportsThreads: true,
    setupMode: "credentials",
    pairable: false,
    runtime: "planned",
    pairingInstructions: "Create the Teams bot credentials now; live Bot Framework routing will use the same channel registry contract.",
    credentials: [
      { key: "app_id", label: "App ID", secretKey: "ARMORER_TEAMS_APP_ID", required: true },
      { key: "app_password", label: "App password", secretKey: "ARMORER_TEAMS_APP_PASSWORD", required: true },
      { key: "tenant_id", label: "Tenant ID", secretKey: "ARMORER_TEAMS_TENANT_ID", required: false }
    ]
  }
];

const CHANNEL_CONFIG_FILE = "channels.json";
const IMPLEMENTED_CHANNELS = new Set(["telegram"]);
let channelSyncMutex: Promise<unknown> = Promise.resolve();

export async function armorerChannelsSummary(options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { ArmorerConfigStore } = await import("./config.js");
  const store = new ArmorerConfigStore(options);
  const state = await loadChannelState(store.configDir);
  const catalog = await Promise.all(
    ARMORER_CHANNEL_CATALOG.map(async (entry) => {
      const credentialStatus = Object.fromEntries(
        await Promise.all(entry.credentials.map(async (field) => [field.secretKey, Boolean(await store.getKey(field.secretKey))]))
      );
      const requiredReady = entry.credentials.filter((field) => field.required).every((field) => Boolean(credentialStatus[field.secretKey]));
      const activePairing = state.pairings.find((item) => item.channel === entry.key && item.status === "pending");
      return {
        ...entry,
        implemented: IMPLEMENTED_CHANNELS.has(entry.key),
        enabled: state.enabled.includes(entry.key),
        configured: entry.credentials.length ? requiredReady : entry.setupMode === "native",
        credential_status: credentialStatus,
        paired: state.destinations.some((item) => item.channel === entry.key) || Boolean(activePairing && activePairing.status === "consumed"),
        active_pairing: activePairing ? sanitizePairing(activePairing) : null
      };
    })
  );
  return {
    catalog,
    enabled: state.enabled,
    pairings: state.pairings.map(sanitizePairing),
    destinations: state.destinations,
    router: {
      inbox_mode: "flue-session",
      destination_mapping: true,
      admin_roles: true,
      parity_target: "nanoclaw-channel-adapter-registry",
      live_adapters: ARMORER_CHANNEL_CATALOG.filter((entry) => entry.runtime === "live").map((entry) => entry.key),
      external_adapters: ARMORER_CHANNEL_CATALOG.filter((entry) => entry.runtime === "external").map((entry) => entry.key),
      planned_adapters: ARMORER_CHANNEL_CATALOG.filter((entry) => entry.runtime === "planned").map((entry) => entry.key)
    }
  };
}

export async function updateArmorerChannels(payload: JsonRecord, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { ArmorerConfigStore, ARMORER_TELEGRAM_BOT_TOKEN_KEY, findTelegramTokenOwnerConflict } = await import("./config.js");
  const store = new ArmorerConfigStore(options);
  const state = await loadChannelState(store.configDir);
  const enabled = Array.isArray(payload.enabled) ? payload.enabled.map(String) : state.enabled;
  state.enabled = [...new Set(enabled.map((item) => item.trim().toLowerCase()).filter((item) => IMPLEMENTED_CHANNELS.has(item)))];
  const credentials = recordValue(payload.credentials) || {};
  for (const entry of ARMORER_CHANNEL_CATALOG) {
    const channelValues = recordValue(credentials[entry.key]) || {};
    for (const field of entry.credentials) {
      if (field.key in channelValues) {
        const value = String(channelValues[field.key] || "").trim();
        if (field.secretKey === ARMORER_TELEGRAM_BOT_TOKEN_KEY) {
          const conflict = await findTelegramTokenOwnerConflict(value, { owner_type: "armorer", owner_alias: "armorer" }, options);
          if (conflict) return conflict;
        }
        if (value) await store.setKey(field.secretKey, value);
      }
    }
  }
  await saveChannelState(store.configDir, state);
  return { ok: true };
}

export async function startArmorerChannelPairing(channel: string, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const normalized = String(channel || "").trim().toLowerCase();
  const entry = ARMORER_CHANNEL_CATALOG.find((item) => item.key === normalized);
  if (!entry) return { ok: false, message: `Unknown channel '${normalized}'.` };
  if (!IMPLEMENTED_CHANNELS.has(entry.key)) return { ok: false, message: `${entry.name} is coming soon.` };
  if (!entry.pairable) return { ok: false, message: `${entry.name} does not use a pairing-code setup.` };
  const { ArmorerConfigStore, findTelegramTokenOwnerConflict } = await import("./config.js");
  const store = new ArmorerConfigStore(options);
  for (const field of entry.credentials.filter((item) => item.required)) {
    if (!(await store.getKey(field.secretKey))) return { ok: false, message: `${field.label} is required before pairing ${entry.name}.` };
  }
  if (normalized === "telegram") {
    const token = await store.getArmorerTelegramBotToken();
    const conflict = await findTelegramTokenOwnerConflict(token, { owner_type: "armorer", owner_alias: "armorer" }, options);
    if (conflict) return conflict;
  }
  const state = await loadChannelState(store.configDir);
  const now = new Date();
  const record: ChannelPairingRecord = {
    id: randomUUID(),
    channel: normalized,
    code: generatePairingCode(state),
    status: "pending",
    created_at: now.toISOString(),
    expires_at: ""
  };
  state.pairings = state.pairings
    .map((item) => (item.channel === normalized && item.status === "pending" ? { ...item, status: "cancelled" as const } : item))
    .slice(-49);
  state.pairings.push(record);
  if (!state.enabled.includes(normalized)) state.enabled.push(normalized);
  await saveChannelState(store.configDir, state);
  return {
    ok: true,
    channel: normalized,
    pairing: sanitizePairing(record),
    message: `Pairing code created for ${entry.name}. Send the exact code to the channel adapter.`
  };
}

export async function unpairArmorerChannel(channel: string, options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const normalized = String(channel || "").trim().toLowerCase();
  const entry = ARMORER_CHANNEL_CATALOG.find((item) => item.key === normalized);
  if (!entry) return { ok: false, message: `Unknown channel '${normalized}'.` };
  if (!IMPLEMENTED_CHANNELS.has(entry.key)) return { ok: false, message: `${entry.name} is coming soon.` };
  const { ArmorerConfigStore } = await import("./config.js");
  const store = new ArmorerConfigStore(options);
  const state = await loadChannelState(store.configDir);
  const destinationCount = state.destinations.filter((item) => item.channel === normalized).length;
  state.destinations = state.destinations.filter((item) => item.channel !== normalized);
  state.pairings = state.pairings.map((item) =>
    item.channel === normalized && item.status === "pending" ? { ...item, status: "cancelled" as const } : item
  );
  await saveChannelState(store.configDir, state);
  return {
    ok: true,
    channel: normalized,
    message: destinationCount
      ? `Removed ${destinationCount} ${entry.name} destination${destinationCount === 1 ? "" : "s"}.`
      : `${entry.name} was already unpaired.`
  };
}

export function syncArmorerChannelPairings(options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const next = channelSyncMutex.then(() => syncArmorerChannelPairingsUnlocked(options));
  channelSyncMutex = next.catch(() => undefined);
  return next;
}

async function syncArmorerChannelPairingsUnlocked(options: ArmorerConfigStoreOptions = {}): Promise<JsonRecord> {
  const { ArmorerConfigStore } = await import("./config.js");
  const store = new ArmorerConfigStore(options);
  const state = await loadChannelState(store.configDir);
  const consumed = [];
  const handled = [];
  const errors = [];
  const inspected = [];
  let token = "";
  const pendingTelegram = state.pairings.filter(
    (item) => item.channel === "telegram" && item.status === "pending"
  );
  if (pendingTelegram.length) {
    token = await store.getArmorerTelegramBotToken();
    if (!token) {
      errors.push("Telegram bot token is not configured.");
    } else {
      try {
        const result = await consumeTelegramPairings(token, pendingTelegram);
        inspected.push(...result.inspected);
        const maxMatchedUpdateId = result.matches.reduce<number | null>(
          (max, match) => Math.max(max ?? match.update_id, match.update_id),
          null
        );
        if (maxMatchedUpdateId !== null) await acknowledgeTelegramUpdates(token, maxMatchedUpdateId + 1);
        const latestState = result.matches.length ? await loadChannelState(store.configDir) : null;
        for (const match of result.matches) {
          const chat = match.chat;
          if (!chat || !latestState) continue;
          const pairing = latestState?.pairings.find((item) => item.id === match.pairing.id);
          if (!pairing || pairing.status !== "pending") continue;
          pairing.status = "consumed";
          pairing.consumed_at = new Date().toISOString();
          pairing.platform_id = String(chat.id);
          pairing.user_id = String(match.from?.id || chat.id);
          if (!latestState.destinations.some((item) => item.channel === "telegram" && item.platform_id === String(chat.id))) {
            latestState.destinations.push({
              id: randomUUID(),
              channel: "telegram",
              platform_id: String(chat.id),
              thread_id: null,
              display_name: telegramDisplayName(match),
              is_group: chat.type !== "private",
              role: "admin",
              created_at: new Date().toISOString()
            });
          }
          await sendTelegramMessage(token, chat.id, "Armorer Telegram pairing complete. You can return to the Armorer settings page.");
          consumed.push({ channel: "telegram", chat_id: String(chat.id), user_id: String(match.from?.id || chat.id) });
        }
        if (consumed.length && latestState) await saveChannelState(store.configDir, latestState);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
  }
  token = token || await store.getArmorerTelegramBotToken();
  if (token) {
    try {
      const messageResult = await consumeTelegramMessages(token, await loadChannelState(store.configDir), store.configDir);
      handled.push(...messageResult.handled);
      inspected.push(...messageResult.inspected);
      if (messageResult.maxUpdateId !== null) await acknowledgeTelegramUpdates(token, messageResult.maxUpdateId + 1);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return {
    ok: errors.length === 0,
    consumed,
    handled,
    errors,
    inspected,
    message: consumed.length
      ? `Paired ${consumed.length} channel destination.`
      : handled.length
        ? `Handled ${handled.length} channel message${handled.length === 1 ? "" : "s"}.`
      : errors.length
        ? errors.join(" ")
        : inspected.length
          ? `Saw ${inspected.length} Telegram message${inspected.length === 1 ? "" : "s"}, but none matched the active pairing code.`
        : "No pending channel pairing messages were found."
  };
}

async function loadChannelState(configDir: string): Promise<ChannelState> {
  const path = join(configDir, CHANNEL_CONFIG_FILE);
  if (!existsSync(path)) return emptyChannelState();
  try {
    const raw = JSON.parse(await readFile(path, "utf8"));
    const parsed = recordValue(raw) || {};
    return {
      version: 1,
      enabled: Array.isArray(parsed.enabled) ? parsed.enabled.map(String) : [],
      pairings: Array.isArray(parsed.pairings) ? (parsed.pairings as ChannelPairingRecord[]) : [],
      destinations: Array.isArray(parsed.destinations) ? (parsed.destinations as ChannelDestinationRecord[]) : []
    };
  } catch {
    return emptyChannelState();
  }
}

async function saveChannelState(configDir: string, state: ChannelState): Promise<void> {
  await writeJsonAtomic(join(configDir, CHANNEL_CONFIG_FILE), state);
}

function emptyChannelState(): ChannelState {
  return { version: 1, enabled: [], pairings: [], destinations: [] };
}

function sanitizePairing(pairing: ChannelPairingRecord): JsonRecord {
  return {
    id: pairing.id,
    channel: pairing.channel,
    code: pairing.status === "pending" ? pairing.code : "",
    status: pairing.status,
    created_at: pairing.created_at,
    expires_at: pairing.expires_at,
    consumed_at: pairing.consumed_at || "",
    platform_id: pairing.platform_id || "",
    user_id: pairing.user_id || ""
  };
}

type TelegramUpdate = {
  update_id: number;
  message?: {
    text?: string;
    chat?: { id: number | string; type?: string; username?: string; title?: string; first_name?: string; last_name?: string };
    from?: { id: number | string; username?: string; first_name?: string; last_name?: string };
  };
};

async function consumeTelegramPairings(
  token: string,
  pairings: ChannelPairingRecord[]
): Promise<{
  matches: Array<{ pairing: ChannelPairingRecord; update_id: number; chat: NonNullable<TelegramUpdate["message"]>["chat"]; from: NonNullable<TelegramUpdate["message"]>["from"] }>;
  inspected: Array<{ update_id: number; chat_id: string; from_id: string; text: string; extracted_code: string }>;
  maxUpdateId: number | null;
}> {
  const response = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ timeout: 0, limit: 100, allowed_updates: ["message"] })
  });
  const payload = await response.json().catch(() => ({})) as { ok?: boolean; result?: TelegramUpdate[]; description?: string };
  if (!response.ok || payload.ok === false) throw new Error(payload.description || `Telegram getUpdates failed with ${response.status}.`);
  const updates = Array.isArray(payload.result) ? payload.result : [];
  let maxUpdateId: number | null = null;
  const matches = [];
  const inspected = [];
  for (const update of updates) {
    if (typeof update.update_id === "number") maxUpdateId = Math.max(maxUpdateId ?? update.update_id, update.update_id);
    const text = String(update.message?.text || "").trim().toUpperCase();
    const chat = update.message?.chat;
    if (!text || !chat) continue;
    const extractedCode = extractPairingCode(text) || "";
    inspected.push({
      update_id: update.update_id,
      chat_id: String(chat.id),
      from_id: String(update.message?.from?.id || ""),
      text: redactTelegramPairingText(text),
      extracted_code: extractedCode
    });
    const pairing = pairings.find((item) => extractedCode === item.code.toUpperCase());
    if (pairing) matches.push({ pairing, update_id: update.update_id, chat, from: update.message?.from });
  }
  return { matches, inspected, maxUpdateId };
}

async function consumeTelegramMessages(
  token: string,
  state: ChannelState,
  configDir: string
): Promise<{
  handled: Array<{ channel: string; chat_id: string; user_id: string }>;
  inspected: Array<{ update_id: number; chat_id: string; from_id: string; text: string; routed: boolean }>;
  maxUpdateId: number | null;
}> {
  const destinations = state.destinations.filter((item) => item.channel === "telegram");
  if (!destinations.length) return { handled: [], inspected: [], maxUpdateId: null };
  const response = await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ timeout: 0, limit: 10, allowed_updates: ["message"] })
  });
  const payload = await response.json().catch(() => ({})) as { ok?: boolean; result?: TelegramUpdate[]; description?: string };
  if (!response.ok || payload.ok === false) throw new Error(payload.description || `Telegram getUpdates failed with ${response.status}.`);
  const updates = Array.isArray(payload.result) ? payload.result : [];
  const handled = [];
  const inspected = [];
  let maxUpdateId: number | null = null;
  for (const update of updates) {
    const text = String(update.message?.text || "").trim();
    const chat = update.message?.chat;
    if (!text || !chat) continue;
    const destination = destinations.find((item) => item.platform_id === String(chat.id));
    inspected.push({
      update_id: update.update_id,
      chat_id: String(chat.id),
      from_id: String(update.message?.from?.id || ""),
      text: redactTelegramMessageText(text),
      routed: Boolean(destination)
    });
    if (!destination) continue;
    if (typeof update.update_id === "number") maxUpdateId = Math.max(maxUpdateId ?? update.update_id, update.update_id);
    await sendTelegramChatAction(token, chat.id, "typing");
    const reply = await runArmorerFlueTurn({
      prompt: text,
      sessionId: `telegram:${chat.id}`,
      configDir,
      metadata: {
        channel: "telegram",
        chat_id: String(chat.id),
        user_id: String(update.message?.from?.id || chat.id),
        destination_id: destination.id,
        display_name: destination.display_name
      }
    });
    await sendTelegramMessage(token, chat.id, reply);
    handled.push({ channel: "telegram", chat_id: String(chat.id), user_id: String(update.message?.from?.id || chat.id) });
  }
  return { handled, inspected, maxUpdateId };
}

async function acknowledgeTelegramUpdates(token: string, offset: number): Promise<void> {
  await fetch(`https://api.telegram.org/bot${token}/getUpdates`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ offset, timeout: 0, limit: 1, allowed_updates: ["message"] })
  }).catch(() => undefined);
}

async function sendTelegramMessage(token: string, chatId: number | string, text: string): Promise<void> {
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text })
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { description?: string };
    throw new Error(payload.description || `Telegram sendMessage failed with ${response.status}.`);
  }
}

async function sendTelegramChatAction(token: string, chatId: number | string, action: string): Promise<void> {
  await fetch(`https://api.telegram.org/bot${token}/sendChatAction`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, action })
  }).catch(() => undefined);
}

async function runArmorerFlueTurn(input: { prompt: string; sessionId: string; configDir: string; metadata: JsonRecord }): Promise<string> {
  const payload = JSON.stringify({
    prompt: input.prompt,
    session_id: input.sessionId,
    source: "telegram",
    metadata: input.metadata,
    config_dir: input.configDir
  });
  try {
    const stdout = await runCommandWithInput(
      process.execPath,
      [join(workspaceRoot(), "packages", "agent-flue", "dist", "index.js"), "run"],
      payload,
      {
        timeout: Number(process.env.ARMORER_CHANNEL_AGENT_TIMEOUT_MS || 120000),
        maxBuffer: 1024 * 1024 * 4
      }
    );
    const parsed = JSON.parse(stdout) as { response?: { message?: unknown; status?: unknown } };
    const message = String(parsed.response?.message || "").trim();
    if (message) return message.slice(0, 3900);
    return "Armorer completed the turn without a text response.";
  } catch (error) {
    return `Armorer could not run the agent for this Telegram message: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function runCommandWithInput(
  command: string,
  args: string[],
  input: string,
  options: { timeout: number; maxBuffer: number }
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`${command} timed out after ${options.timeout}ms`));
    }, options.timeout);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > options.maxBuffer) {
        child.kill("SIGTERM");
        reject(new Error(`${command} exceeded stdout buffer.`));
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim() || `${command} exited with ${code}.`));
    });
    child.stdin.end(input);
  });
}

function workspaceRoot(): string {
  let current = process.cwd();
  for (let index = 0; index < 8; index += 1) {
    if (existsSync(join(current, "pnpm-workspace.yaml"))) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return process.cwd();
}

function telegramDisplayName(match: { chat: NonNullable<TelegramUpdate["message"]>["chat"]; from: NonNullable<TelegramUpdate["message"]>["from"] }): string {
  return [
    match.chat?.title,
    match.chat?.username ? `@${match.chat.username}` : "",
    [match.from?.first_name || match.chat?.first_name || "", match.from?.last_name || match.chat?.last_name || ""].join(" ").trim()
  ].find((item) => String(item || "").trim()) || String(match.chat?.id || "Telegram");
}

function generatePairingCode(state: ChannelState): string {
  const active = new Set(state.pairings.filter((item) => item.status === "pending").map((item) => item.code));
  for (let index = 0; index < 50; index++) {
    const code = Math.floor(Math.random() * 10000).toString().padStart(4, "0");
    if (!active.has(code)) return code;
  }
  throw new Error("Could not allocate a free pairing code.");
}

function extractPairingCode(text: string): string | null {
  const trimmed = text.normalize("NFKC").replace(/[\u200B-\u200F\uFEFF]/g, "").trim().toUpperCase();
  const addressed = trimmed.match(/^@[A-Z0-9_]+\s+(\d{4})$/);
  if (addressed) return addressed[1] || null;
  const start = trimmed.match(/^\/START(?:@[A-Z0-9_]+)?(?:\s+|_)(\d{4})$/);
  if (start) return start[1] || null;
  const bare = trimmed.match(/^(\d{4})$/);
  if (bare) return bare[1] || null;
  const standalone = trimmed.match(/(?:^|[^0-9])(\d{4})(?:[^0-9]|$)/);
  return standalone ? standalone[1] || null : null;
}

function redactTelegramPairingText(text: string): string {
  const trimmed = text.trim();
  if (/^\d{4}$/.test(trimmed)) return "####";
  return trimmed.replace(/\d{4}/g, "####").slice(0, 80);
}

function redactTelegramMessageText(text: string): string {
  const normalized = text.trim().replace(/\s+/g, " ");
  return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
}

function recordValue(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : null;
}
