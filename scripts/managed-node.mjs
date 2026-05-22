import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";

export const MANAGED_NODE_MIN_MAJOR = 20;
export const MANAGED_NODE_MAX_MAJOR = 24;

// Path to Armorer's shared config that records the installed managed Node.
const ARMORER_CONFIG_PATH = join(
  process.env.ARMORER_HOME || join(homedir(), ".armorer"),
  "config.json"
);

function readArmorerConfig() {
  try {
    if (!existsSync(ARMORER_CONFIG_PATH)) return {};
    return JSON.parse(readFileSync(ARMORER_CONFIG_PATH, "utf8")) || {};
  } catch {
    return {};
  }
}

function configManagedNodePath() {
  const envOverride = String(process.env.ARMORER_MANAGED_NODE || "").trim();
  if (envOverride) return envOverride; // env always wins
  const config = readArmorerConfig();
  return String(config.managed_node_path || "").trim();
}

const NODE_EXE = process.platform === "win32" ? "node.exe" : "node";

export function parseNodeMajor(version) {
  const major = Number(String(version || "").trim().replace(/^v/, "").split(".")[0]);
  return Number.isFinite(major) ? major : 0;
}

export function isManagedNodeMajor(major) {
  return major >= MANAGED_NODE_MIN_MAJOR && major <= MANAGED_NODE_MAX_MAJOR;
}

export function resolveManagedNodeBinary(options = {}) {
  const env = options.env || process.env;
  const currentExecPath = options.currentExecPath || process.execPath;
  const currentVersion = options.currentVersion || process.version;

  // 1. Explicit ARMORER_MANAGED_NODE env var (highest priority).
  const override = String(env.ARMORER_MANAGED_NODE || "").trim();
  if (override) {
    const resolved = resolve(override);
    const checked = checkNodeBinary(resolved, options);
    if (!checked.ok) {
      return {
        ok: false,
        error: `ARMORER_MANAGED_NODE is set to ${resolved}, but ${checked.error}`
      };
    }
    return { ok: true, nodePath: resolved, version: checked.version, source: "ARMORER_MANAGED_NODE" };
  }

  // 2. Armorer's own bundled/installed managed Node (written by install-managed-node.mjs).
  const configPath = configManagedNodePath();
  if (configPath) {
    const resolved = resolve(configPath);
    const checked = checkNodeBinary(resolved, options);
    if (checked.ok) return { ok: true, nodePath: resolved, version: checked.version, source: "armorer-config" };
  }

  // 3. Current runtime if it's a compatible major.
  const currentMajor = parseNodeMajor(currentVersion);
  if (isManagedNodeMajor(currentMajor)) {
    return { ok: true, nodePath: resolve(currentExecPath), version: currentVersion, source: "current" };
  }

  // 4. Discovery walk (PATH, NVM, FNM, Volta, etc.).
  const seen = new Set();
  for (const candidate of nodeCandidates(options)) {
    const resolved = resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const checked = checkNodeBinary(resolved, options);
    if (checked.ok) return { ok: true, nodePath: resolved, version: checked.version, source: "discovered" };
  }

  return {
    ok: false,
    error: `Armorer requires Node.js ${MANAGED_NODE_MIN_MAJOR}-${MANAGED_NODE_MAX_MAJOR} for host native dependencies. Current runtime is ${currentVersion}. Run 'pnpm managed-node:install' to install a compatible Node, or set ARMORER_MANAGED_NODE to a compatible binary.`
  };
}

export function managedNodeEnv(baseEnv = process.env, nodePath = "") {
  const resolved = nodePath || resolveManagedNodeBinary({ env: baseEnv }).nodePath || process.execPath;
  const nodeDir = dirname(resolved);
  return {
    ...baseEnv,
    ARMORER_MANAGED_NODE_RESOLVED: resolved,
    PATH: `${nodeDir}${delimiter}${baseEnv.PATH || ""}`
  };
}

export function restartUnderManagedNodeIfNeeded(scriptPath, args = [], options = {}) {
  const resolved = resolveManagedNodeBinary(options);
  const label = options.label || "Armorer";
  if (!resolved.ok) {
    console.error(`[armorer] ${resolved.error}`);
    process.exit(65);
  }

  const nodePath = resolved.nodePath;
  if (resolve(nodePath) !== resolve(process.execPath)) {
    console.error(`[armorer] Restarting ${label} with managed Node ${resolved.version} (${nodePath}).`);
    const result = spawnSync(nodePath, [scriptPath, ...args], {
      cwd: options.cwd || process.cwd(),
      env: managedNodeEnv(process.env, nodePath),
      stdio: "inherit"
    });
    process.exit(result.status ?? 1);
  }

  process.env.ARMORER_MANAGED_NODE_RESOLVED = nodePath;
  process.env.PATH = managedNodeEnv(process.env, nodePath).PATH;
  return nodePath;
}

function checkNodeBinary(nodePath, options = {}) {
  const fsExistsSync = options.existsSync || existsSync;
  const fsStatSync = options.statSync || statSync;
  if (!fsExistsSync(nodePath)) return { ok: false, error: "the file does not exist." };
  try {
    const stat = fsStatSync(nodePath);
    if (typeof stat.isFile === "function" && !stat.isFile()) {
      return { ok: false, error: "it is not a file." };
    }
  } catch {
    return { ok: false, error: "it cannot be inspected." };
  }

  const version = nodeVersionForPath(nodePath, options);
  const major = parseNodeMajor(version);
  if (!isManagedNodeMajor(major)) {
    return {
      ok: false,
      error: `it reports Node ${version || "unknown"}; expected ${MANAGED_NODE_MIN_MAJOR}-${MANAGED_NODE_MAX_MAJOR}.`
    };
  }
  return { ok: true, version };
}

function nodeVersionForPath(nodePath, options = {}) {
  const currentExecPath = options.currentExecPath || process.execPath;
  const currentVersion = options.currentVersion || process.version;
  if (resolve(nodePath) === resolve(currentExecPath)) return currentVersion;
  const exec = options.execFileSync || execFileSync;
  try {
    return String(exec(nodePath, ["-p", "process.version"], { encoding: "utf8", timeout: 5000 })).trim();
  } catch {
    return "";
  }
}

function nodeCandidates(options = {}) {
  return [
    ...pathNodeCandidates(options),
    ...managerNodeCandidates(options),
    options.currentExecPath || process.execPath
  ].filter(Boolean);
}

function pathNodeCandidates(options = {}) {
  const env = options.env || process.env;
  return String(env.PATH || "")
    .split(delimiter)
    .filter(Boolean)
    .map((entry) => join(entry, NODE_EXE));
}

function managerNodeCandidates(options = {}) {
  const env = options.env || process.env;
  const home = options.homeDir || homedir();
  const roots = [
    env.NVM_SYMLINK ? join(env.NVM_SYMLINK, NODE_EXE) : "",
    env.NVM_DIR ? join(env.NVM_DIR, "versions", "node") : "",
    join(home, ".nvm", "versions", "node"),
    env.FNM_DIR ? join(env.FNM_DIR, "node-versions") : "",
    join(home, ".fnm", "node-versions"),
    join(home, ".local", "share", "fnm", "node-versions"),
    join(home, ".asdf", "installs", "nodejs"),
    env.VOLTA_HOME ? join(env.VOLTA_HOME, "tools", "image", "node") : "",
    join(home, ".volta", "tools", "image", "node"),
    "/opt/homebrew/opt",
    "/usr/local/opt",
    "/home/linuxbrew/.linuxbrew/opt"
  ].filter(Boolean);

  return roots.flatMap((root) => isNodeFile(root, options) ? [root] : findNodeBinaries(root, 4, options));
}

function isNodeFile(candidate, options = {}) {
  if (basename(candidate).toLowerCase() !== NODE_EXE.toLowerCase()) return false;
  try {
    return Boolean((options.statSync || statSync)(candidate).isFile());
  } catch {
    return false;
  }
}

function findNodeBinaries(root, maxDepth, options = {}) {
  const fsExistsSync = options.existsSync || existsSync;
  const fsReaddirSync = options.readdirSync || readdirSync;
  const fsStatSync = options.statSync || statSync;
  if (!fsExistsSync(root)) return [];
  const out = [];
  const visit = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fsReaddirSync(dir).sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry);
      let stat;
      try {
        stat = fsStatSync(full);
      } catch {
        continue;
      }
      if (stat.isFile() && entry.toLowerCase() === NODE_EXE.toLowerCase()) out.push(full);
      else if (stat.isDirectory() && (depth < maxDepth || entry === "bin")) visit(full, depth + 1);
    }
  };
  visit(root, 0);
  return out;
}
