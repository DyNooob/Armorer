import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { parseAppRegistryFile, type AppRegistryEntry, type AppRegistryFile } from "@armorer/shared";

import { resolveArmorerConfigDir, writeJsonAtomic } from "./storage.js";

export async function readRegistry(configDir?: string): Promise<AppRegistryFile> {
  const path = registryPath(configDir);
  if (!existsSync(path)) return {};
  return parseAppRegistryFile(JSON.parse(await readFile(path, "utf8")));
}

export async function writeRegistry(registry: AppRegistryFile, configDir?: string): Promise<void> {
  await writeJsonAtomic(registryPath(configDir), registry);
}

export async function upsertRegistryEntry(entry: AppRegistryEntry, configDir?: string): Promise<AppRegistryEntry> {
  const registry = await readRegistry(configDir);
  registry[entry.name] = entry;
  await writeRegistry(registry, configDir);
  return entry;
}

export async function removeRegistryEntry(alias: string, configDir?: string): Promise<AppRegistryEntry | null> {
  const registry = await readRegistry(configDir);
  const existing = registry[alias] || null;
  if (existing) {
    delete registry[alias];
    await writeRegistry(registry, configDir);
  }
  return existing;
}

export function registryPath(configDir?: string): string {
  return join(resolveArmorerConfigDir(configDir), "registry.json");
}
