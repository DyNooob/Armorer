import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import YAML from "yaml";

import type { JsonObject } from "@armorer/shared";

export interface PlaybookCommand {
  label?: string;
  command: string;
  cwd?: string;
  service?: string;
  category?: string;
  description?: string;
  required?: boolean;
}

export interface PlaybookEnvCopy {
  from: string;
  to: string;
}

export interface ArmorerPlaybook {
  id: string;
  repo_url: string;
  runtime_kind?: string;
  compose_subdir?: string;
  monitoring_mode?: string;
  monitor_targets: string[];
  setup: {
    env_copies: PlaybookEnvCopy[];
    commands: PlaybookCommand[];
  };
  run: {
    startup_services: string[];
    startup_timeout_seconds?: number;
    commands: PlaybookCommand[];
  };
  raw: JsonObject;
}

export function resolvePlaybook(agent: string, projectRoot = process.cwd()): ArmorerPlaybook | null {
  const normalized = normalizeAgentId(agent);
  const candidates = [
    join(projectRoot, "catalog", "playbooks", `${normalized}.yaml`),
    join(projectRoot, "catalog", "playbooks", `${agent}.yaml`)
  ];
  for (const path of candidates) {
    if (existsSync(path)) return parsePlaybook(readFileSync(path, "utf8"), path);
  }
  return null;
}

export function normalizeAgentId(value: string): string {
  const text = String(value || "").trim();
  const withoutGit = text.replace(/\.git$/i, "");
  return (withoutGit.split(/[/:]/).filter(Boolean).pop() || withoutGit).toLowerCase();
}

export function parsePlaybook(text: string, source = "playbook"): ArmorerPlaybook {
  const raw = YAML.parse(text) as Record<string, unknown>;
  if (!raw || typeof raw !== "object") throw new Error(`Invalid playbook: ${source}`);
  const setup = objectAt(raw.setup);
  const run = objectAt(raw.run);
  const id = stringAt(raw.id);
  const repoUrl = stringAt(raw.repo_url);
  if (!id) throw new Error(`Playbook ${source} is missing id`);
  if (!repoUrl) throw new Error(`Playbook ${source} is missing repo_url`);
  return {
    id,
    repo_url: repoUrl,
    runtime_kind: stringAt(raw.runtime_kind),
    compose_subdir: stringAt(raw.compose_subdir) || ".",
    monitoring_mode: stringAt(raw.monitoring_mode) || "hybrid",
    monitor_targets: stringArrayAt(raw.monitor_targets),
    setup: {
      env_copies: envCopiesAt(setup.env_copies),
      commands: commandsAt(setup.commands)
    },
    run: {
      startup_services: stringArrayAt(run.startup_services),
      startup_timeout_seconds: numberAt(run.startup_timeout_seconds),
      commands: commandsAt(run.commands)
    },
    raw: JSON.parse(JSON.stringify(raw)) as JsonObject
  };
}

export function resolveInstallRoot(projectRoot = process.cwd(), explicit?: string): string {
  return resolve(explicit || process.env.ARMORER_INSTALL_ROOT || join(projectRoot, "installed"));
}

function objectAt(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringAt(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numberAt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringArrayAt(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)).filter(Boolean) : [];
}

function envCopiesAt(value: unknown): PlaybookEnvCopy[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => objectAt(item))
    .map((item) => ({ from: stringAt(item.from), to: stringAt(item.to) }))
    .filter((item) => item.from && item.to);
}

function commandsAt(value: unknown): PlaybookCommand[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => objectAt(item))
    .map((item) => ({
      label: stringAt(item.label),
      command: stringAt(item.command),
      cwd: stringAt(item.cwd) || ".",
      service: stringAt(item.service),
      category: stringAt(item.category),
      description: stringAt(item.description),
      required: typeof item.required === "boolean" ? item.required : undefined
    }))
    .filter((item) => item.command);
}
