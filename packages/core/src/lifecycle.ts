import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import type { AppRegistryEntry, JsonObject } from "@armorer/shared";

import { agentBrowserEnvForAgentEntry } from "./agent-browser.js";
import { resolveArmorerAppSpec, resolveInstallRoot, type ArmorerPlaybook, type PlaybookCommand } from "./catalog.js";
import { armorerConnectionRuntimeEnvForAgent } from "./connections.js";
import { codexHostAuthEnv } from "./codex-auth.js";
import { ArmorerConfigStore } from "./config.js";
import { assignedCredentialEnvKeySetForAgentEntry, assignedCredentialRuntimeEnvForAgentEntry } from "./credential-broker.js";
import { armorerGuardRuntimeEnv, armorerGuardStatus, defaultArmorerGuardSettings, loadArmorerGuardSettings } from "./guard.js";
import { ArmorerJobRunner, type CommandJobResult, type JobObservabilityParent } from "./jobs.js";
import {
  nanoclawManagedRuntimeScript,
  nanoclawMaterializeLocalSecretsScript,
  nanoclawNormalizeRuntimePermissionsScript,
  nanoclawScrubLocalSecretsScript,
  nanoclawShortSocketPatchAndBuildScript,
  nanoclawShortSocketPatchScript,
  nanoclawSocketEnv,
  nanoclawTelegramGuardRuntimePatchScript,
  nanoclawUpgradeStateStampAndVerifyScript
} from "./nanoclaw-runtime.js";
import { compatibleManagedNodeEnv, compatibleManagedNodePreflightScript } from "./node-runtime.js";
import { emitObservabilityEvent, ensureObservabilityGatewayRuntime, observabilityEnvForAgent } from "./observability.js";
import { sanitizeTextForDisplay } from "./redaction.js";
import { readRegistry, removeRegistryEntry, upsertRegistryEntry } from "./registry.js";
import { ArmorerCoreStorage } from "./storage.js";

export type LifecycleAction = "install" | "run" | "stop" | "uninstall";

export interface LifecycleJobOptions {
  action: LifecycleAction;
  agent: string;
  alias?: string;
  mode?: string;
  command?: string[];
  force?: boolean;
  skipScan?: boolean;
  yes?: boolean;
  waitForCompletion?: boolean;
  storage?: ArmorerCoreStorage;
  projectRoot?: string;
  observabilityParent?: JobObservabilityParent;
}

export function lifecycleEnabled(): boolean {
  return true;
}

export function resolveArmorerInvocation(projectRoot = process.cwd()): { command: string[]; cwd?: string } {
  return { command: ["node", join(resolve(projectRoot), "packages", "cli", "dist", "index.js")], cwd: resolve(projectRoot) };
}

export function buildLifecycleCommand(options: LifecycleJobOptions): { command: string[]; cwd?: string; type: string } {
  const invocation = resolveArmorerInvocation(options.projectRoot);
  const args = [options.action, options.agent];
  if (options.action === "install") {
    if (options.alias) args.push("--alias", options.alias);
  }
  if (options.action === "run") {
    if (options.mode) args.push("--mode", options.mode);
    if (options.command?.length) args.push("--", ...options.command);
  }
  if (options.action === "uninstall" && (options.force ?? true)) args.push("--force");
  return { command: [...invocation.command, ...args], cwd: invocation.cwd, type: `${options.action}_agent` };
}

export async function startLifecycleJob(options: LifecycleJobOptions): Promise<CommandJobResult> {
  switch (options.action) {
    case "install":
      return startInstallJob(options);
    case "run":
      return startRunJob(options);
    case "stop":
      return startStopJob(options);
    case "uninstall":
      return startUninstallJob(options);
  }
}

async function startInstallJob(options: LifecycleJobOptions): Promise<CommandJobResult> {
  const projectRoot = resolve(options.projectRoot || process.cwd());
  const playbook = resolveArmorerAppSpec(options.agent, projectRoot);
  if (!playbook) throw new Error(`No Armorer app skill or playbook found for '${options.agent}'.`);
  const alias = validateAlias(options.alias || playbook.id);
  const installRoot = resolveInstallRoot(projectRoot);
  const installDir = join(installRoot, alias);
  const composeDir = join(installDir, playbook.compose_subdir || ".");
  const script = [
    "set -euo pipefail",
    ...installPreflightScript(playbook),
    `mkdir -p ${sh(installRoot)}`,
    `[ -d ${sh(installDir)} ] || git clone ${sh(playbook.repo_url)} ${sh(installDir)}`,
    `[ -d ${sh(installDir)} ]`,
    ...playbook.setup.env_copies.map((copy) =>
      `[ -f ${sh(join(composeDir, copy.to))} ] || { [ ! -f ${sh(join(composeDir, copy.from))} ] || cp ${sh(join(composeDir, copy.from))} ${sh(join(composeDir, copy.to))}; }`
    ),
    ...playbook.setup.commands.map((command) => commandScriptLine(command, composeDir)),
    `printf '%s\\n' ${sh(`[armorer-ts] Installed ${alias}`)}`
  ].join("\n");

  const result = await new ArmorerJobRunner(options.storage).runCommandJob({
    type: "install_agent",
    command: ["bash", "-c", script],
    cwd: projectRoot,
    env: installEnvForPlaybook(playbook),
    description: `Installing ${alias}...`,
    waitForCompletion: options.waitForCompletion,
    observability: {
      traceType: "managed_app_install",
      agentId: playbook.id,
      agentAlias: alias,
      source: "armorer-lifecycle",
      name: `Install ${alias}`,
      parent: options.observabilityParent
    },
    onComplete: async (completed) => {
      await recordLifecycleObservability("install", alias, playbook.id, completed, options.storage);
      if (completed.ok) {
        await upsertRegistryEntry(await registryEntryForInstallWithGuard(alias, installDir, playbook, options.storage?.paths.configDir), options.storage?.paths.configDir);
      }
    }
  });
  if (result.ok && result.returncode === 0) {
    await upsertRegistryEntry(await registryEntryForInstallWithGuard(alias, installDir, playbook, options.storage?.paths.configDir), options.storage?.paths.configDir);
  }
  return result;
}

async function startRunJob(options: LifecycleJobOptions): Promise<CommandJobResult> {
  const app = await requireInstalled(options.agent, options.storage);
  await ensureObservabilityGatewayRuntime({ configDir: options.storage?.paths.configDir }).catch(() => undefined);
  const mode = String(options.mode || "background").toLowerCase();
  if (String(app.install_type || "").toLowerCase() === "host-process") {
    return startHostProcessRunJob(app, options, mode);
  }
  return new ArmorerJobRunner(options.storage).runCommandJob({
    type: "run_agent",
    command: ["docker", "compose", "up", "-d", ...startupServices(app)],
    cwd: app.install_path,
    description: `Starting ${app.name}...`,
    env: observabilityEnvForAgent({
      agentId: String(app.agent_id || app.name),
      agentAlias: app.name,
      source: `${app.agent_id || app.name}:lifecycle`
    }),
    waitForCompletion: options.waitForCompletion,
    observability: {
      traceType: "managed_app_setup",
      agentId: String(app.agent_id || app.name),
      agentAlias: app.name,
      source: "armorer-lifecycle",
      name: `Run ${app.name}`,
      parent: options.observabilityParent
    },
    onComplete: async (completed) => recordLifecycleObservability("run", app.name, String(app.agent_id || app.name), completed, options.storage)
  });
}

async function startStopJob(options: LifecycleJobOptions): Promise<CommandJobResult> {
  const app = await requireInstalled(options.agent, options.storage);
  if (String(app.install_type || "").toLowerCase() === "host-process") {
    const stateDir = join(options.storage?.paths.configDir || "", "host_processes");
    const script = [
      "set -euo pipefail",
      `pid_file=${sh(join(app.install_path, ".armorer-run.pid"))}`,
      `state_file=${sh(join(stateDir, `${app.name}.json`))}`,
      "pid=''",
      "[ -f \"$pid_file\" ] && pid=\"$(cat \"$pid_file\" || true)\"",
      "if [ -z \"$pid\" ] && [ -f \"$state_file\" ]; then pid=\"$(node -e \"try{console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).pid||'')}catch{}\" \"$state_file\")\"; fi",
      "pids=\"$pid\"",
      ...(isNanoclawApp(app)
        ? [
            "pids=\"$pids $(node --input-type=commonjs - <<'NODE'",
            "const fs = require('node:fs');",
            "const cwd = process.cwd();",
            "let pids = [];",
            "try { pids = fs.readdirSync('/proc').filter((name) => /^\\d+$/.test(name)); } catch { process.exit(0); }",
            "for (const pid of pids) {",
            "  try {",
            "    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\\0/g, ' ').trim();",
            "    const pcwd = fs.readlinkSync(`/proc/${pid}/cwd`);",
            "    const isRuntime = pcwd === cwd && /(^|\\s)(?:\\S*\\/)?node\\s+dist\\/index\\.js(?:\\s|$)/.test(cmd);",
            "    if (isRuntime) console.log(pid);",
            "  } catch {}",
            "}",
            "NODE",
            ")\""
          ]
        : []),
      "for candidate in $pids; do if [ -n \"$candidate\" ] && kill -0 \"$candidate\" 2>/dev/null; then kill \"$candidate\" || true; fi; done",
      "rm -f \"$pid_file\" \"$state_file\"",
      `printf '%s\\n' ${sh(`[armorer-ts] Stopped ${app.name}`)}`
    ].join("\n");
    return new ArmorerJobRunner(options.storage).runCommandJob({
      type: "stop_agent",
      command: ["bash", "-c", script],
      cwd: app.install_path,
      description: `Stopping ${app.name}...`,
      waitForCompletion: options.waitForCompletion,
      observability: {
        traceType: "managed_app_setup",
        agentId: String(app.agent_id || app.name),
        agentAlias: app.name,
        source: "armorer-lifecycle",
        name: `Stop ${app.name}`,
        parent: options.observabilityParent
      },
      onComplete: async (completed) => recordLifecycleObservability("stop", app.name, String(app.agent_id || app.name), completed, options.storage)
    });
  }
  return new ArmorerJobRunner(options.storage).runCommandJob({
    type: "stop_agent",
    command: ["docker", "compose", "down"],
    cwd: app.install_path,
    description: `Stopping ${app.name}...`,
    waitForCompletion: options.waitForCompletion,
    observability: {
      traceType: "managed_app_setup",
      agentId: String(app.agent_id || app.name),
      agentAlias: app.name,
      source: "armorer-lifecycle",
      name: `Stop ${app.name}`,
      parent: options.observabilityParent
    },
    onComplete: async (completed) => recordLifecycleObservability("stop", app.name, String(app.agent_id || app.name), completed, options.storage)
  });
}

async function startUninstallJob(options: LifecycleJobOptions): Promise<CommandJobResult> {
  const app = await requireInstalled(options.agent, options.storage);
  await startStopJob({ ...options, action: "stop" }).catch(() => null);
  const script = [
    "set -euo pipefail",
    options.force ?? true ? `rm -rf ${sh(app.install_path)}` : `test -d ${sh(app.install_path)}`,
    `printf '%s\\n' ${sh(`[armorer-ts] Uninstalled ${app.name}`)}`
  ].join("\n");
  const result = await new ArmorerJobRunner(options.storage).runCommandJob({
    type: "uninstall_agent",
    command: ["bash", "-c", script],
    cwd: resolve(options.projectRoot || process.cwd()),
    description: `Uninstalling ${app.name}...`,
    waitForCompletion: options.waitForCompletion,
    observability: {
      traceType: "managed_app_setup",
      agentId: String(app.agent_id || app.name),
      agentAlias: app.name,
      source: "armorer-lifecycle",
      name: `Uninstall ${app.name}`,
      parent: options.observabilityParent
    },
    onComplete: async (completed) => {
      await recordLifecycleObservability("uninstall", app.name, String(app.agent_id || app.name), completed, options.storage);
      if (completed.ok) await removeRegistryEntry(app.name, options.storage?.paths.configDir);
    }
  });
  if (result.ok && result.returncode === 0) await removeRegistryEntry(app.name, options.storage?.paths.configDir);
  return result;
}

async function startHostProcessRunJob(app: AppRegistryEntry, options: LifecycleJobOptions, mode: string): Promise<CommandJobResult> {
  const command = options.command?.length ? shellJoin(sanitizeManagedCommandParts(app, options.command)) : hostRunCommand(app);
  if (!command) throw new Error(`No host-process run command is configured for '${app.name}'.`);
  const runtimeEnv = await runtimeEnvForApp(app, options.storage);
  const configDir = options.storage?.paths.configDir || "";
  const hostStateDir = join(configDir, "host_processes");
  const logPath = join(app.install_path, ".armorer-run.log");
  const pidPath = join(app.install_path, ".armorer-run.pid");
  const statePath = join(hostStateDir, `${app.name}.json`);
  const background = mode !== "interactive" && mode !== "foreground";
  const nanoclaw = isNanoclawApp(app);
  const nanoclawRunsCompiledDist = /\bdist\/index\.js\b/.test(command);
  const nanoclawBackgroundPrep = nanoclaw
    ? [
        nanoclawTelegramGuardRuntimePatchScript(),
        nanoclawRunsCompiledDist ? nanoclawShortSocketPatchAndBuildScript() : nanoclawShortSocketPatchScript(),
        nanoclawNormalizeRuntimePermissionsScript(),
        nanoclawUpgradeStateStampAndVerifyScript(),
        runtimeEnv.TELEGRAM_BOT_TOKEN ? "nanoclaw_scrub_local_secrets(){\n" + nanoclawScrubLocalSecretsScript() + "\n}\ntrap nanoclaw_scrub_local_secrets EXIT" : "",
        runtimeEnv.TELEGRAM_BOT_TOKEN ? nanoclawMaterializeLocalSecretsScript() : "",
        nanoclawManagedRuntimeScript({
          alias: app.name,
          hostStateDir,
          pidPath,
          statePath,
          logPath,
          command,
          nativeModules: ["better-sqlite3"],
          forceRestart: false
        })
      ].filter(Boolean)
    : [];
  const script = background
    ? [
        "set -euo pipefail",
        `mkdir -p ${sh(hostStateDir)}`,
        `cd ${sh(app.install_path)}`,
        ...(nanoclaw
          ? nanoclawBackgroundPrep
          : [
              `nohup bash -c ${sh(`exec ${command}`)} >> ${sh(logPath)} 2>&1 &`,
              "pid=$!",
              `printf '%s' "$pid" > ${sh(pidPath)}`,
              `node -e ${sh("const fs=require('fs'); const p=process.argv[1]; const row={pid:Number(process.argv[2]),log_path:process.argv[3],started_at:Date.now()/1000}; fs.writeFileSync(p, JSON.stringify(row,null,2)+'\\n');")} ${sh(statePath)} "$pid" ${sh(logPath)}`,
              "sleep 2",
              "if ! kill -0 \"$pid\" 2>/dev/null; then",
              `  rm -f ${sh(pidPath)} ${sh(statePath)}`,
              `  printf '%s\\n' ${sh(`[armorer-ts] ${app.name} exited during startup; see ${logPath}.`)} >&2`,
              "  exit 3",
              "fi",
              `printf '%s\\n' ${sh(`[armorer-ts] Started ${app.name} as host process.`)}`
            ])
      ].join("\n")
    : ["set -euo pipefail", `cd ${sh(app.install_path)}`, command].join("\n");
  return new ArmorerJobRunner(options.storage).runCommandJob({
    type: "run_agent",
    command: ["bash", "-c", script],
    cwd: app.install_path,
    env: runtimeEnv,
    description: `Starting ${app.name}...`,
    waitForCompletion: options.waitForCompletion,
    observability: {
      traceType: "managed_app_setup",
      agentId: String(app.agent_id || app.name),
      agentAlias: app.name,
      source: "armorer-lifecycle",
      name: `Run ${app.name}`,
      parent: options.observabilityParent
    },
    onComplete: async (completed) => recordLifecycleObservability("run", app.name, String(app.agent_id || app.name), completed, options.storage)
  });
}

async function runtimeEnvForApp(app: AppRegistryEntry, storage?: ArmorerCoreStorage): Promise<Record<string, string>> {
  const configDir = storage?.paths.configDir;
  const connectionEnv = await armorerConnectionRuntimeEnvForAgent(app.name, { configDir });
  const guardEnv = await armorerGuardRuntimeEnv(configDir).catch(() => ({}));
  if (!isNanoclawApp(app)) return { ...connectionEnv, ...guardEnv };
  const env: Record<string, string> = { ...connectionEnv, ...guardEnv };
  const appEnv = loadAppEnv(app.install_path);
  for (const key of [
    "WEBHOOK_PORT",
    "TZ",
    "NANOCLAW_CREDENTIAL_GATEWAY",
    "ARMORER_NANOCLAW_CREDENTIAL_GATEWAY",
    "NANOCLAW_PROVIDER",
    "NANOCLAW_MODEL",
    "PROVIDER",
    "MODEL",
    "CODEX_MODEL",
    "ARMORER_NANOCLAW_SKIP_ONECLI_GATEWAY",
    "LOG_LEVEL",
    "ARMORER_NANOCLAW_DEBUG_WORKER",
    "ARMORER_NANOCLAW_KEEP_WORKER",
    "ARMORER_NANOCLAW_WORKER_UID",
    "ARMORER_NANOCLAW_WORKER_GID",
    "ARMORER_OBSERVABILITY_ENDPOINT",
    "ARMORER_AGENT_ID",
    "ARMORER_AGENT_ALIAS",
    "ARMORER_SESSION_ID",
    "ARMORER_TRACE_SOURCE"
  ]) {
    if (appEnv[key]) env[key] = appEnv[key];
  }
  Object.assign(env, observabilityEnvForAgent({
    agentId: String(app.agent_id || app.name),
    agentAlias: app.name,
    source: `${app.agent_id || app.name}:runtime`
  }));
  const dockerEnv = dockerClientEnv();
  Object.assign(env, nanoclawSocketEnv(app.name));
  Object.assign(env, dockerEnv);
  const hostInstallRoot = String(process.env.ARMORER_HOST_INSTALL_ROOT || "").trim()
    || (process.env.ARMORER_HOST_CONFIG_DIR ? join(process.env.ARMORER_HOST_CONFIG_DIR, "installed") : "");
  if (hostInstallRoot) env.ARMORER_HOST_INSTALL_ROOT = hostInstallRoot;
  if (process.env.ARMORER_INSTALL_ROOT) env.ARMORER_INSTALL_ROOT = process.env.ARMORER_INSTALL_ROOT;
  env.CI = "true";
  env.COREPACK_ENABLE_DOWNLOAD_PROMPT = "0";
  env.PNPM_CONFIG_CONFIRM_MODULES_PURGE = "false";
  Object.assign(env, codexHostAuthEnv());
  Object.assign(env, compatibleManagedNodeEnv(dockerEnv.PATH || process.env.PATH || ""));
  Object.assign(env, agentBrowserEnvForAgentEntry(app, { configDir }));
  const assignedCredentialEnvKeys = assignedCredentialEnvKeySetForAgentEntry(app);
  const secretKeys = recordValue(recordValue(app.armorer_vault)?.secret_keys) || {};
  const store = new ArmorerConfigStore({ configDir });
  for (const [envKey, vaultKey] of Object.entries(secretKeys)) {
    if (assignedCredentialEnvKeys.has(String(envKey))) continue;
    const value = await store.getKey(String(vaultKey || ""));
    if (value) env[String(envKey)] = value;
  }
  Object.assign(env, await assignedCredentialRuntimeEnvForAgentEntry(app, { configDir }));
  return env;
}

function isNanoclawApp(app: AppRegistryEntry): boolean {
  return String(app.agent_id || app.name || "").trim().toLowerCase() === "nanoclaw";
}

async function recordLifecycleObservability(
  action: LifecycleAction,
  alias: string,
  agentId: string,
  completed: CommandJobResult,
  storage?: ArmorerCoreStorage
): Promise<void> {
  await emitObservabilityEvent({
    configDir: storage?.paths.configDir,
    agent_alias: alias,
    agent_id: agentId,
    source: "armorer-lifecycle",
    event_type: "lifecycle",
    subtype: action,
    severity: completed.ok ? "info" : "error",
    message: `${action} ${completed.ok ? "completed" : "failed"} for ${alias}`,
    payload: {
      action,
      ok: completed.ok,
      returncode: completed.returncode,
      job_id: completed.job_id
    }
  }).catch(() => undefined);
}

function dockerClientEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  const nodeBin = dirname(process.execPath);
  const basePath = `/opt/homebrew/bin:/opt/homebrew/sbin:${nodeBin}:${process.env.PATH || ""}`;
  if (process.platform === "darwin") {
    for (const socket of [
      join(process.env.HOME || "", ".colima", "default", "docker.sock"),
      join(process.env.HOME || "", ".colima", "docker.sock"),
      join(process.env.HOME || "", ".docker", "run", "docker.sock")
    ]) {
      if (!socket || !existsSync(socket)) continue;
      const candidate = { DOCKER_HOST: `unix://${socket}`, DOCKER_CONTEXT: "", PATH: basePath };
      if (!dockerEndpointWorks(candidate)) continue;
      out.DOCKER_HOST = candidate.DOCKER_HOST;
      out.DOCKER_CONTEXT = "";
      out.PATH = basePath;
      break;
    }
  }
  if (!out.PATH) out.PATH = `${nodeBin}:${process.env.PATH || ""}`;
  if (process.env.DOCKER_CONFIG) out.DOCKER_CONFIG = process.env.DOCKER_CONFIG;
  if (!out.DOCKER_HOST && process.env.DOCKER_HOST) out.DOCKER_HOST = process.env.DOCKER_HOST;
  if (!out.DOCKER_HOST && process.env.DOCKER_CONTEXT) out.DOCKER_CONTEXT = process.env.DOCKER_CONTEXT;
  return out;
}

function dockerEndpointWorks(env: Record<string, string>): boolean {
  try {
    execFileSync("docker", ["version"], {
      env: { ...process.env, ...env },
      stdio: "ignore",
      timeout: 5000
    });
    return true;
  } catch {
    return false;
  }
}

function installPreflightScript(playbook: ArmorerPlaybook): string[] {
  if (playbook.id !== "nanoclaw") return [];
  return [
    "export CI=true",
    "export COREPACK_ENABLE_DOWNLOAD_PROMPT=0",
    "export PNPM_CONFIG_CONFIRM_MODULES_PURGE=false",
    "export npm_config_confirm_modules_purge=false",
    compatibleManagedNodePreflightScript("NanoClaw")
  ];
}

function installEnvForPlaybook(playbook: ArmorerPlaybook): Record<string, string> | undefined {
  if (playbook.id !== "nanoclaw") return undefined;
  return {
    CI: "true",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    PNPM_CONFIG_CONFIRM_MODULES_PURGE: "false",
    ...compatibleManagedNodeEnv(process.env.PATH || ""),
    ...codexHostAuthEnv()
  };
}

function loadAppEnv(installPath: string): Record<string, string> {
  const path = join(installPath, ".env");
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const index = line.indexOf("=");
    out[line.slice(0, index).trim()] = line.slice(index + 1).trim().replace(/^['"]|['"]$/g, "");
  }
  return out;
}

async function requireInstalled(alias: string, storage?: ArmorerCoreStorage): Promise<AppRegistryEntry> {
  const registry = await readRegistry(storage?.paths.configDir);
  const app = registry[alias];
  if (!app) throw new Error(`Agent '${alias}' is not installed.`);
  return app;
}

function registryEntryForInstall(alias: string, installDir: string, playbook: ArmorerPlaybook): AppRegistryEntry {
  const composeDir = join(installDir, playbook.compose_subdir || ".");
  const hostProcess = String(playbook.runtime_kind || "").toLowerCase() === "host_process";
  return {
    name: alias,
    install_path: hostProcess ? installDir : composeDir,
    agent_id: playbook.id,
    installed_at: Date.now() / 1000,
    install_type: hostProcess ? "host-process" : "docker-compose",
    version: "latest",
    description: `${playbook.id} installed by Armorer ${playbook.source_kind === "skill" ? "app skill" : "TypeScript lifecycle"}`,
    run_commands: playbook.run.commands as unknown as AppRegistryEntry["run_commands"],
    monitor_targets: playbook.monitor_targets,
    monitoring_mode: playbook.monitoring_mode || "hybrid",
    config_files: {},
    injected_keys: [],
    injected_skills: [],
    capabilities: [],
    managed_files: [],
    channels_enabled: [],
    skills_enabled: [],
    app_config_state: {},
    schema_version: 1
  };
}

async function registryEntryForInstallWithGuard(alias: string, installDir: string, playbook: ArmorerPlaybook, configDir?: string): Promise<AppRegistryEntry> {
  const fresh = registryEntryForInstall(alias, installDir, playbook);
  const registry = await readRegistry(configDir).catch(() => ({} as Record<string, AppRegistryEntry>));
  const existing = registry[alias];
  const sameApp = existing && String(existing.agent_id || existing.name || "").trim().toLowerCase() === playbook.id.toLowerCase();
  const existingState = sameApp ? recordValue(existing.app_config_state) : null;
  const existingVault = sameApp ? recordValue(existing.armorer_vault) : null;
  return {
    ...fresh,
    channels_enabled: sameApp ? stringArray(existing.channels_enabled, fresh.channels_enabled || []) : fresh.channels_enabled,
    skills_enabled: sameApp ? stringArray(existing.skills_enabled, fresh.skills_enabled || []) : fresh.skills_enabled,
    app_config_state: existingState ? { ...fresh.app_config_state, ...existingState } as JsonObject : fresh.app_config_state,
    vault_provider: sameApp && existing.vault_provider ? existing.vault_provider : fresh.vault_provider,
    armorer_vault: existingVault ? existingVault as JsonObject : fresh.armorer_vault,
    config_files: sameApp && recordValue(existing.config_files) ? existing.config_files : fresh.config_files,
    injected_keys: sameApp && Array.isArray(existing.injected_keys) ? existing.injected_keys : fresh.injected_keys,
    injected_skills: sameApp && Array.isArray(existing.injected_skills) ? existing.injected_skills : fresh.injected_skills,
    capabilities: sameApp && Array.isArray(existing.capabilities) ? existing.capabilities : fresh.capabilities,
    managed_files: sameApp && Array.isArray(existing.managed_files) ? existing.managed_files : fresh.managed_files,
    guard: await guardStateForRegistry(configDir) as JsonObject
  };
}

async function guardStateForRegistry(configDir?: string): Promise<JsonObject> {
  const settings = { ...defaultArmorerGuardSettings(), ...(await loadArmorerGuardSettings(configDir)) };
  const status = await armorerGuardStatus({ configDir }).catch((error) => ({
    available: false,
    enabled: false,
    binary_path: "",
    version: "",
    last_error: error instanceof Error ? error.message : String(error)
  }));
  return {
    available: Boolean(status.available),
    enabled: Boolean(settings.guard_enabled ?? true) && String(process.env.ARMORER_TS_GUARD_ENABLED || "").trim().toLowerCase() !== "false",
    mcp_proxy_enabled: Boolean(settings.mcp_proxy_enabled ?? true),
    binary_path: String(status.binary_path || settings.binary_path || process.env.ARMORER_GUARD_BIN || ""),
    version: String(status.version || settings.version || ""),
    last_error: String(status.last_error || settings.last_error || "")
  };
}

function hostRunCommand(app: AppRegistryEntry): string {
  const commands = Array.isArray(app.run_commands) ? app.run_commands : [];
  const run = commands.find((item: Record<string, unknown>) => String(item?.category || "").toLowerCase() === "run" && String(item?.service || "").toLowerCase() === "host");
  return String(run?.command || "");
}

function startupServices(_app: AppRegistryEntry): string[] {
  return [];
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringArray(value: unknown, fallback: string[] = []): string[] {
  const raw = Array.isArray(value) ? value : fallback;
  return [...new Set(raw.map((item) => String(item || "").trim()).filter(Boolean))];
}

function commandScriptLine(command: PlaybookCommand, baseCwd: string): string {
  const cwd = join(baseCwd, command.cwd || ".");
  const label = command.label || command.command;
  const required = command.required !== false;
  const line = [`printf '%s\\n' ${sh(`[armorer-ts] ${label}`)}`, `cd ${sh(cwd)}`, command.command].join(" && ");
  return required ? `(${line})` : `(${line}) || true`;
}

function validateAlias(value: string): string {
  const alias = String(value || "").trim();
  if (!/^[A-Za-z0-9_.-]+$/.test(alias)) throw new Error("Alias may only contain letters, numbers, dot, dash, and underscore.");
  return alias;
}

function sh(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function shellJoin(parts: string[]): string {
  return parts.map((part) => sh(String(part))).join(" ");
}

function sanitizeManagedCommandParts(app: AppRegistryEntry, parts: string[]): string[] {
  if (String(app.agent_id || "").toLowerCase() !== "nanoclaw") return parts;
  const invokesChat = parts.some((part) => String(part || "").trim() === "chat");
  if (!invokesChat) return parts;
  return parts.map((part) => sanitizeTextForDisplay(String(part)));
}
