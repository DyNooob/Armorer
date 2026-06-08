import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { applianceHealthPayload } from "../dist/index.js";

const healthyGateway = async () => ({
  ready: true,
  status: "healthy",
  path: "/usr/local/bin/armorer-gateway",
  message: "Rust Armorer gateway health check passed."
});

const healthyObservability = async () => ({ ok: true, status: "running" });

function healthyExec(overrides = {}) {
  return async (file, args) => {
    const key = `${file} ${args.join(" ")}`;
    if (overrides[key]) return overrides[key]();
    if (file === "armorer-guard") return { stdout: "armorer-guard 0.2.4\n", stderr: "" };
    if (file === "docker") return { stdout: "engine-id|29.2.1|/var/lib/docker\n", stderr: "" };
    if (file === "agent-browser" && args.join(" ") === "--version") return { stdout: "agent-browser 0.27.1\n", stderr: "" };
    if (file === "agent-browser" && args.join(" ") === "doctor --offline --quick --json") return { stdout: "{\"ok\":true}\n", stderr: "" };
    throw new Error(`unexpected command: ${key}`);
  };
}

test("appliance health passes boot-critical checks and preserves warnings", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-health-ok-"));
  try {
    const payload = await applianceHealthPayload({
      configDir,
      env: {
        ARMORER_GUARD_BIN: "armorer-guard",
        ARMORER_IMAGE_SHA: "sha-test",
        ARMORER_IMAGE_BUILD_TIME: "2026-05-24T00:00:00Z"
      },
      execFile: healthyExec(),
      gatewayHealth: healthyGateway,
      observabilityStatus: async () => ({ ok: false, status: "stopped", message: "Not running" })
    });
    assert.equal(payload.ok, true);
    assert.equal(payload.image.sha, "sha-test");
    assert.equal(payload.checks.config.ok, true);
    assert.equal(payload.checks.gateway.ok, true);
    assert.equal(payload.checks.guard.ok, true);
    assert.equal(payload.checks.docker.ok, true);
    assert.equal(payload.checks.agent_browser.ok, true);
    assert.ok(payload.warnings.some((warning) => warning.check === "observability_gateway"));
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("appliance health reports agent-browser failure", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-health-browser-"));
  try {
    const payload = await applianceHealthPayload({
      configDir,
      execFile: healthyExec({
        "agent-browser --version": () => {
          throw new Error("agent-browser missing");
        }
      }),
      gatewayHealth: healthyGateway,
      observabilityStatus: healthyObservability
    });
    assert.equal(payload.ok, false);
    assert.equal(payload.checks.agent_browser.ok, false);
    assert.match(payload.checks.agent_browser.message, /agent-browser missing/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("appliance health redacts api base warning details", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-health-api-base-"));
  try {
    const payload = await applianceHealthPayload({
      configDir,
      env: {
        ARMORER_API_BASE: "http://user:secret@host.docker.internal:8788/api?token=secret"
      },
      execFile: healthyExec(),
      gatewayHealth: healthyGateway,
      observabilityStatus: healthyObservability
    });
    const warning = payload.warnings.find((item) => item.check === "api_base");
    assert.equal(warning.detail, "http://host.docker.internal:8788");
    assert.doesNotMatch(JSON.stringify(warning), /secret|token/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("appliance health fails when config mount cannot be created", async () => {
  const dir = await mkdtemp(join(tmpdir(), "armorer-health-config-"));
  const configPath = join(dir, "not-a-dir");
  await writeFile(configPath, "x", "utf8");
  try {
    const payload = await applianceHealthPayload({
      configDir: configPath,
      execFile: healthyExec(),
      gatewayHealth: healthyGateway,
      observabilityStatus: healthyObservability
    });
    assert.equal(payload.ok, false);
    assert.equal(payload.checks.config.ok, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("appliance health reports gateway failure", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-health-gateway-"));
  try {
    const payload = await applianceHealthPayload({
      configDir,
      execFile: healthyExec(),
      gatewayHealth: async () => ({ ready: false, status: "error", message: "gateway down" }),
      observabilityStatus: healthyObservability
    });
    assert.equal(payload.ok, false);
    assert.equal(payload.checks.gateway.ok, false);
    assert.match(payload.checks.gateway.message, /gateway down/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("appliance health reports guard failure", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-health-guard-"));
  try {
    const payload = await applianceHealthPayload({
      configDir,
      execFile: healthyExec({
        "armorer-guard --version": () => {
          throw new Error("guard missing");
        }
      }),
      gatewayHealth: healthyGateway,
      observabilityStatus: healthyObservability
    });
    assert.equal(payload.ok, false);
    assert.equal(payload.checks.guard.ok, false);
    assert.match(payload.checks.guard.message, /guard missing/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("appliance health reports nested Docker failure", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "armorer-health-docker-"));
  try {
    const payload = await applianceHealthPayload({
      configDir,
      execFile: healthyExec({
        "docker info --format {{.ID}}|{{.ServerVersion}}|{{.DockerRootDir}}": () => {
          throw new Error("docker socket unavailable");
        }
      }),
      gatewayHealth: healthyGateway,
      observabilityStatus: healthyObservability
    });
    assert.equal(payload.ok, false);
    assert.equal(payload.checks.docker.ok, false);
    assert.match(payload.checks.docker.message, /docker socket unavailable/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});
