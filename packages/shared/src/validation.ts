import type {
  AppRegistryEntry,
  AppRegistryFile,
  ArmorerTask,
  CoreResponse,
  JobRecord,
  JsonObject,
  OutboxEnvelope
} from "./schemas.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string") throw new TypeError(`${field} must be a string`);
  return value;
}

function asOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  return asString(value, field);
}

function asNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${field} must be a finite number`);
  }
  return value;
}

function asOptionalNumber(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  return asNumber(value, field);
}

function asStringArray(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new TypeError(`${field} must be an array`);
  return value.map((item, index) => asString(item, `${field}[${index}]`));
}

function asJsonObject(value: unknown, field: string): JsonObject {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new TypeError(`${field} must be an object`);
  return value as JsonObject;
}

function maybeParseJsonString(value: unknown, field: string): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch (error) {
    throw new TypeError(`${field} must be valid JSON when supplied as a string`);
  }
}

export function parseArmorerTask(value: unknown): ArmorerTask {
  if (!isRecord(value)) throw new TypeError("task must be an object");
  return {
    id: asString(value.id, "task.id"),
    prompt: asString(value.prompt, "task.prompt"),
    source: asString(value.source ?? "cli", "task.source"),
    timestamp: asNumber(value.timestamp, "task.timestamp"),
    metadata: asJsonObject(value.metadata, "task.metadata"),
    signature: asOptionalString(value.signature, "task.signature")
  };
}

export function parseCoreResponse(value: unknown): CoreResponse {
  const parsed = maybeParseJsonString(value, "response");
  if (typeof parsed === "string") {
    return { message: parsed };
  }
  if (!isRecord(parsed)) throw new TypeError("response must be a string or object");
  return {
    message: asString(parsed.message ?? "", "response.message"),
    ui_action: parsed.ui_action as CoreResponse["ui_action"],
    status: asOptionalString(parsed.status, "response.status"),
    data: parsed.data as CoreResponse["data"]
  };
}

export function parseOutboxEnvelope(value: unknown): OutboxEnvelope {
  if (!isRecord(value)) throw new TypeError("outbox envelope must be an object");
  return {
    id: asString(value.id, "outbox.id"),
    response: typeof value.response === "string" ? value.response : parseCoreResponse(value.response),
    timestamp: asNumber(value.timestamp, "outbox.timestamp")
  };
}

export function normalizeOutboxResponse(value: OutboxEnvelope): CoreResponse {
  return parseCoreResponse(value.response);
}

export function parseJobRecord(value: unknown): JobRecord {
  if (!isRecord(value)) throw new TypeError("job must be an object");
  return {
    job_id: asString(value.job_id, "job.job_id"),
    type: asString(value.type, "job.type"),
    status: asString(value.status, "job.status"),
    phase: asString(value.phase, "job.phase"),
    message: asString(value.message ?? "", "job.message"),
    command: asOptionalString(value.command, "job.command"),
    cwd: asOptionalString(value.cwd, "job.cwd"),
    started_at: asNumber(value.started_at, "job.started_at"),
    updated_at: asOptionalNumber(value.updated_at, "job.updated_at"),
    heartbeat_at: asOptionalNumber(value.heartbeat_at, "job.heartbeat_at"),
    recent_output: asStringArray(value.recent_output, "job.recent_output"),
    worker_pid: value.worker_pid === null ? null : asOptionalNumber(value.worker_pid, "job.worker_pid"),
    returncode: value.returncode === null ? null : asOptionalNumber(value.returncode, "job.returncode"),
    result: value.result as JobRecord["result"]
  };
}

export function parseAppRegistryEntry(value: unknown, fallbackName = ""): AppRegistryEntry {
  if (!isRecord(value)) throw new TypeError("registry entry must be an object");
  return {
    name: asString(value.name ?? fallbackName, "registry.name"),
    install_path: asString(value.install_path, "registry.install_path"),
    agent_id: asOptionalString(value.agent_id, "registry.agent_id"),
    installed_at: value.installed_at === null ? null : asOptionalNumber(value.installed_at, "registry.installed_at"),
    install_type: asOptionalString(value.install_type, "registry.install_type") ?? "docker-compose",
    version: asOptionalString(value.version, "registry.version") ?? "latest",
    description: asOptionalString(value.description, "registry.description") ?? "",
    run_preference: value.run_preference === null ? null : asOptionalString(value.run_preference, "registry.run_preference"),
    run_options_cache: (value.run_options_cache ?? null) as AppRegistryEntry["run_options_cache"],
    config_files: (value.config_files ?? {}) as Record<string, string>,
    injected_keys: asStringArray(value.injected_keys, "registry.injected_keys"),
    injected_skills: asStringArray(value.injected_skills, "registry.injected_skills"),
    capabilities: asStringArray(value.capabilities, "registry.capabilities"),
    monitor_targets: asStringArray(value.monitor_targets, "registry.monitor_targets"),
    monitoring_mode: asOptionalString(value.monitoring_mode, "registry.monitoring_mode") ?? "hybrid",
    run_commands: (value.run_commands ?? []) as AppRegistryEntry["run_commands"],
    app_config_state: asJsonObject(value.app_config_state, "registry.app_config_state"),
    managed_files: asStringArray(value.managed_files, "registry.managed_files"),
    channels_enabled: asStringArray(value.channels_enabled, "registry.channels_enabled"),
    skills_enabled: asStringArray(value.skills_enabled, "registry.skills_enabled"),
    schema_version: asOptionalNumber(value.schema_version, "registry.schema_version"),
    vault_provider: asOptionalString(value.vault_provider, "registry.vault_provider"),
    credential_refs: (value.credential_refs ?? {}) as Record<string, string>,
    armorer_vault: asJsonObject(value.armorer_vault, "registry.armorer_vault"),
    guard: asJsonObject(value.guard, "registry.guard")
  };
}

export function parseAppRegistryFile(value: unknown): AppRegistryFile {
  if (!isRecord(value)) throw new TypeError("registry file must be an object");
  const out: AppRegistryFile = {};
  for (const [name, entry] of Object.entries(value)) {
    out[name] = parseAppRegistryEntry(entry, name);
  }
  return out;
}
