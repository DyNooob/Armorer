#!/usr/bin/env node
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const repoRoot = resolve(process.env.ARMORER_GATEWAY_REPO_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const binaryName = process.platform === "win32" ? "armorer-gateway.exe" : "armorer-gateway";
const configured = String(process.env.ARMORER_GATEWAY_BIN || "").trim();
const candidates = [
  configured,
  join(repoRoot, "target", "debug", binaryName),
  join(repoRoot, "target", "release", binaryName),
  process.env.ARMORER_GATEWAY_DISABLE_SYSTEM_PATH === "1" ? "" : join("/usr/local/bin", binaryName),
].filter(Boolean);

function executable(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const sourceCheckout = existsSync(join(repoRoot, "Cargo.toml")) && existsSync(join(repoRoot, "crates", "armorer-gateway", "Cargo.toml"));
const existing = candidates.find((candidate) => existsSync(candidate) && executable(candidate));
if (existing && (!sourceCheckout || !isRepoGateway(existing) || !sourceIsNewerThan(existing))) {
  console.log(`[gateway] Armorer gateway ready: ${existing}`);
  process.exit(0);
}

if (!sourceCheckout) {
  console.error("[gateway] Armorer gateway binary is missing and this is not a source checkout.");
  console.error(`[gateway] Expected one of: ${candidates.join(", ")}`);
  console.error("[gateway] Armorer requires the Rust gateway for Vault custody and observability.");
  process.exit(1);
}

const cargo = spawnSync("cargo", ["--version"], { stdio: "ignore" });
if (cargo.status !== 0) {
  console.error("[gateway] Armorer gateway binary is missing and Rust/Cargo is not available.");
  console.error("[gateway] Install Rust for source/dev runs, or use an Armorer package/appliance image that includes armorer-gateway.");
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

function isRepoGateway(path) {
  return path === join(repoRoot, "target", "debug", binaryName) || path === join(repoRoot, "target", "release", binaryName);
}

function sourceIsNewerThan(binaryPath) {
  const binaryMtime = statSync(binaryPath).mtimeMs;
  const roots = [
    join(repoRoot, "Cargo.toml"),
    join(repoRoot, "Cargo.lock"),
    join(repoRoot, "crates", "armorer-gateway", "Cargo.toml"),
    join(repoRoot, "crates", "armorer-gateway", "src")
  ];
  return roots.some((path) => newestMtime(path) > binaryMtime);
}

function newestMtime(path) {
  if (!existsSync(path)) return 0;
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.mtimeMs;
  return readdirSync(path).reduce((latest, entry) => Math.max(latest, newestMtime(join(path, entry))), stat.mtimeMs);
}
