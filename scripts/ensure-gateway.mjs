#!/usr/bin/env node
import { accessSync, constants, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const binaryName = process.platform === "win32" ? "armorer-gateway.exe" : "armorer-gateway";
const configured = String(process.env.ARMORER_GATEWAY_BIN || "").trim();
const candidates = [
  configured,
  join("/usr/local/bin", binaryName),
  join(repoRoot, "target", "release", binaryName),
  join(repoRoot, "target", "debug", binaryName),
].filter(Boolean);

function executable(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const existing = candidates.find((candidate) => existsSync(candidate) && executable(candidate));
if (existing) {
  console.log(`[gateway] Armorer gateway ready: ${existing}`);
  process.exit(0);
}

if (!existsSync(join(repoRoot, "Cargo.toml")) || !existsSync(join(repoRoot, "crates", "armorer-gateway", "Cargo.toml"))) {
  console.error("[gateway] Armorer gateway binary is missing and this is not a source checkout.");
  console.error(`[gateway] Expected one of: ${candidates.join(", ")}`);
  process.exit(1);
}

const cargo = spawnSync("cargo", ["--version"], { stdio: "ignore" });
if (cargo.status !== 0) {
  console.error("[gateway] Armorer gateway binary is missing and Rust/Cargo is not available.");
  console.error("[gateway] Install Rust for source/dev runs, or use the Armorer appliance image which includes the gateway.");
  process.exit(1);
}

console.log("[gateway] Building Rust Armorer gateway...");
const build = spawnSync("cargo", ["build", "-p", "armorer-gateway"], {
  cwd: repoRoot,
  stdio: "inherit",
});
if (build.status !== 0) process.exit(build.status || 1);

const builtPath = join(repoRoot, "target", "debug", binaryName);
if (!existsSync(builtPath) || !executable(builtPath)) {
  console.error(`[gateway] Build finished, but ${builtPath} is not executable.`);
  process.exit(1);
}

console.log(`[gateway] Armorer gateway ready: ${builtPath}`);
