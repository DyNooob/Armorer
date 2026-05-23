import type { ArmorerConfigStoreOptions } from "./config.js";
import { armorerChannelsSummary, syncArmorerChannelPairings } from "./channels.js";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveArmorerConfigDir } from "./storage.js";

type RuntimeState = {
  started: boolean;
  timer: ReturnType<typeof setInterval> | null;
  lastRunAt: number;
  lastMessage: string;
  lastError: string;
  owner: boolean;
  running: boolean;
};

type RuntimeLease = {
  pid: number;
  acquired_at: string;
  expires_at: string;
};

const RUNTIME_KEY = Symbol.for("armorer.channelRuntime");
const RUNTIME_LOCK_FILE = "channel-runtime.lock.json";

function runtimeState(): RuntimeState {
  const globalValue = globalThis as typeof globalThis & { [RUNTIME_KEY]?: RuntimeState };
  if (!globalValue[RUNTIME_KEY]) {
    globalValue[RUNTIME_KEY] = {
      started: false,
      timer: null,
      lastRunAt: 0,
      lastMessage: "",
      lastError: "",
      owner: false,
      running: false
    };
  }
  return globalValue[RUNTIME_KEY];
}

export function ensureArmorerChannelRuntime(options: ArmorerConfigStoreOptions = {}): RuntimeState {
  const state = runtimeState();
  if (state.started) return state;
  state.started = true;
  state.timer = setInterval(() => {
    void runChannelRuntimeTick(options);
  }, Number(process.env.ARMORER_CHANNEL_RUNTIME_INTERVAL_MS || 2000));
  state.timer.unref?.();
  void runChannelRuntimeTick(options);
  return state;
}

export async function runChannelRuntimeTick(options: ArmorerConfigStoreOptions = {}): Promise<RuntimeState> {
  const state = runtimeState();
  if (state.running) return state;
  state.running = true;
  try {
    const summary = await armorerChannelsSummary(options);
    const telegram = Array.isArray(summary.catalog)
      ? summary.catalog.find((entry) => entry && typeof entry === "object" && (entry as { key?: unknown }).key === "telegram")
      : null;
    const telegramEnabled = Boolean(telegram && (telegram as { enabled?: unknown; configured?: unknown }).enabled && (telegram as { configured?: unknown }).configured);
    if (telegramEnabled) {
      const lease = await acquireRuntimeLease(options);
      state.owner = lease.acquired;
      if (!lease.acquired) {
        state.lastMessage = "Another Armorer channel runtime is polling live adapters.";
        state.lastError = "";
      } else {
        try {
          const result = await syncArmorerChannelPairings(options);
          state.lastMessage = String(result.message || "");
          state.lastError = Array.isArray(result.errors) && result.errors.length ? String(result.errors.join(" ")) : "";
        } finally {
          await lease.release();
          state.owner = false;
        }
      }
    } else {
      state.lastMessage = "No live channel adapters are configured.";
      state.lastError = "";
      state.owner = false;
    }
    state.lastRunAt = Date.now();
  } catch (error) {
    state.lastError = error instanceof Error ? error.message : String(error);
  } finally {
    state.running = false;
  }
  return state;
}

export function armorerChannelRuntimeStatus(): Record<string, unknown> {
  const state = runtimeState();
  return {
    started: state.started,
    interval_ms: Number(process.env.ARMORER_CHANNEL_RUNTIME_INTERVAL_MS || 2000),
    live_adapters: ["telegram"],
    owner: state.owner,
    last_run_at: state.lastRunAt,
    last_message: state.lastMessage,
    last_error: state.lastError
  };
}

async function acquireRuntimeLease(options: ArmorerConfigStoreOptions): Promise<{ acquired: boolean; release: () => Promise<void> }> {
  const lockPath = join(resolveArmorerConfigDir(options.configDir), RUNTIME_LOCK_FILE);
  await mkdir(dirname(lockPath), { recursive: true });
  const ttlMs = Math.max(Number(process.env.ARMORER_CHANNEL_RUNTIME_LEASE_MS || 10000), 3000);
  const now = Date.now();
  const lease: RuntimeLease = {
    pid: process.pid,
    acquired_at: new Date(now).toISOString(),
    expires_at: new Date(now + ttlMs).toISOString()
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(lockPath, `${JSON.stringify(lease, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
      return {
        acquired: true,
        release: async () => {
          await rm(lockPath, { force: true });
        }
      };
    } catch (error) {
      const code = typeof error === "object" && error && "code" in error ? String((error as { code?: unknown }).code) : "";
      if (code !== "EEXIST") throw error;
      if (!(await isLeaseStale(lockPath, now))) return { acquired: false, release: async () => undefined };
      await rm(lockPath, { force: true }).catch(() => undefined);
    }
  }
  return { acquired: false, release: async () => undefined };
}

async function isLeaseStale(lockPath: string, now: number): Promise<boolean> {
  try {
    const parsed = JSON.parse(await readFile(lockPath, "utf8")) as Partial<RuntimeLease>;
    const expiresAt = Date.parse(String(parsed.expires_at || ""));
    if (Number.isFinite(expiresAt) && expiresAt > now && processAppearsAlive(Number(parsed.pid || 0))) return false;
    return true;
  } catch {
    return true;
  }
}

function processAppearsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
