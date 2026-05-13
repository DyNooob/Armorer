import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface OneCliVaultRef {
  provider: "onecli";
  ref: string;
  name: string;
}

export interface OneCliStatus {
  available: boolean;
  command: string;
  version?: string;
  error?: string;
}

export interface OneCliAuthStatus extends OneCliStatus {
  authenticated: boolean;
  action?: string;
  message: string;
}

export interface OneCliVaultOptions {
  command?: string;
  timeoutMs?: number;
}

export interface OneCliAgentTokenOptions extends OneCliVaultOptions {
  identifier: string;
  name: string;
  project?: string;
}

export interface OneCliAgentToken {
  agent_id: string;
  identifier: string;
  token: string;
  created: boolean;
  regenerated: boolean;
}

export class OneCliUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OneCliUnavailable";
  }
}

export function makeOneCliVaultRef(name: string): OneCliVaultRef {
  const normalized = String(name || "").trim();
  if (!normalized) throw new Error("OneCLI vault ref name is required");
  if (!/^[A-Za-z0-9_.:@/-]+$/.test(normalized)) throw new Error("OneCLI vault ref name contains unsupported characters");
  return {
    provider: "onecli",
    ref: `onecli://vault/${normalized}`,
    name: normalized
  };
}

export function parseOneCliVaultRef(value: string): OneCliVaultRef | null {
  const text = String(value || "").trim();
  const prefix = "onecli://vault/";
  if (!text.startsWith(prefix)) return null;
  return makeOneCliVaultRef(text.slice(prefix.length));
}

export function applyCredentialRefs<T extends Record<string, unknown>>(
  target: T,
  refs: Record<string, OneCliVaultRef | string>
): T & { credential_refs: Record<string, string>; vault_provider: "onecli" } {
  const credential_refs: Record<string, string> = {};
  for (const [key, value] of Object.entries(refs)) {
    credential_refs[key] = typeof value === "string" ? makeOneCliVaultRef(value).ref : value.ref;
  }
  return {
    ...target,
    credential_refs,
    vault_provider: "onecli"
  };
}

export async function oneCliStatus(command = process.env.ONECLI_BIN || "onecli"): Promise<OneCliStatus> {
  try {
    const { stdout, stderr } = await execFileAsync(command, ["version"], { timeout: 3000 }).catch(() =>
      execFileAsync(command, ["--help"], { timeout: 3000 })
    );
    const output = (stdout || stderr || "").trim();
    return {
      available: true,
      command,
      version: parseOneCliVersion(output)
    };
  } catch (error) {
    return {
      available: false,
      command,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

export async function oneCliAuthStatus(options: OneCliVaultOptions = {}): Promise<OneCliAuthStatus> {
  const command = options.command || process.env.ONECLI_BIN || "onecli";
  const base = await oneCliStatus(command);
  if (!base.available) {
    return {
      ...base,
      authenticated: false,
      action: "install_onecli",
      message: "OneCLI is not installed or is not available on PATH."
    };
  }

  const result = await runOneCli(command, ["auth", "status"], undefined, options.timeoutMs ?? 5000);
  if (result.ok) {
    return {
      ...base,
      authenticated: true,
      message: "OneCLI is authenticated and ready for Armorer credential storage."
    };
  }

  const friendly = friendlyOneCliError(result.error);
  return {
    ...base,
    authenticated: false,
    error: result.error,
    action: friendly.includes("onecli auth login") ? "onecli auth login" : "onecli_auth_required",
    message: friendly
  };
}

export async function oneCliAuthLogin(apiKey: string, options: OneCliVaultOptions = {}): Promise<OneCliAuthStatus> {
  const command = options.command || process.env.ONECLI_BIN || "onecli";
  const normalized = String(apiKey || "").trim();
  if (!normalized) {
    throw new OneCliUnavailable("Enter a OneCLI API key first.");
  }
  const result = await runOneCli(command, ["auth", "login", "--api-key", normalized], undefined, options.timeoutMs ?? 10000);
  if (!result.ok) throw new OneCliUnavailable(friendlyOneCliError(result.error));
  return oneCliAuthStatus(options);
}

function parseOneCliVersion(output: string): string {
  try {
    const parsed = JSON.parse(output) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) return parsed.version.trim();
  } catch {
    // Fall through to a compact text summary.
  }
  return output.split(/\s+/).slice(0, 3).join(" ");
}

export async function oneCliVaultGet(name: string, options: OneCliVaultOptions = {}): Promise<string> {
  const ref = makeOneCliVaultRef(name);
  const command = options.command || process.env.ONECLI_BIN || "onecli";
  const attempts = [
    ["vault", "get", ref.name, "--plain"],
    ["vault", "get", ref.name],
    ["secrets", "get", ref.name, "--plain"]
  ];
  let lastError = "";
  for (const args of attempts) {
    const result = await runOneCli(command, args, undefined, options.timeoutMs ?? 3000);
    if (result.ok) return result.stdout.trim();
    lastError = result.error;
  }
  throw new OneCliUnavailable(lastError || `OneCLI could not read ${ref.ref}`);
}

export async function oneCliVaultSet(name: string, value: string, options: OneCliVaultOptions = {}): Promise<void> {
  const ref = makeOneCliVaultRef(name);
  const command = options.command || process.env.ONECLI_BIN || "onecli";
  const attempts = [
    { args: ["vault", "set", ref.name], input: value },
    { args: ["vault", "set", ref.name, value], input: undefined },
    { args: ["secrets", "set", ref.name], input: value }
  ];
  let lastError = "";
  for (const attempt of attempts) {
    const result = await runOneCli(command, attempt.args, attempt.input, options.timeoutMs ?? 3000);
    if (result.ok) return;
    lastError = result.error;
  }
  throw new OneCliUnavailable(lastError || `OneCLI could not write ${ref.ref}`);
}

export async function oneCliVaultDelete(name: string, options: OneCliVaultOptions = {}): Promise<void> {
  const ref = makeOneCliVaultRef(name);
  const command = options.command || process.env.ONECLI_BIN || "onecli";
  const attempts = [
    ["vault", "delete", ref.name],
    ["vault", "rm", ref.name],
    ["secrets", "delete", ref.name]
  ];
  let lastError = "";
  for (const args of attempts) {
    const result = await runOneCli(command, args, undefined, options.timeoutMs ?? 3000);
    if (result.ok) return;
    lastError = result.error;
  }
  throw new OneCliUnavailable(lastError || `OneCLI could not delete ${ref.ref}`);
}

export async function ensureOneCliAgentToken(options: OneCliAgentTokenOptions): Promise<OneCliAgentToken> {
  const command = options.command || process.env.ONECLI_BIN || "onecli";
  const timeoutMs = options.timeoutMs ?? 10000;
  const identifier = normalizeOneCliAgentIdentifier(options.identifier);
  const name = String(options.name || identifier).trim() || identifier;
  const projectArgs = options.project ? ["--project", options.project] : [];

  await assertOneCliAuthenticated(command, timeoutMs);

  let created = false;
  let agent = await findOneCliAgent(command, identifier, projectArgs, timeoutMs);
  if (!agent?.id) {
    const createdPayload = await runOneCliJson(command, ["agents", "create", "--name", name, "--identifier", identifier, ...projectArgs], timeoutMs);
    agent = extractOneCliAgent(createdPayload, identifier) || {
      id: extractOneCliId(createdPayload),
      identifier
    };
    created = true;
  }

  if (!agent?.id) {
    throw new OneCliUnavailable(`OneCLI created '${identifier}', but did not return an agent id.`);
  }

  const tokenPayload = await runOneCliJson(command, ["agents", "regenerate-token", "--id", agent.id, ...projectArgs], timeoutMs);
  const token = extractOneCliToken(tokenPayload);
  if (!token) {
    throw new OneCliUnavailable(`OneCLI regenerated '${identifier}', but did not return an agent token.`);
  }

  return {
    agent_id: agent.id,
    identifier: agent.identifier || identifier,
    token,
    created,
    regenerated: true
  };
}

export function normalizeOneCliAgentIdentifier(value: string): string {
  const normalized = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return normalized || "armorer-agent";
}

async function assertOneCliAuthenticated(command: string, timeoutMs: number): Promise<void> {
  const result = await runOneCli(command, ["auth", "status"], undefined, timeoutMs);
  if (result.ok) return;
  throw new OneCliUnavailable(friendlyOneCliError(result.error));
}

async function findOneCliAgent(
  command: string,
  identifier: string,
  projectArgs: string[],
  timeoutMs: number
): Promise<{ id: string; identifier?: string } | null> {
  const payload = await runOneCliJson(command, ["agents", "list", ...projectArgs, "--fields", "id,identifier,name", "--max", "100", "--json"], timeoutMs);
  const agents = flattenObjects(payload);
  for (const candidate of agents) {
    const candidateIdentifier = String(candidate.identifier || candidate.slug || candidate.name || "").trim().toLowerCase();
    if (candidateIdentifier !== identifier) continue;
    const id = extractOneCliId(candidate);
    if (id) return { id, identifier: candidateIdentifier };
  }
  return null;
}

async function runOneCliJson(command: string, args: string[], timeoutMs: number): Promise<unknown> {
  const result = await runOneCli(command, args, undefined, timeoutMs);
  if (!result.ok) throw new OneCliUnavailable(friendlyOneCliError(result.error));
  const output = result.stdout.trim();
  if (!output) return {};
  try {
    return JSON.parse(output);
  } catch {
    return parseJsonFromText(output);
  }
}

function friendlyOneCliError(raw: string): string {
  const text = String(raw || "").trim();
  const parsed = tryParseJson(text);
  const code = String(recordValue(parsed)?.code || "").trim();
  if (code === "AUTH_REQUIRED" || /auth_required|unauthorized/i.test(text)) {
    return "OneCLI is installed but not authenticated. Run `onecli auth login` once on this machine, then apply NanoClaw setup again.";
  }
  if (/not found|enoent/i.test(text)) {
    return "OneCLI is not installed. Re-run the Armorer installer or install OneCLI, then apply NanoClaw setup again.";
  }
  return text || "OneCLI command failed.";
}

function parseJsonFromText(output: string): unknown {
  const trimmed = output.trim();
  const start = Math.min(...["{", "["].map((char) => {
    const index = trimmed.indexOf(char);
    return index === -1 ? Number.POSITIVE_INFINITY : index;
  }));
  if (!Number.isFinite(start)) return { text: output };
  for (let end = trimmed.length; end > start; end -= 1) {
    const candidate = trimmed.slice(start, end);
    const parsed = tryParseJson(candidate);
    if (parsed !== null) return parsed;
  }
  return { text: output };
}

function tryParseJson(value: string): unknown | null {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function extractOneCliAgent(payload: unknown, identifier: string): { id: string; identifier?: string } | null {
  for (const candidate of flattenObjects(payload)) {
    const id = extractOneCliId(candidate);
    if (!id) continue;
    const candidateIdentifier = String(candidate.identifier || candidate.slug || candidate.name || identifier).trim().toLowerCase();
    return { id, identifier: candidateIdentifier };
  }
  return null;
}

function extractOneCliId(payload: unknown): string {
  const record = recordValue(payload);
  if (!record) return "";
  for (const key of ["id", "_id", "uuid", "agent_id", "agentId"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  for (const key of ["agent", "data", "result"]) {
    const nested = extractOneCliId(record[key]);
    if (nested) return nested;
  }
  return "";
}

function extractOneCliToken(payload: unknown): string {
  const record = recordValue(payload);
  if (!record) return "";
  for (const key of ["token", "agent_token", "agentToken", "api_key", "apiKey", "access_token", "accessToken", "secret"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  for (const key of ["agent", "data", "result"]) {
    const nested = extractOneCliToken(record[key]);
    if (nested) return nested;
  }
  return "";
}

function flattenObjects(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap((item) => flattenObjects(item));
  const record = recordValue(value);
  if (!record) return [];
  const own = Object.keys(record).some((key) => ["id", "_id", "uuid", "agent_id", "agentId"].includes(key)) ? [record] : [];
  return [
    ...own,
    ...["agents", "items", "data", "result", "results"].flatMap((key) => flattenObjects(record[key]))
  ];
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function runOneCli(
  command: string,
  args: string[],
  input: string | undefined,
  timeoutMs: number
): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      resolve({ ok: false, error: `OneCLI timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, error: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ ok: true, stdout });
      } else {
        resolve({ ok: false, error: stderr.trim() || stdout.trim() || `OneCLI exited with ${code}` });
      }
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}
