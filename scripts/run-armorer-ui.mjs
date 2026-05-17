#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { managedNodeEnv, restartUnderManagedNodeIfNeeded } from "./managed-node.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const uiDir = resolve(root, "web/armorer-ui-selfhost");
const scriptPath = fileURLToPath(import.meta.url);
const argv = process.argv.slice(2);
const command = String(argv.shift() || "dev").trim();
if (argv[0] === "--") argv.shift();
const nodePath = restartUnderManagedNodeIfNeeded(scriptPath, process.argv.slice(2), {
  cwd: root,
  label: "Armorer UI"
});
const env = managedNodeEnv(process.env, nodePath);

run(nodePath, [resolve(root, "scripts/ensure-native-deps.mjs")], root);
run("pnpm", ["gateway:ensure"], root);

if (command === "dev") {
  run("pnpm", ["exec", "next", "dev", ...argv], uiDir, { replace: true });
} else if (command === "start") {
  run(nodePath, ["server.js", ...argv], uiDir, { replace: true });
} else {
  console.error(`[armorer] Unknown Armorer UI command '${command}'. Use 'dev' or 'start'.`);
  process.exit(64);
}

function run(binary, args, cwd, options = {}) {
  const result = spawnSync(binary, args, {
    cwd,
    env,
    stdio: "inherit",
    shell: process.platform === "win32" && binary === "pnpm"
  });
  if (result.status !== 0 || result.error) {
    if (result.error) console.error(result.error.message);
    process.exit(result.status ?? 1);
  }
  if (options.replace) process.exit(result.status ?? 0);
}
