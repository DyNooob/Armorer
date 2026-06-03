import { nanoclawSetupSummary } from "../../app-setup.js";
import type { ArmorerCoreStorage } from "../../storage.js";

export interface SubagentHealthContract {
  subagent: string;
  alias: string;
  summary(): Promise<Record<string, unknown>>;
  ready(): Promise<boolean>;
}

export function nanoclawHealthContract(input: {
  alias?: string;
  configDir?: string;
  storage?: ArmorerCoreStorage;
} = {}): SubagentHealthContract {
  const alias = String(input.alias || "nanoclaw").trim() || "nanoclaw";
  return {
    subagent: "nanoclaw",
    alias,
    async summary() {
      return nanoclawSetupSummary(alias, { configDir: input.configDir, storage: input.storage });
    },
    async ready() {
      const summary = await nanoclawSetupSummary(alias, { configDir: input.configDir, storage: input.storage });
      return Boolean(summary.ok && !(summary.setup && typeof summary.setup === "object" && "requires_setup" in summary.setup && summary.setup.requires_setup));
    }
  };
}
