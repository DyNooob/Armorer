import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import {
  isManagedNodeMajor,
  parseNodeMajor,
  resolveManagedNodeBinary
} from "../../../scripts/managed-node.mjs";

test("managed Node parsing accepts Node 20-24 and rejects Node 25", () => {
  assert.equal(parseNodeMajor("v22.13.1"), 22);
  assert.equal(isManagedNodeMajor(20), true);
  assert.equal(isManagedNodeMajor(24), true);
  assert.equal(isManagedNodeMajor(25), false);
});

test("managed Node resolution prefers a valid ARMORER_MANAGED_NODE override", () => {
  const home = resolve("/tmp/armorer-managed-node-home");
  const overrideNode = join(home, ".nvm", "versions", "node", "v22.13.1", "bin", "node");
  const pathNode = join(home, ".nvm", "versions", "node", "v20.20.0", "bin", "node");
  const fake = fakeNodeFs(new Map([
    [overrideNode, "v22.13.1"],
    [pathNode, "v20.20.0"]
  ]));

  const result = resolveManagedNodeBinary({
    ...fake,
    env: {
      ARMORER_MANAGED_NODE: overrideNode,
      PATH: dirname(pathNode)
    },
    currentExecPath: join(home, "current", "node"),
    currentVersion: "v25.9.0",
    homeDir: home
  });

  assert.equal(result.ok, true);
  assert.equal(result.nodePath, overrideNode);
  assert.equal(result.source, "ARMORER_MANAGED_NODE");
});

test("managed Node resolution rejects an invalid ARMORER_MANAGED_NODE override instead of falling back", () => {
  const home = resolve("/tmp/armorer-managed-node-reject");
  const overrideNode = join(home, "node25", "bin", "node");
  const fallbackNode = join(home, ".nvm", "versions", "node", "v22.13.1", "bin", "node");
  const fake = fakeNodeFs(new Map([
    [overrideNode, "v25.9.0"],
    [fallbackNode, "v22.13.1"]
  ]));

  const result = resolveManagedNodeBinary({
    ...fake,
    env: {
      ARMORER_MANAGED_NODE: overrideNode,
      PATH: dirname(fallbackNode)
    },
    currentExecPath: overrideNode,
    currentVersion: "v25.9.0",
    homeDir: home
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /ARMORER_MANAGED_NODE/);
  assert.match(result.error, /expected 20-24/);
});

test("managed Node resolution finds version-manager and Homebrew candidates when current Node is too new", () => {
  const home = resolve("/tmp/armorer-managed-node-discovery");
  const candidates = [
    join(home, ".nvm", "versions", "node", "v22.13.1", "bin", "node"),
    join(home, ".asdf", "installs", "nodejs", "20.20.0", "bin", "node"),
    join(home, ".volta", "tools", "image", "node", "22.13.1", "bin", "node"),
    resolve("/opt/homebrew/opt/node@22/bin/node")
  ];

  for (const candidate of candidates) {
    const fake = fakeNodeFs(new Map([
      [candidate, candidate.includes("20.20.0") ? "v20.20.0" : "v22.13.1"]
    ]));
    const result = resolveManagedNodeBinary({
      ...fake,
      env: { PATH: dirname(resolve("/tmp/node25/bin/node")) },
      currentExecPath: resolve("/tmp/node25/bin/node"),
      currentVersion: "v25.9.0",
      homeDir: home
    });
    assert.equal(result.ok, true);
    assert.equal(result.nodePath, candidate);
  }
});

function fakeNodeFs(versions) {
  const files = new Set(Array.from(versions.keys()).map((file) => resolve(file)));
  const children = new Map();

  for (const file of files) {
    addPath(file);
  }

  function addPath(file) {
    let current = resolve(file);
    let parent = dirname(current);
    addChild(parent, current);
    while (parent !== dirname(parent)) {
      current = parent;
      parent = dirname(current);
      addChild(parent, current);
    }
  }

  function addChild(parent, child) {
    const resolvedParent = resolve(parent);
    const current = children.get(resolvedParent) || new Set();
    current.add(child.slice(resolvedParent.endsWith("/") ? resolvedParent.length : resolvedParent.length + 1).split("/")[0]);
    children.set(resolvedParent, current);
  }

  return {
    existsSync(path) {
      const resolved = resolve(path);
      return files.has(resolved) || children.has(resolved);
    },
    readdirSync(path) {
      return Array.from(children.get(resolve(path)) || []);
    },
    statSync(path) {
      const resolved = resolve(path);
      return {
        isFile: () => files.has(resolved),
        isDirectory: () => children.has(resolved)
      };
    },
    execFileSync(path) {
      return versions.get(resolve(path)) || "";
    }
  };
}
