#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { managedNodeEnv, restartUnderManagedNodeIfNeeded } from "./managed-node.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = fileURLToPath(import.meta.url);
const originalArgs = process.argv.slice(2);
const nodePath = restartUnderManagedNodeIfNeeded(scriptPath, originalArgs, {
  cwd: process.cwd(),
  label: "Armorer command"
});
const env = managedNodeEnv(process.env, nodePath);
const args = normalizeForwardedArgs(originalArgs);

if (args.length === 0) {
  console.error("[armorer] run-managed-command requires a command to execute.");
  process.exit(64);
}

const ensure = spawnSync(nodePath, [resolve(root, "scripts/ensure-native-deps.mjs")], {
  cwd: root,
  env,
  stdio: "inherit"
});

if (ensure.status !== 0) {
  process.exit(ensure.status ?? 1);
}

const [binary, ...commandArgs] = args;
const command = binary === "node" ? nodePath : binary;
const result = spawnSync(command, commandArgs, {
  cwd: process.cwd(),
  env,
  stdio: "inherit",
  shell: process.platform === "win32" && command !== nodePath
});

process.exit(result.status ?? 1);

function normalizeForwardedArgs(args) {
  const separatorIndex = args.indexOf("--");
  if (separatorIndex < 0) return args.filter((arg) => arg !== "--");

  const baseArgs = args.slice(0, separatorIndex).filter((arg) => arg !== "--");
  const extraArgs = args.slice(separatorIndex + 1).filter((arg) => arg !== "--").map(normalizeTestPath);
  if (extraArgs.length === 0) return baseArgs;

  if (baseArgs[0] === "node" && baseArgs.includes("--test")) {
    return [...baseArgs.filter((arg) => !isDefaultTestPath(arg)), ...extraArgs];
  }
  return [...baseArgs, ...extraArgs];
}

function normalizeTestPath(arg) {
  return /^[^/\\]+\.test\.mjs$/.test(arg) ? `tests/${arg}` : arg;
}

function isDefaultTestPath(arg) {
  return arg === "tests/*.test.mjs" || /^tests[/\\].+\.test\.mjs$/.test(arg);
}
