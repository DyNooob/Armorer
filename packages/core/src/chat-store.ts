import { existsSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";

import { sanitizeTextForDisplay } from "./redaction.js";
import { type ArmorerCoreStorage, writeJsonAtomic } from "./storage.js";

export type StoredChatRole = "system" | "user" | "assistant";

export interface StoredChatMessage {
  role: StoredChatRole;
  text: string;
  ts: number;
}

export interface StoredChatSession {
  id: string;
  surface: string;
  title: string;
  updated_at: number;
  created_at: number;
  messages: StoredChatMessage[];
  metadata?: Record<string, unknown>;
}

export interface AppendChatMessagesInput {
  storage: ArmorerCoreStorage;
  surface: string;
  sessionId: string;
  messages: Array<{ role: string; text: string; ts?: number }>;
  title?: string;
  metadata?: Record<string, unknown>;
  now?: () => number;
}

export async function appendChatMessages(input: AppendChatMessagesInput): Promise<StoredChatSession> {
  const now = input.now?.() ?? Date.now() / 1000;
  const surface = safeSegment(input.surface || "manager");
  const sessionId = safeSegment(input.sessionId || "web");
  const existing = await readChatSession(input.storage, surface, sessionId);
  const nextMessages = input.messages
    .map((message) => normalizeMessage(message, now))
    .filter((message) => message.text.trim());
  const session: StoredChatSession = {
    id: sessionId,
    surface,
    title: sanitizeTextForDisplay(input.title || existing?.title || deriveTitle([...(existing?.messages || []), ...nextMessages])),
    created_at: existing?.created_at || now,
    updated_at: now,
    messages: [...(existing?.messages || []), ...nextMessages].slice(-500),
    metadata: {
      ...(existing?.metadata || {}),
      ...(input.metadata || {}),
    },
  };
  await writeJsonAtomic(chatSessionPath(input.storage, surface, sessionId), session);
  return session;
}

export async function readChatSession(storage: ArmorerCoreStorage, surface: string, sessionId: string): Promise<StoredChatSession | null> {
  const path = chatSessionPath(storage, safeSegment(surface || "manager"), safeSegment(sessionId || "web"));
  if (!existsSync(path)) return null;
  return normalizeSession(JSON.parse(await readFile(path, "utf8")));
}

export async function listChatSessions(storage: ArmorerCoreStorage, surface = "manager", limit = 20): Promise<StoredChatSession[]> {
  const dir = chatSurfaceDir(storage, safeSegment(surface || "manager"));
  if (!existsSync(dir)) return [];
  const names = (await readdir(dir)).filter((name) => name.endsWith(".json") && !name.startsWith("."));
  const sessions: StoredChatSession[] = [];
  for (const name of names) {
    try {
      const session = normalizeSession(JSON.parse(await readFile(join(dir, name), "utf8")));
      if (session) sessions.push(session);
    } catch {
      // Ignore malformed history files; they should not break the chat UI.
    }
  }
  return sessions
    .sort((left, right) => right.updated_at - left.updated_at)
    .slice(0, Math.max(1, Math.min(limit, 100)));
}

export async function upsertChatSession(input: {
  storage: ArmorerCoreStorage;
  surface: string;
  sessionId: string;
  messages: Array<{ role: string; text: string; ts?: number }>;
  title?: string;
  metadata?: Record<string, unknown>;
  now?: () => number;
}): Promise<StoredChatSession> {
  const now = input.now?.() ?? Date.now() / 1000;
  const surface = safeSegment(input.surface || "manager");
  const sessionId = safeSegment(input.sessionId || "web");
  const messages = input.messages.map((message) => normalizeMessage(message, now)).filter((message) => message.text.trim());
  const existing = await readChatSession(input.storage, surface, sessionId);
  const session: StoredChatSession = {
    id: sessionId,
    surface,
    title: sanitizeTextForDisplay(input.title || existing?.title || deriveTitle(messages)),
    created_at: existing?.created_at || now,
    updated_at: now,
    messages: messages.slice(-500),
    metadata: {
      ...(existing?.metadata || {}),
      ...(input.metadata || {}),
    },
  };
  await writeJsonAtomic(chatSessionPath(input.storage, surface, sessionId), session);
  return session;
}

export async function renameChatSession(input: {
  storage: ArmorerCoreStorage;
  surface: string;
  sessionId: string;
  title: string;
  now?: () => number;
}): Promise<StoredChatSession | null> {
  const surface = safeSegment(input.surface || "manager");
  const sessionId = safeSegment(input.sessionId || "web");
  const existing = await readChatSession(input.storage, surface, sessionId);
  if (!existing) return null;
  const now = input.now?.() ?? Date.now() / 1000;
  const session: StoredChatSession = {
    ...existing,
    title: sanitizeTextForDisplay(input.title || existing.title || deriveTitle(existing.messages)),
    updated_at: now,
  };
  await writeJsonAtomic(chatSessionPath(input.storage, surface, sessionId), session);
  return session;
}

export async function deleteChatSession(storage: ArmorerCoreStorage, surface: string, sessionId: string): Promise<boolean> {
  const path = chatSessionPath(storage, safeSegment(surface || "manager"), safeSegment(sessionId || "web"));
  if (!existsSync(path)) return false;
  await rm(path, { force: true });
  return true;
}

function normalizeMessage(message: { role: string; text: string; ts?: number }, fallbackTs: number): StoredChatMessage {
  const role = normalizeRole(message.role);
  return {
    role,
    text: sanitizeTextForDisplay(String(message.text || "")),
    ts: Number(message.ts || fallbackTs) || fallbackTs,
  };
}

function normalizeSession(value: unknown): StoredChatSession | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = safeSegment(String(record.id || ""));
  const surface = safeSegment(String(record.surface || "manager"));
  if (!id) return null;
  const messages = Array.isArray(record.messages)
    ? record.messages.map((message) => {
        const item = message && typeof message === "object" ? message as Record<string, unknown> : {};
        return normalizeMessage({ role: String(item.role || "system"), text: String(item.text || ""), ts: Number(item.ts || 0) }, Number(record.updated_at || Date.now() / 1000));
      })
    : [];
  return {
    id,
    surface,
    title: sanitizeTextForDisplay(String(record.title || deriveTitle(messages))),
    created_at: Number(record.created_at || record.updated_at || Date.now() / 1000),
    updated_at: Number(record.updated_at || record.created_at || Date.now() / 1000),
    messages,
    metadata: record.metadata && typeof record.metadata === "object" && !Array.isArray(record.metadata)
      ? record.metadata as Record<string, unknown>
      : {},
  };
}

function deriveTitle(messages: Array<{ role: string; text: string }>): string {
  const firstUser = messages.find((message) => message.role === "user" && message.text.trim())?.text.trim();
  if (!firstUser) return "New chat";
  return firstUser.replace(/\s+/g, " ").slice(0, 72);
}

function normalizeRole(role: string): StoredChatRole {
  const normalized = String(role || "").toLowerCase();
  if (normalized === "user" || normalized === "assistant" || normalized === "system") return normalized;
  return "system";
}

function safeSegment(value: string): string {
  return basename(String(value || "").trim().replace(/[^a-zA-Z0-9_.:-]/g, "_")).slice(0, 120);
}

function chatSurfaceDir(storage: ArmorerCoreStorage, surface: string): string {
  return join(storage.paths.configDir, "chats", surface);
}

function chatSessionPath(storage: ArmorerCoreStorage, surface: string, sessionId: string): string {
  return join(chatSurfaceDir(storage, surface), `${sessionId}.json`);
}
