import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import type { JsonObject } from "@armorer/shared";

export type LearningProposalKind = "memory" | "skill";
export type LearningProposalStatus = "pending" | "applied" | "dismissed";

export interface LearningProposal {
  id: string;
  kind: LearningProposalKind;
  title: string;
  proposal_json: JsonObject;
  status: LearningProposalStatus;
  created_at: number;
  updated_at: number;
  session_id?: string;
  run_id?: string;
}

export interface LearningStoreOptions {
  configDir: string;
}

export interface CreateLearningProposalInput extends LearningStoreOptions {
  kind: LearningProposalKind;
  title: string;
  proposal: JsonObject;
  sessionId?: string;
  runId?: string;
}

export async function searchArmorerMemories(options: LearningStoreOptions, query = "", limit = 6): Promise<JsonObject> {
  const files = ["USER.md", "MEMORY.md", "OPERATIONS.md", "SESSIONS.md"];
  const records = [];
  for (const file of files) {
    const content = await readText(join(memoryDir(options.configDir), file));
    if (!content.trim()) continue;
    const snippets = relevantSnippets(content, query, 4);
    if (snippets.length) records.push({ id: file.replace(/\.md$/i, "").toLowerCase(), path: file, snippets });
  }
  return { memories: records.slice(0, Math.max(1, limit)) };
}

export async function loadArmorerSkills(options: LearningStoreOptions, query = "", limit = 4): Promise<JsonObject> {
  const root = skillsDir(options.configDir);
  const entries = await safeReaddir(root);
  const skills = [];
  for (const entry of entries) {
    if (!safeSegment(entry)) continue;
    const content = await readText(join(root, entry, "SKILL.md"));
    if (!content.trim()) continue;
    const haystack = `${entry}\n${content}`.toLowerCase();
    if (query && !queryTerms(query).some((term) => haystack.includes(term))) continue;
    skills.push({ name: entry, content: truncate(content, 5000) });
    if (skills.length >= limit) break;
  }
  return { skills };
}

export async function createLearningProposal(input: CreateLearningProposalInput): Promise<LearningProposal> {
  const now = Date.now() / 1000;
  const proposal: LearningProposal = {
    id: randomUUID(),
    kind: input.kind,
    title: input.title.trim() || `${input.kind} proposal`,
    proposal_json: sanitizeProposal(input.proposal),
    status: "pending",
    created_at: now,
    updated_at: now,
    session_id: input.sessionId,
    run_id: input.runId
  };
  await writeJsonAtomic(proposalPath(input.configDir, proposal.id), proposal);
  return proposal;
}

export async function listLearningProposals(options: LearningStoreOptions & { status?: LearningProposalStatus | "all" }): Promise<LearningProposal[]> {
  const files = await safeReaddir(proposalDir(options.configDir));
  const proposals = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const proposal = await readProposal(join(proposalDir(options.configDir), file));
    if (!proposal) continue;
    if (options.status && options.status !== "all" && proposal.status !== options.status) continue;
    proposals.push(proposal);
  }
  return proposals.sort((a, b) => b.updated_at - a.updated_at);
}

export async function applyLearningProposal(options: LearningStoreOptions & { id: string }): Promise<LearningProposal | null> {
  const proposal = await readProposal(proposalPath(options.configDir, options.id));
  if (!proposal) return null;
  if (proposal.status !== "applied") {
    if (proposal.kind === "memory") await applyMemoryProposal(options.configDir, proposal.proposal_json);
    if (proposal.kind === "skill") await applySkillProposal(options.configDir, proposal.proposal_json);
  }
  return updateProposal(options.configDir, { ...proposal, status: "applied", updated_at: Date.now() / 1000 });
}

export async function dismissLearningProposal(options: LearningStoreOptions & { id: string }): Promise<LearningProposal | null> {
  const proposal = await readProposal(proposalPath(options.configDir, options.id));
  if (!proposal) return null;
  return updateProposal(options.configDir, { ...proposal, status: "dismissed", updated_at: Date.now() / 1000 });
}

function memoryDir(configDir: string): string {
  return join(configDir, "memory");
}

function skillsDir(configDir: string): string {
  return join(configDir, "skills");
}

function proposalDir(configDir: string): string {
  return join(configDir, "learning_proposals");
}

function proposalPath(configDir: string, id: string): string {
  return join(proposalDir(configDir), `${safeSegment(id) || "proposal"}.json`);
}

async function applyMemoryProposal(configDir: string, proposal: JsonObject): Promise<void> {
  const target = safeSegment(String(proposal.target || proposal.file || "MEMORY").replace(/\.md$/i, "")) || "MEMORY";
  const content = String(proposal.content || proposal.text || "").trim();
  if (!content) return;
  const path = join(memoryDir(configDir), `${target.toUpperCase()}.md`);
  const existing = await readText(path);
  const next = [existing.trim(), `\n## ${new Date().toISOString()}\n\n${content}`].filter(Boolean).join("\n\n").trim() + "\n";
  await writeTextAtomic(path, next);
}

async function applySkillProposal(configDir: string, proposal: JsonObject): Promise<void> {
  const name = safeSegment(String(proposal.name || proposal.skill || proposal.title || "armorer-skill").toLowerCase()) || "armorer-skill";
  const content = String(proposal.content || proposal.body || "").trim();
  if (!content) return;
  const body = content.startsWith("---") || content.startsWith("#")
    ? content
    : `---\nname: ${name}\ndescription: Armorer-learned operational procedure.\n---\n\n# ${name}\n\n${content}\n`;
  await writeTextAtomic(join(skillsDir(configDir), name, "SKILL.md"), body.trim() + "\n");
}

async function updateProposal(configDir: string, proposal: LearningProposal): Promise<LearningProposal> {
  await writeJsonAtomic(proposalPath(configDir, proposal.id), proposal);
  return proposal;
}

async function readProposal(path: string): Promise<LearningProposal | null> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as LearningProposal;
    if (!parsed?.id || !parsed.kind) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function safeReaddir(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch {
    return [];
  }
}

async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

async function writeTextAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, content, "utf8");
  await rename(tmp, path);
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

function relevantSnippets(content: string, query: string, limit: number): string[] {
  const terms = queryTerms(query);
  const blocks = content.split(/\n{2,}/).map((block) => block.trim()).filter(Boolean);
  const scored = blocks.map((block) => ({
    block,
    score: terms.reduce((sum, term) => sum + (block.toLowerCase().includes(term) ? 1 : 0), 0)
  }));
  const matches = scored.filter((item) => !terms.length || item.score > 0).sort((a, b) => b.score - a.score).map((item) => truncate(item.block, 900));
  return matches.slice(0, Math.max(1, limit));
}

function queryTerms(query: string): string[] {
  return String(query || "").toLowerCase().split(/[^a-z0-9_.-]+/).filter((term) => term.length >= 3).slice(0, 12);
}

function safeSegment(value: string): string {
  return basename(String(value || "").trim().replace(/[^a-zA-Z0-9_.-]+/g, "-")).replace(/^-+|-+$/g, "");
}

function sanitizeProposal(value: JsonObject): JsonObject {
  return JSON.parse(JSON.stringify(value ?? {})) as JsonObject;
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 20)}\n... [truncated]`;
}
