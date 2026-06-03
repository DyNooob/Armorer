import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { installNanoclawProviderAddon, nanoclawSetupSummary } from "../../app-setup.js";
import { getInstalledAgentDetails } from "../../runtime.js";
import type { RecoveryContext, RecoveryStrategy, RecoveryStrategyResult } from "../types.js";

const ADDON_PROVIDERS = new Set(["codex", "opencode", "ollama"]);

export const providerAddonDependencyFailedStrategy: RecoveryStrategy = {
  id: "reinstall-provider-addon",
  failureClass: "provider_addon_dependency_failed",
  maxAttempts: 2,
  subagents: ["nanoclaw"],
  async repair(context): Promise<RecoveryStrategyResult> {
    const alias = context.signal.alias || context.signal.subagent || "nanoclaw";
    const details = await getInstalledAgentDetails(alias, context.configDir);
    const installPath = context.signal.installPath || details?.install_path || context.signal.cwd || "";
    if (!installPath) return { ok: false, message: `No install path found for '${alias}'.` };
    const provider = providerFromSignal(context, installPath);
    if (!ADDON_PROVIDERS.has(provider)) {
      return { ok: false, message: `Provider '${provider}' does not have an Armorer reinstallable add-on.` };
    }
    if (context.dryRun) {
      await context.emit({
        phase: "acting",
        status: "skipped",
        failure_class: context.failureClass,
        strategy_id: providerAddonDependencyFailedStrategy.id,
        message: `Dry run: would reinstall NanoClaw ${provider} provider add-on.`,
        details: { alias, provider, cwd: installPath }
      });
      return { ok: true, message: "Dry run completed.", data: { provider } };
    }
    await context.emit({
      phase: "acting",
      status: "running",
      failure_class: context.failureClass,
      strategy_id: providerAddonDependencyFailedStrategy.id,
      message: `Reinstalling NanoClaw ${provider} provider add-on.`,
      details: { alias, provider }
    });
    const result = await installNanoclawProviderAddon(alias, provider, {
      configDir: context.configDir,
      storage: context.storage,
      waitForCompletion: true
    });
    const jobId = String(result.job_id || "");
    const job = jobId ? await context.storage.readJob(jobId) : null;
    if (job && String(job.status || "").toLowerCase() !== "completed") {
      return { ok: false, message: `Provider add-on job failed: ${job.message}`, data: { job_id: jobId } };
    }
    await context.emit({
      phase: "verifying",
      status: "running",
      failure_class: context.failureClass,
      strategy_id: providerAddonDependencyFailedStrategy.id,
      message: "Verifying NanoClaw setup after provider add-on reinstall.",
      details: { alias, provider, job_id: jobId }
    });
    const summary = await nanoclawSetupSummary(alias, { configDir: context.configDir, storage: context.storage });
    if (!summary.ok) return { ok: false, message: String(summary.message || "NanoClaw setup summary failed."), data: { job_id: jobId } };
    if (provider === "codex" && !codexAddonLooksPresent(installPath)) {
      return { ok: false, message: "NanoClaw Codex provider files are still missing after reinstall.", data: { job_id: jobId } };
    }
    return { ok: true, message: `NanoClaw ${provider} provider add-on is installed.`, data: { job_id: jobId, provider } };
  }
};

function providerFromSignal(context: RecoveryContext, installPath: string): string {
  const metadataProvider = String(context.signal.metadata?.provider || context.signal.metadata?.nanoclaw_provider || "").trim().toLowerCase();
  if (metadataProvider) return metadataProvider;
  const envProvider = readEnvProvider(installPath);
  if (envProvider) return envProvider;
  const text = [
    context.signal.message || "",
    context.signal.stderr || "",
    ...(context.signal.recentOutput || [])
  ].join("\n").toLowerCase();
  if (text.includes("opencode")) return "opencode";
  if (text.includes("ollama")) return "ollama";
  return "codex";
}

function readEnvProvider(installPath: string): string {
  try {
    const envPath = join(installPath, ".env");
    if (!existsSync(envPath)) return "";
    const raw = readFileSync(envPath, "utf8");
    const match = raw.match(/^(?:NANOCLAW_PROVIDER|PROVIDER)=(.+)$/m);
    return String(match?.[1] || "").trim().toLowerCase();
  } catch {
    return "";
  }
}

function codexAddonLooksPresent(installPath: string): boolean {
  return existsSync(join(installPath, "src", "providers", "codex.ts"))
    || existsSync(join(installPath, "dist", "providers", "codex.js"));
}
