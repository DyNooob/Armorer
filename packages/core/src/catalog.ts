import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import YAML from "yaml";

import type { JsonObject } from "@armorer/shared";

import { nanoclawCheckoutRefScript, nanoclawPinnedPnpmInstallCommand } from "./nanoclaw-runtime.js";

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
  source_kind?: "playbook" | "skill";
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

const NANOCLAW_APP_SKILL: ArmorerPlaybook = {
  id: "nanoclaw",
  repo_url: "https://github.com/nanocoai/nanoclaw.git",
  source_kind: "skill",
  runtime_kind: "host_process",
  compose_subdir: ".",
  monitoring_mode: "hybrid",
  monitor_targets: [
    "data/**/*.sqlite",
    "data/**/*.db",
    "logs/**/*.log",
    ".nanoclaw/**/*.json"
  ],
  setup: {
    env_copies: [],
    commands: [
      {
        label: "Checkout tested NanoClaw ref",
        command: nanoclawCheckoutRefScript(),
        cwd: "."
      },
      {
        label: "Install pinned pnpm",
        command: nanoclawPinnedPnpmInstallCommand(),
        cwd: "."
      },
      { label: "Install NanoClaw dependencies", command: "pnpm install --frozen-lockfile", cwd: "." },
      { label: "Rebuild NanoClaw native dependencies", command: "node -e \"require('better-sqlite3')\" || pnpm rebuild better-sqlite3", cwd: "." },
      { label: "Build NanoClaw", command: "pnpm run build", cwd: "." }
    ]
  },
  run: {
    startup_services: [],
    commands: [
      {
        label: "Setup NanoClaw",
        service: "host",
        command: "bash nanoclaw.sh",
        category: "setup",
        description: "Run NanoClaw's native interactive setup flow."
      },
      {
        label: "Start NanoClaw",
        service: "host",
        command: "node dist/index.js",
        category: "run",
        description: "Start NanoClaw as a host process; NanoClaw manages its own agent containers."
      },
      {
        label: "NanoClaw CLI",
        service: "host",
        command: "pnpm run ncl",
        category: "run",
        description: "Run the NanoClaw CLI."
      },
      {
        label: "Typecheck",
        service: "host",
        command: "pnpm run typecheck",
        category: "run",
        description: "Run NanoClaw's type checks."
      }
    ]
  },
  raw: {
    id: "nanoclaw",
    repo_url: "https://github.com/nanocoai/nanoclaw.git",
    source_kind: "skill",
    runtime_kind: "host_process"
  }
};

const APP_SKILL_ALIASES: Record<string, ArmorerPlaybook> = {
  nanoclaw: NANOCLAW_APP_SKILL,
  "nanocoai/nanoclaw": NANOCLAW_APP_SKILL,
  "qwibitai/nanoclaw": NANOCLAW_APP_SKILL
};

export function resolveArmorerAppSpec(agent: string, projectRoot = process.cwd()): ArmorerPlaybook | null {
  const skill = resolveAppSkill(agent);
  if (skill) return skill;
  return resolvePlaybook(agent, projectRoot);
}

export function listArmorerAppSpecs(projectRoot = process.cwd()): ArmorerPlaybook[] {
  const playbookDir = join(projectRoot, "catalog", "playbooks");
  const specs = [NANOCLAW_APP_SKILL];
  if (existsSync(playbookDir)) {
    for (const name of readDirSafe(playbookDir).filter((item) => item.endsWith(".yaml")).sort()) {
      const playbook = resolvePlaybook(name.replace(/\.yaml$/, ""), projectRoot);
      if (playbook && !specs.some((spec) => spec.id === playbook.id)) specs.push(playbook);
    }
  }
  return specs;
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

function resolveAppSkill(agent: string): ArmorerPlaybook | null {
  const normalized = normalizeAgentId(agent);
  return APP_SKILL_ALIASES[normalized] || APP_SKILL_ALIASES[String(agent || "").trim().toLowerCase()] || null;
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
    source_kind: "playbook",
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

function readDirSafe(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

export function resolveInstallRoot(projectRoot = process.cwd(), explicit?: string): string {
  return resolve(explicit || process.env.ARMORER_INSTALL_ROOT || defaultInstallRoot(projectRoot));
}

function defaultInstallRoot(projectRoot: string): string {
  const root = resolve(projectRoot);
  if ((root === "/app" || root.startsWith("/app/")) && existsSync("/app/installed")) return "/app/installed";
  return join(root, "installed");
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
