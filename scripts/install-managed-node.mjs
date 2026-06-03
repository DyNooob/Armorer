#!/usr/bin/env node
// Idempotent bootstrap for Armorer's pinned, bundled Node runtime.
//
// Every Armorer subprocess that builds or runs native modules (better-sqlite3)
// must use the same Node binary; otherwise the rebuilt N-API bindings will not
// load and host-process apps like NanoClaw exit before they can open their CLI
// socket. This script downloads a pinned Node release, verifies it against the
// official SHASUMS256.txt, extracts it under ~/.armorer/managed-node, and
// records the absolute path in ~/.armorer/config.json so every other Armorer
// entry point picks it up.

import { createHash } from "node:crypto";
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { get as httpsGet } from "node:https";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PINNED_VERSION = "v22.11.0";
const ARMORER_HOME = process.env.ARMORER_HOME || join(homedir(), ".armorer");
const MANAGED_NODE_ROOT = join(ARMORER_HOME, "managed-node");
const CONFIG_PATH = join(ARMORER_HOME, "config.json");
const NODE_DIST_BASE = process.env.ARMORER_NODE_DIST_BASE || "https://nodejs.org/dist";

const args = new Set(process.argv.slice(2));
const QUIET = args.has("--quiet");
const FORCE = args.has("--force");

function log(...parts) {
  if (!QUIET) console.error("[armorer-node]", ...parts);
}

function fail(message, code = 1) {
  console.error(`[armorer-node] ${message}`);
  process.exit(code);
}

function platformTarget() {
  const platform = process.platform;
  const arch = process.arch;
  if (platform === "darwin" && arch === "arm64") return { slug: "darwin-arm64", ext: "tar.gz" };
  if (platform === "darwin" && arch === "x64") return { slug: "darwin-x64", ext: "tar.gz" };
  if (platform === "linux" && arch === "x64") return { slug: "linux-x64", ext: "tar.xz" };
  if (platform === "linux" && arch === "arm64") return { slug: "linux-arm64", ext: "tar.xz" };
  return null;
}

function readConfig() {
  if (!existsSync(CONFIG_PATH)) return {};
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, "utf8")) || {};
  } catch {
    return {};
  }
}

function writeConfig(patch) {
  const current = readConfig();
  const next = { ...current, ...patch };
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, `${JSON.stringify(next, null, 2)}\n`);
}

function checkBinary(nodePath, expectedVersion) {
  if (!nodePath || !existsSync(nodePath)) return false;
  try {
    const reported = spawnSync(nodePath, ["-p", "process.version"], {
      encoding: "utf8",
      timeout: 5000
    });
    if (reported.status !== 0) return false;
    return String(reported.stdout || "").trim() === expectedVersion;
  } catch {
    return false;
  }
}

function fetchToFile(url, destPath) {
  return new Promise((resolveFetch, rejectFetch) => {
    const request = httpsGet(url, (response) => {
      if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        fetchToFile(new URL(response.headers.location, url).toString(), destPath).then(resolveFetch, rejectFetch);
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        rejectFetch(new Error(`GET ${url} returned status ${response.statusCode}`));
        return;
      }
      const fileStream = createWriteStream(destPath);
      response.pipe(fileStream);
      fileStream.on("finish", () => fileStream.close(() => resolveFetch(undefined)));
      fileStream.on("error", rejectFetch);
    });
    request.on("error", rejectFetch);
  });
}

function fetchText(url) {
  return new Promise((resolveFetch, rejectFetch) => {
    const request = httpsGet(url, (response) => {
      if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        fetchText(new URL(response.headers.location, url).toString()).then(resolveFetch, rejectFetch);
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        rejectFetch(new Error(`GET ${url} returned status ${response.statusCode}`));
        return;
      }
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolveFetch(Buffer.concat(chunks).toString("utf8")));
      response.on("error", rejectFetch);
    });
    request.on("error", rejectFetch);
  });
}

function sha256File(path) {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolveHash(hash.digest("hex")));
    stream.on("error", rejectHash);
  });
}

function expectedHashFor(shasumsText, archiveName) {
  for (const raw of shasumsText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const match = line.match(/^([a-f0-9]{64})\s+(.+)$/i);
    if (!match) continue;
    if (match[2].trim() === archiveName) return match[1].toLowerCase();
  }
  return null;
}

function extractArchive(archivePath, destDir) {
  mkdirSync(destDir, { recursive: true });
  const tarArgs = archivePath.endsWith(".tar.xz")
    ? ["-xJf", archivePath, "-C", destDir]
    : ["-xzf", archivePath, "-C", destDir];
  const result = spawnSync("tar", tarArgs, { stdio: QUIET ? "ignore" : "inherit" });
  if (result.status !== 0) {
    throw new Error(`tar extraction failed for ${archivePath} (status ${result.status})`);
  }
}

function resolveNodeBinaryInExtraction(destDir, archiveDirName) {
  const extractedRoot = join(destDir, archiveDirName);
  const nodeBin = join(extractedRoot, "bin", "node");
  if (!existsSync(nodeBin)) {
    throw new Error(`Extraction did not produce a node binary at ${nodeBin}`);
  }
  try {
    chmodSync(nodeBin, 0o755);
  } catch {
    // Best effort; some filesystems may not allow chmod.
  }
  return nodeBin;
}

async function main() {
  const target = platformTarget();
  if (!target) {
    log(`Skipping managed Node bootstrap; unsupported platform ${process.platform}/${process.arch}.`);
    process.exit(0);
  }

  const config = readConfig();
  const existingPath = String(config.managed_node_path || "");
  if (!FORCE && checkBinary(existingPath, PINNED_VERSION)) {
    log(`Managed Node ${PINNED_VERSION} already present at ${existingPath}.`);
    process.exit(0);
  }

  const versionDir = join(MANAGED_NODE_ROOT, PINNED_VERSION);
  const archiveDirName = `node-${PINNED_VERSION}-${target.slug}`;
  const expectedBinary = join(versionDir, archiveDirName, "bin", "node");
  if (!FORCE && checkBinary(expectedBinary, PINNED_VERSION)) {
    log(`Reusing existing managed Node at ${expectedBinary}.`);
    writeConfig({ managed_node_path: expectedBinary, managed_node_version: PINNED_VERSION });
    process.exit(0);
  }

  const archiveName = `${archiveDirName}.${target.ext}`;
  const archiveUrl = `${NODE_DIST_BASE}/${PINNED_VERSION}/${archiveName}`;
  const shasumsUrl = `${NODE_DIST_BASE}/${PINNED_VERSION}/SHASUMS256.txt`;

  const work = join(tmpdir(), `armorer-managed-node-${process.pid}-${Date.now()}`);
  mkdirSync(work, { recursive: true });
  const archivePath = join(work, archiveName);

  try {
    log(`Downloading ${archiveUrl}`);
    await fetchToFile(archiveUrl, archivePath);
    log(`Verifying checksum via ${shasumsUrl}`);
    const shasumsText = await fetchText(shasumsUrl);
    const expected = expectedHashFor(shasumsText, archiveName);
    if (!expected) fail(`Could not find ${archiveName} in SHASUMS256.txt`);
    const actual = await sha256File(archivePath);
    if (actual !== expected) {
      fail(`SHA-256 mismatch for ${archiveName}: expected ${expected}, got ${actual}`);
    }

    mkdirSync(versionDir, { recursive: true });
    const stagingDir = join(work, "extract");
    extractArchive(archivePath, stagingDir);
    const stagedBinary = resolveNodeBinaryInExtraction(stagingDir, archiveDirName);

    const finalRoot = join(versionDir, archiveDirName);
    if (existsSync(finalRoot)) rmSync(finalRoot, { recursive: true, force: true });
    renameSync(join(stagingDir, archiveDirName), finalRoot);
    const finalBinary = join(finalRoot, "bin", "node");
    if (!checkBinary(finalBinary, PINNED_VERSION)) {
      fail(`Installed binary at ${finalBinary} did not report ${PINNED_VERSION}.`);
    }

    writeConfig({ managed_node_path: finalBinary, managed_node_version: PINNED_VERSION });
    log(`Installed managed Node ${PINNED_VERSION} at ${finalBinary}.`);
    process.exit(0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error || "");
    fail(`Managed Node install failed: ${message}`);
  } finally {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

// Allow `node scripts/install-managed-node.mjs --print-version` for shell wrappers.
if (args.has("--print-version")) {
  process.stdout.write(`${PINNED_VERSION}\n`);
  process.exit(0);
}

// Allow `--print-path` so install.sh can capture the binary without re-running download logic.
if (args.has("--print-path")) {
  const target = platformTarget();
  if (!target) process.exit(0);
  const config = readConfig();
  const candidate = String(config.managed_node_path || "");
  if (candidate && checkBinary(candidate, PINNED_VERSION)) {
    process.stdout.write(`${candidate}\n`);
    process.exit(0);
  }
  const archiveDirName = `node-${PINNED_VERSION}-${target.slug}`;
  const fallback = join(MANAGED_NODE_ROOT, PINNED_VERSION, archiveDirName, "bin", "node");
  if (checkBinary(fallback, PINNED_VERSION)) {
    process.stdout.write(`${fallback}\n`);
    process.exit(0);
  }
  process.exit(1);
}

// Module callers (other scripts) can import this file to get the resolver
// without triggering a download. The actual install only runs when executed
// as a CLI entry point.
const invokedAsScript = (() => {
  try {
    return process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedAsScript) {
  main();
}

export { ARMORER_HOME, CONFIG_PATH, MANAGED_NODE_ROOT, PINNED_VERSION, platformTarget, readConfig };
