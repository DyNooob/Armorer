#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { managedNodeEnv, restartUnderManagedNodeIfNeeded } from "./managed-node.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = fileURLToPath(import.meta.url);
const nodePath = restartUnderManagedNodeIfNeeded(scriptPath, process.argv.slice(2), {
  cwd: root,
  label: "Armorer native dependency preflight"
});
const env = managedNodeEnv(process.env, nodePath);
const requireFromCore = createRequire(resolve(root, "packages/core/package.json"));

if (canLoadBetterSqlite()) {
  process.exit(0);
}

console.error(
  `[armorer] Rebuilding @armorer/core native SQLite dependency for Node ${process.version} (${process.execPath}).`
);
const result = spawnSync(
  "pnpm",
  ["--filter", "@armorer/core", "rebuild", "better-sqlite3"],
  {
    cwd: root,
    env,
    stdio: "inherit",
    shell: process.platform === "win32",
  }
);

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

if (!canLoadBetterSqlite()) {
  console.error(
    `[armorer] Armorer could not load better-sqlite3 after rebuild with Node ${process.version}. Run pnpm install, then restart Armorer through pnpm dev or pnpm armorer.`
  );
  process.exit(1);
}

function canLoadBetterSqlite() {
  try {
    const Database = requireFromCore("better-sqlite3");
    const db = new Database(":memory:");
    db.close();
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error || "");
    if (!/better[-_]sqlite3|better_sqlite3|NODE_MODULE_VERSION|ERR_DLOPEN_FAILED/i.test(message)) {
      console.error(message);
    }
    return false;
  }
}
