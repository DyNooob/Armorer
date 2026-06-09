import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import YAML from "yaml";

import type { JsonObject } from "@armorer/shared";

import { agentBrowserBinaryAvailable } from "./agent-browser.js";

export interface ArmorerSkillCatalogEntry extends JsonObject {
  key: string;
  name: string;
  description: string;
  content: string;
  source: string;
  ready: boolean;
  selectable: boolean;
  required_env: string[];
  missing_env: string[];
  missing_bins: string[];
  runtime: string;
  capabilities: string[];
  requires_binary: string;
}

export interface ArmorerSkillCatalogOptions {
  configDir?: string;
  projectRoot?: string;
  query?: string;
  limit?: number;
}

export function listArmorerSkillCatalog(options: ArmorerSkillCatalogOptions = {}): ArmorerSkillCatalogEntry[] {
  const query = String(options.query || "").trim();
  const entries = new Map<string, ArmorerSkillCatalogEntry>();
  for (const root of skillRoots(options)) {
    for (const entry of readDirSafe(root.path)) {
      const key = safeSegment(entry);
      if (!key) continue;
      const path = join(root.path, key, "SKILL.md");
      if (!existsSync(path)) continue;
      const skill = parseSkillMarkdown(key, readFileSync(path, "utf8"), root.source);
      entries.set(key, skill);
    }
  }
  const skills = [...entries.values()]
    .filter((skill) => skillMatchesQuery(skill, query))
    .sort((a, b) => a.key.localeCompare(b.key));
  return skills.slice(0, Math.max(1, options.limit || skills.length || 1));
}

function skillRoots(options: ArmorerSkillCatalogOptions): Array<{ path: string; source: string }> {
  const roots: Array<{ path: string; source: string }> = [];
  for (const root of projectRootCandidates(options.projectRoot)) {
    const path = join(root, "catalog", "skills");
    if (existsSync(path)) roots.push({ path, source: "bundled" });
  }
  if (options.configDir) {
    const path = join(options.configDir, "skills");
    if (existsSync(path)) roots.push({ path, source: "user" });
  }
  return dedupeRoots(roots);
}

function projectRootCandidates(projectRoot?: string): string[] {
  const candidates = [
    projectRoot,
    process.env.ARMORER_PROJECT_ROOT,
    process.cwd(),
    resolve(process.cwd(), ".."),
    resolve(process.cwd(), "..", "..")
  ].filter(Boolean).map((item) => resolve(String(item)));
  return [...new Set(candidates)];
}

function dedupeRoots(roots: Array<{ path: string; source: string }>): Array<{ path: string; source: string }> {
  const seen = new Set<string>();
  const out = [];
  for (const root of roots) {
    const key = resolve(root.path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ path: key, source: root.source });
  }
  return out;
}

function parseSkillMarkdown(key: string, content: string, source: string): ArmorerSkillCatalogEntry {
  const frontmatter = parseFrontmatter(content);
  const requiredEnv = stringArray(frontmatter.required_env || frontmatter.requiredEnv);
  const requiresBinary = String(frontmatter.requires_binary || frontmatter.requiresBinary || "").trim();
  const missingEnv = requiredEnv.filter((name) => !String(process.env[name] || "").trim());
  const missingBins = requiresBinary && !binaryAvailable(requiresBinary) ? [requiresBinary] : [];
  return {
    key,
    name: String(frontmatter.name || key).trim(),
    description: String(frontmatter.description || firstParagraph(content) || "Armorer operational skill.").trim(),
    content,
    source,
    ready: missingEnv.length === 0 && missingBins.length === 0,
    selectable: true,
    required_env: requiredEnv,
    missing_env: missingEnv,
    missing_bins: missingBins,
    runtime: String(frontmatter.runtime || "").trim(),
    capabilities: stringArray(frontmatter.capabilities),
    requires_binary: requiresBinary
  };
}

function binaryAvailable(binary: string): boolean {
  if (binary === "agent-browser") return agentBrowserBinaryAvailable();
  return false;
}

function parseFrontmatter(content: string): Record<string, unknown> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match) return {};
  try {
    const parsed = YAML.parse(match[1]);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function skillMatchesQuery(skill: ArmorerSkillCatalogEntry, query: string): boolean {
  const terms = query.toLowerCase().split(/[^a-z0-9_.-]+/).filter((term) => term.length >= 3);
  if (!terms.length) return true;
  const haystack = `${skill.key}\n${skill.name}\n${skill.description}\n${skill.content}`.toLowerCase();
  return terms.some((term) => haystack.includes(term));
}

function firstParagraph(content: string): string {
  return content
    .replace(/^---\r?\n[\s\S]*?\r?\n---/, "")
    .split(/\n{2,}/)
    .map((block) => block.replace(/^#+\s*/gm, "").trim())
    .find(Boolean) || "";
}

function readDirSafe(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

function safeSegment(value: string): string {
  return basename(String(value || "").trim().replace(/[^a-zA-Z0-9_.-]+/g, "-")).replace(/^-+|-+$/g, "");
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item).trim()).filter(Boolean) : [];
}
