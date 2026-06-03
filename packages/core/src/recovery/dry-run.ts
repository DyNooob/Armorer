import { readFile } from "node:fs/promises";

import { ArmorerCoreStorage, resolveArmorerConfigDir } from "../storage.js";
import { failureSignalFromSource, getRecoveryOrchestrator } from "./orchestrator.js";
import type { FailureSignal, RecoveryResult } from "./types.js";

export async function simulateRecovery(input: {
  signal: FailureSignal | Record<string, unknown>;
  configDir?: string;
  storage?: ArmorerCoreStorage;
}): Promise<RecoveryResult> {
  const previous = process.env.ARMORER_RECOVERY_DRY_RUN;
  process.env.ARMORER_RECOVERY_DRY_RUN = "1";
  try {
    const configDir = resolveArmorerConfigDir(input.configDir || input.storage?.paths.configDir);
    const storage = input.storage || new ArmorerCoreStorage({ configDir });
    const raw = input.signal as Record<string, unknown>;
    const signal = failureSignalFromSource(input.signal, {
      runId: String(raw.runId || raw.run_id || `simulate-${Date.now().toString(36)}`),
      subagent: String(raw.subagent || raw.alias || "nanoclaw"),
      alias: String(raw.alias || raw.subagent || "nanoclaw"),
      source: "recovery_simulate"
    });
    return await getRecoveryOrchestrator({ storage, configDir }).interceptFailure(signal);
  } finally {
    if (previous === undefined) delete process.env.ARMORER_RECOVERY_DRY_RUN;
    else process.env.ARMORER_RECOVERY_DRY_RUN = previous;
  }
}

export async function simulateRecoveryFromFile(path: string, options: { configDir?: string; storage?: ArmorerCoreStorage } = {}): Promise<RecoveryResult> {
  const raw = JSON.parse(await readFile(path, "utf8"));
  return simulateRecovery({ signal: raw, ...options });
}
