import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

// Range shared with scripts/managed-node.mjs (20-24). TypeScript cannot import
// a .mjs directly, so the values are mirrored here. Update both together.
const COMPATIBLE_NODE_MIN_MAJOR = 20;
const COMPATIBLE_NODE_MAX_MAJOR = 24;
const NODE_EXE = process.platform === "win32" ? "node.exe" : "node";

function armorerConfigManagedNodePath(): string {
  try {
    const configPath = join(
      process.env.ARMORER_HOME || join(homedir(), ".armorer"),
      "config.json"
    );
    if (!existsSync(configPath)) return "";
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    return String(config?.managed_node_path || "").trim();
  } catch {
    return "";
  }
}

export function compatibleManagedNodeEnv(basePath = process.env.PATH || ""): Record<string, string> {
  const node = findCompatibleManagedNodeBinary();
  if (!node) return {};
  return {
    ARMORER_MANAGED_NODE_RESOLVED: node,
    ARMORER_NANOCLAW_NODE_RESOLVED: node,
    PATH: `${dirname(node)}${delimiter}${basePath || ""}`
  };
}

export function compatibleManagedNodePreflightScript(appName: string): string {
  const safeName = appName.replace(/'/g, "");
  return [
    "node -e",
    sh(
      [
        "const major=Number(process.versions.node.split('.')[0]);",
        `if (major < ${COMPATIBLE_NODE_MIN_MAJOR} || major > ${COMPATIBLE_NODE_MAX_MAJOR}) {`,
        `console.error('[armorer-ts] ${safeName} requires Node.js ${COMPATIBLE_NODE_MIN_MAJOR}-${COMPATIBLE_NODE_MAX_MAJOR} because native dependencies do not build reliably on newer experimental Node releases. Set ARMORER_MANAGED_NODE to a compatible node binary or install Node 22/20. Current: '+process.version);`,
        "process.exit(65);",
        "}"
      ].join(" ")
    )
  ].join(" ");
}

export function findCompatibleManagedNodeBinary(): string | null {
  const seen = new Set<string>();
  for (const candidate of nodeCandidates()) {
    const resolved = resolve(candidate);
    if (seen.has(resolved) || !existsSync(resolved)) continue;
    seen.add(resolved);
    const major = nodeMajor(resolved);
    if (major >= COMPATIBLE_NODE_MIN_MAJOR && major <= COMPATIBLE_NODE_MAX_MAJOR) return resolved;
  }
  return null;
}

function nodeCandidates(): string[] {
  return [
    // Explicit overrides (highest priority).
    process.env.ARMORER_MANAGED_NODE || "",
    process.env.ARMORER_NANOCLAW_NODE || "",
    // Armorer's own bundled/downloaded managed Node (written by install-managed-node.mjs).
    armorerConfigManagedNodePath(),
    // Already-resolved env vars from a prior Armorer bootstrap.
    process.env.ARMORER_MANAGED_NODE_RESOLVED || "",
    process.env.ARMORER_NANOCLAW_NODE_RESOLVED || "",
    // Current runtime if it happens to be compatible.
    isCompatibleMajor(Number(process.versions.node.split(".")[0]) || 0) ? process.execPath : "",
    process.env.NVM_SYMLINK ? join(process.env.NVM_SYMLINK, NODE_EXE) : "",
    ...pathNodeCandidates(),
    ...managerNodeCandidates(),
    process.execPath
  ].filter(Boolean);
}

function pathNodeCandidates(): string[] {
  return (process.env.PATH || "")
    .split(delimiter)
    .filter(Boolean)
    .map((entry) => join(entry, NODE_EXE));
}

function managerNodeCandidates(): string[] {
  const home = homedir();
  const roots = [
    process.env.NVM_DIR ? join(process.env.NVM_DIR, "versions", "node") : "",
    join(home, ".nvm", "versions", "node"),
    process.env.FNM_DIR ? join(process.env.FNM_DIR, "node-versions") : "",
    join(home, ".fnm", "node-versions"),
    join(home, ".local", "share", "fnm", "node-versions"),
    join(home, ".asdf", "installs", "nodejs"),
    process.env.VOLTA_HOME ? join(process.env.VOLTA_HOME, "tools", "image", "node") : "",
    join(home, ".volta", "tools", "image", "node"),
    "/opt/homebrew/opt",
    "/usr/local/opt",
    "/home/linuxbrew/.linuxbrew/opt"
  ].filter(Boolean);
  return roots.flatMap((root) => findNodeBinaries(root, 4));
}

function findNodeBinaries(root: string, maxDepth: number): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const visit = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: string[];
    try {
      entries = readdirSync(dir).sort((left, right) => right.localeCompare(left, undefined, { numeric: true }));
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry);
      let stat;
      try {
        stat = statSync(full);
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

function nodeMajor(nodePath: string): number {
  if (resolve(nodePath) === resolve(process.execPath)) return Number(process.versions.node.split(".")[0]) || 0;
  try {
    return Number(execFileSync(nodePath, ["-p", "process.versions.node.split('.')[0]"], { encoding: "utf8", timeout: 5000 }).trim()) || 0;
  } catch {
    return 0;
  }
}

function isCompatibleMajor(major: number): boolean {
  return major >= COMPATIBLE_NODE_MIN_MAJOR && major <= COMPATIBLE_NODE_MAX_MAJOR;
}

function sh(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}
