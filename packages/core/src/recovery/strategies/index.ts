import { nativeModuleNodeMismatchStrategy } from "./native-module-node-mismatch.js";
import { providerAddonDependencyFailedStrategy } from "./provider-addon-dependency-failed.js";
import { subagentSocketUnreachableStrategy } from "./subagent-socket-unreachable.js";

export const BUILT_IN_STRATEGIES = [
  nativeModuleNodeMismatchStrategy,
  subagentSocketUnreachableStrategy,
  providerAddonDependencyFailedStrategy
];

export {
  nativeModuleNodeMismatchStrategy,
  providerAddonDependencyFailedStrategy,
  subagentSocketUnreachableStrategy
};
