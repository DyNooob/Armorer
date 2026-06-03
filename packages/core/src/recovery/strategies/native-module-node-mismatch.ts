import { spawn } from "node:child_process";
import { delimiter, dirname } from "node:path";

import { compatibleManagedNodeEnv } from "../../node-runtime.js";
import { getInstalledAgentDetails } from "../../runtime.js";
import type { RecoveryContext, RecoveryStrategy, RecoveryStrategyResult } from "../types.js";

export const nativeModuleNodeMismatchStrategy: RecoveryStrategy = {
  id: "rebuild-native-modules-with-managed-node",
  failureClass: "native_module_node_mismatch",
  maxAttempts: 2,
  cooldownMs: 30000,
  async repair(context): Promise<RecoveryStrategyResult> {
    const alias = context.signal.alias || context.signal.subagent;
    const details = await getInstalledAgentDetails(alias, context.configDir);
    const installPath = context.signal.installPath || details?.install_path || context.signal.cwd || "";
    if (!installPath) return { ok: false, message: `No install path found for '${alias}'.` };
    const envPatch = compatibleManagedNodeEnv(process.env.PATH || "");
    const nodeBin = envPatch.ARMORER_NANOCLAW_NODE_RESOLVED || envPatch.ARMORER_MANAGED_NODE_RESOLVED || "";
    if (!nodeBin) return { ok: false, message: "No compatible managed Node 20-24 binary is available." };
    const modules = nativeModules(context);
    if (context.dryRun) {
      await context.emit({
        phase: "acting",
        status: "skipped",
        failure_class: context.failureClass,
        strategy_id: nativeModuleNodeMismatchStrategy.id,
        message: `Dry run: would rebuild ${modules.join(", ")} with ${nodeBin}.`,
        details: { cwd: installPath, node_binary: nodeBin, modules }
      });
      return { ok: true, message: "Dry run completed.", data: { modules, node_binary: nodeBin } };
    }
    const env = {
      ...process.env,
      ...envPatch,
      PATH: envPatch.PATH || `${dirname(nodeBin)}${delimiter}${process.env.PATH || ""}`
    };
    const rebuilt: string[] = [];
    const errors: string[] = [];
    for (const mod of modules) {
      if (!validModuleName(mod)) {
        errors.push(`Invalid native module name: ${mod}`);
        continue;
      }
      await context.emit({
        phase: "acting",
        status: "running",
        failure_class: context.failureClass,
        strategy_id: nativeModuleNodeMismatchStrategy.id,
        message: `Rebuilding ${mod} under managed Node.`,
        details: { cwd: installPath, node_binary: nodeBin, module: mod }
      });
      const rebuild = await runCommand("corepack", ["pnpm", "rebuild", mod], { cwd: installPath, env, timeoutMs: 120000 });
      if (rebuild.code !== 0) {
        errors.push(`${mod}: ${rebuild.output.slice(-1000)}`);
        continue;
      }
      await context.emit({
        phase: "verifying",
        status: "running",
        failure_class: context.failureClass,
        strategy_id: nativeModuleNodeMismatchStrategy.id,
        message: `Verifying ${mod} loads under managed Node.`,
        details: { module: mod }
      });
      const verify = await runCommand(nodeBin, ["-e", `require(${JSON.stringify(mod)})`], { cwd: installPath, env, timeoutMs: 30000 });
      if (verify.code !== 0) {
        errors.push(`${mod} verify: ${verify.output.slice(-1000)}`);
        continue;
      }
      rebuilt.push(mod);
    }
    if (errors.length || !rebuilt.length) {
      return { ok: false, message: `Native rebuild failed. ${errors.join("; ")}`, data: { errors, rebuilt } };
    }
    return { ok: true, message: `Rebuilt ${rebuilt.join(", ")} with managed Node.`, data: { rebuilt, node_binary: nodeBin } };
  }
};

function nativeModules(context: RecoveryContext): string[] {
  const raw = context.signal.metadata?.native_modules || context.signal.metadata?.nativeModules;
  const modules = Array.isArray(raw) ? raw.map(String) : [];
  return [...new Set((modules.length ? modules : ["better-sqlite3"]).map((mod) => mod.trim()).filter(Boolean))];
}

function validModuleName(value: string): boolean {
  return /^(@[a-zA-Z0-9][\w.-]*\/)?[a-zA-Z0-9][\w.-]*$/.test(value);
}

function runCommand(
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string | undefined>; timeoutMs: number }
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env as Record<string, string>,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, options.timeoutMs);
    child.stdout?.on("data", (chunk) => {
      output += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      output += String(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 1, output: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}
