import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { connect } from "node:net";

import { startLifecycleJob } from "../../lifecycle.js";
import { compatibleManagedNodeEnv } from "../../node-runtime.js";
import { nanoclawShortSocketPatchAndBuildScript, nanoclawSocketEnv } from "../../nanoclaw-runtime.js";
import { getInstalledAgentDetails } from "../../runtime.js";
import type { RecoveryContext, RecoveryStrategy, RecoveryStrategyResult } from "../types.js";

export const subagentSocketUnreachableStrategy: RecoveryStrategy = {
  id: "apply-nanoclaw-short-socket-patch",
  failureClass: "subagent_socket_unreachable",
  maxAttempts: 1,
  subagents: ["nanoclaw"],
  async repair(context): Promise<RecoveryStrategyResult> {
    const alias = context.signal.alias || context.signal.subagent || "nanoclaw";
    const details = await getInstalledAgentDetails(alias, context.configDir);
    const installPath = context.signal.installPath || details?.install_path || context.signal.cwd || "";
    if (!installPath) return { ok: false, message: `No install path found for '${alias}'.` };
    const env = { ...process.env, ...compatibleManagedNodeEnv(process.env.PATH || ""), ...nanoclawSocketEnv(alias) };
    if (context.dryRun) {
      await context.emit({
        phase: "acting",
        status: "skipped",
        failure_class: context.failureClass,
        strategy_id: subagentSocketUnreachableStrategy.id,
        message: "Dry run: would patch NanoClaw socket paths, rebuild, and restart.",
        details: { cwd: installPath, sockets: nanoclawSocketEnv(alias) }
      });
      return { ok: true, message: "Dry run completed." };
    }
    await context.emit({
      phase: "acting",
      status: "running",
      failure_class: context.failureClass,
      strategy_id: subagentSocketUnreachableStrategy.id,
      message: "Applying NanoClaw short socket patch.",
      details: { cwd: installPath }
    });
    const patch = await runShell(nanoclawShortSocketPatchAndBuildScript(), installPath, env, 120000);
    if (patch.code !== 0) return { ok: false, message: `Socket patch failed. ${patch.output.slice(-1000)}` };
    await context.emit({
      phase: "acting",
      status: "running",
      failure_class: context.failureClass,
      strategy_id: subagentSocketUnreachableStrategy.id,
      message: "Restarting NanoClaw after socket patch.",
      details: { alias }
    });
    const run = await startLifecycleJob({
      action: "run",
      agent: alias,
      storage: context.storage,
      mode: "background",
      waitForCompletion: true
    });
    if (!run.ok) return { ok: false, message: `NanoClaw restart failed with exit ${run.returncode ?? "unknown"}.`, data: { job_id: run.job_id } };
    const socketPath = nanoclawSocketEnv(alias).NANOCLAW_CLI_SOCKET_PATH;
    await context.emit({
      phase: "verifying",
      status: "running",
      failure_class: context.failureClass,
      strategy_id: subagentSocketUnreachableStrategy.id,
      message: "Verifying NanoClaw CLI socket.",
      details: { socket_path: socketPath }
    });
    const ok = existsSync(socketPath) && await canConnect(socketPath);
    return ok
      ? { ok: true, message: "NanoClaw CLI socket is reachable.", data: { socket_path: socketPath, job_id: run.job_id } }
      : { ok: false, message: `NanoClaw CLI socket is not reachable at ${socketPath}.`, data: { socket_path: socketPath, job_id: run.job_id } };
  }
};

function runShell(script: string, cwd: string, env: Record<string, string | undefined>, timeoutMs: number): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-lc", script], { cwd, env: env as Record<string, string>, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      output += "\nTimed out while applying NanoClaw socket recovery.";
    }, timeoutMs);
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

function canConnect(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(socketPath);
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(700);
    socket.on("connect", () => done(true));
    socket.on("error", () => done(false));
    socket.on("timeout", () => done(false));
  });
}
