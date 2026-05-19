#!/usr/bin/env node
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(root, "scripts", "ensure-gateway.mjs");
const binaryName = process.platform === "win32" ? "armorer-gateway.exe" : "armorer-gateway";

await testExistingGatewayIsAccepted();
await testPackagedMissingGatewayFails();
await testSourceWithoutCargoFails();
await testSourceWithCargoBuildsGateway();

console.log("[gateway:test] ensure-gateway packaging checks passed");

async function testExistingGatewayIsAccepted() {
  const dir = await mkdtemp(join(tmpdir(), "armorer-gateway-present-"));
  const gateway = join(dir, binaryName);
  await executable(gateway, "#!/bin/sh\nexit 0\n");
  const result = runEnsure({ ARMORER_GATEWAY_BIN: gateway, ARMORER_GATEWAY_REPO_ROOT: dir });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Armorer gateway ready/);
}

async function testPackagedMissingGatewayFails() {
  const dir = await mkdtemp(join(tmpdir(), "armorer-gateway-packaged-missing-"));
  const result = runEnsure({ ARMORER_GATEWAY_REPO_ROOT: dir });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /not a source checkout/);
}

async function testSourceWithoutCargoFails() {
  const dir = await sourceRoot("armorer-gateway-source-no-cargo-");
  const emptyPath = await mkdtemp(join(tmpdir(), "armorer-empty-path-"));
  const result = runEnsure({ ARMORER_GATEWAY_REPO_ROOT: dir, PATH: emptyPath });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Rust\/Cargo is not available/);
}

async function testSourceWithCargoBuildsGateway() {
  const dir = await sourceRoot("armorer-gateway-source-build-");
  const binDir = await mkdtemp(join(tmpdir(), "armorer-fake-cargo-"));
  const cargo = join(binDir, process.platform === "win32" ? "cargo.cmd" : "cargo");
  const gateway = join(dir, "target", "debug", binaryName);
  await executable(
    cargo,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "cargo 1.0.0"
  exit 0
fi
if [ "$1" = "build" ]; then
  mkdir -p "${dirname(gateway)}"
  printf '#!/bin/sh\\nexit 0\\n' > "${gateway}"
  chmod +x "${gateway}"
  exit 0
fi
exit 1
`
  );
  const result = runEnsure({ ARMORER_GATEWAY_REPO_ROOT: dir, PATH: `${binDir}:${process.env.PATH || ""}` });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Building Rust Armorer gateway/);
}

async function sourceRoot(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await mkdir(join(dir, "crates", "armorer-gateway"), { recursive: true });
  await writeFile(join(dir, "Cargo.toml"), "[workspace]\n", "utf8");
  await writeFile(join(dir, "crates", "armorer-gateway", "Cargo.toml"), "[package]\nname='armorer-gateway'\n", "utf8");
  return dir;
}

async function executable(path, content) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
  await chmod(path, 0o755);
}

function runEnsure(extraEnv) {
  return spawnSync(process.execPath, [script], {
    cwd: root,
    env: {
      ...process.env,
      ARMORER_GATEWAY_DISABLE_SYSTEM_PATH: "1",
      ARMORER_GATEWAY_BIN: "",
      ...extraEnv
    },
    encoding: "utf8"
  });
}
