import { execFile as execFileCallback } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { agentBrowserStatus } from "./agent-browser.js";
import { armorerGatewayHealth } from "./config.js";
import { observabilityGatewayStatus } from "./observability.js";
import { sanitizeTextForDisplay } from "./redaction.js";
import { resolveArmorerConfigDir } from "./storage.js";

type JsonRecord = Record<string, unknown>;

type ExecFileLike = (
  file: string,
  args: string[],
  options: { timeout: number; env: NodeJS.ProcessEnv }
) => Promise<{ stdout: string | Buffer; stderr: string | Buffer }>;

export interface ApplianceHealthOptions {
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  execFile?: ExecFileLike;
  gatewayHealth?: (configDir?: string) => Promise<JsonRecord>;
  observabilityStatus?: (options: { configDir?: string }) => Promise<JsonRecord>;
}

interface HealthCheck {
  ok: boolean;
  status: string;
  message: string;
  detail?: string;
}

const execFileAsync = promisify(execFileCallback) as ExecFileLike;

export async function applianceHealthPayload(options: ApplianceHealthOptions = {}): Promise<JsonRecord> {
  const env = options.env || process.env;
  const configDir = resolveArmorerConfigDir(options.configDir);
  const execFile = options.execFile || execFileAsync;
  const gatewayHealth = options.gatewayHealth || armorerGatewayHealth;
  const observabilityStatus = options.observabilityStatus || observabilityGatewayStatus;
  const checks = {
    config: await checkConfigDir(configDir),
    gateway: await checkGateway(configDir, gatewayHealth),
    guard: await checkGuard(execFile, env),
    docker: await checkDocker(execFile, env),
    agent_browser: await checkAgentBrowser(configDir, execFile, env)
  };
  const warnings = await warningChecks(configDir, env, observabilityStatus);
  const ok = Object.values(checks).every((check) => check.ok);
  return {
    ok,
    version: {
      package: env.npm_package_version || "",
      node: process.version
    },
    image: {
      sha: env.ARMORER_IMAGE_SHA || "",
      build_time: env.ARMORER_IMAGE_BUILD_TIME || ""
    },
    checks,
    warnings
  };
}

async function checkAgentBrowser(configDir: string, execFile: ExecFileLike, env: NodeJS.ProcessEnv): Promise<HealthCheck> {
  const status = await agentBrowserStatus({ configDir, execFile, env });
  const ok = Boolean(status.available && status.doctor_ok);
  return {
    ok,
    status: ok ? "healthy" : String(status.available ? "degraded" : "missing"),
    message: ok
      ? "agent-browser responds and doctor check passed."
      : String(status.message || "agent-browser is not ready."),
    detail: String(status.version || status.expected_version || "")
  };
}

async function checkConfigDir(configDir: string): Promise<HealthCheck> {
  const probe = join(configDir, `.healthcheck-${process.pid}-${Date.now()}.tmp`);
  try {
    await mkdir(configDir, { recursive: true, mode: 0o700 });
    await access(configDir, constants.R_OK | constants.W_OK);
    await writeFile(probe, "ok\n", "utf8");
    await rm(probe, { force: true });
    return {
      ok: true,
      status: "healthy",
      message: "Config directory is readable and writable.",
      detail: configDir
    };
  } catch (error) {
    await rm(probe, { force: true }).catch(() => undefined);
    return {
      ok: false,
      status: "error",
      message: safeMessage(error),
      detail: configDir
    };
  }
}

async function checkGateway(
  configDir: string,
  gatewayHealth: (configDir?: string) => Promise<JsonRecord>
): Promise<HealthCheck> {
  try {
    const health = await gatewayHealth(configDir);
    const ok = Boolean(health.ready);
    return {
      ok,
      status: ok ? "healthy" : String(health.status || "unhealthy"),
      message: String(health.message || (ok ? "Rust gateway health passed." : "Rust gateway health failed.")),
      detail: String(health.path || "")
    };
  } catch (error) {
    return {
      ok: false,
      status: "error",
      message: safeMessage(error)
    };
  }
}

async function checkGuard(execFile: ExecFileLike, env: NodeJS.ProcessEnv): Promise<HealthCheck> {
  const binary = String(env.ARMORER_GUARD_BIN || "armorer-guard").trim() || "armorer-guard";
  try {
    const { stdout } = await execFile(binary, ["--version"], { timeout: 5000, env });
    const version = String(stdout || "").trim();
    return {
      ok: true,
      status: "healthy",
      message: "Armorer Guard responds.",
      detail: version
    };
  } catch (error) {
    return {
      ok: false,
      status: "error",
      message: safeMessage(error),
      detail: binary
    };
  }
}

async function checkDocker(execFile: ExecFileLike, env: NodeJS.ProcessEnv): Promise<HealthCheck> {
  try {
    const { stdout } = await execFile(
      "docker",
      ["info", "--format", "{{.ID}}|{{.ServerVersion}}|{{.DockerRootDir}}"],
      { timeout: 8000, env }
    );
    return {
      ok: true,
      status: "healthy",
      message: "Nested Docker responds.",
      detail: String(stdout || "").trim()
    };
  } catch (error) {
    return {
      ok: false,
      status: "error",
      message: safeMessage(error)
    };
  }
}

async function warningChecks(
  configDir: string,
  env: NodeJS.ProcessEnv,
  observabilityStatus: (options: { configDir?: string }) => Promise<JsonRecord>
): Promise<JsonRecord[]> {
  const warnings: JsonRecord[] = [];
  const apiBase = String(env.ARMORER_API_BASE || "http://host.docker.internal:8788").trim();
  if (apiBase.includes("host.docker.internal")) {
    warnings.push({
      check: "api_base",
      ok: true,
      status: "warning",
      message: "ARMORER_API_BASE uses host.docker.internal; this is not required for appliance boot and may vary by runtime.",
      detail: summarizeUrl(apiBase)
    });
  }
  try {
    const status = await observabilityStatus({ configDir });
    if (!status.ok) {
      warnings.push({
        check: "observability_gateway",
        ok: false,
        status: String(status.status || status.mode || "warning"),
        message: String(status.message || "Observability gateway is not reachable yet.")
      });
    }
  } catch (error) {
    warnings.push({
      check: "observability_gateway",
      ok: false,
      status: "warning",
      message: safeMessage(error)
    });
  }
  return warnings;
}

function safeMessage(error: unknown): string {
  return sanitizeTextForDisplay(error instanceof Error ? error.message : String(error || "Unknown error"));
}

function summarizeUrl(value: string): string {
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`;
  } catch {
    return sanitizeTextForDisplay(value.replace(/[?#].*$/, ""));
  }
}
