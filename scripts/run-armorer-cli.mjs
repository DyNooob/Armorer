#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { managedNodeEnv, restartUnderManagedNodeIfNeeded } from "./managed-node.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = fileURLToPath(import.meta.url);
const nodePath = restartUnderManagedNodeIfNeeded(scriptPath, process.argv.slice(2), {
  cwd: root,
  label: "Armorer CLI"
});
const env = managedNodeEnv(process.env, nodePath);

const ensure = spawnSync(nodePath, [resolve(root, "scripts/ensure-native-deps.mjs")], {
  cwd: root,
  env,
  stdio: "inherit",
});
if (ensure.status !== 0) process.exit(ensure.status ?? 1);

const gateway = spawnSync("pnpm", ["gateway:ensure"], {
  cwd: root,
  env,
  stdio: "inherit",
  shell: process.platform === "win32",
});
if (gateway.status !== 0) process.exit(gateway.status ?? 1);

const result = spawnSync(
  nodePath,
  [resolve(root, "packages/cli/dist/index.js"), ...process.argv.slice(2)],
  {
    cwd: root,
    env,
    stdio: "inherit",
  }
);
process.exit(result.status ?? 1);
