import fs from "node:fs";
import path from "node:path";

export const ONECLI_CERT_CONTAINER_PATHS = ["/tmp/onecli-gateway-ca.pem", "/tmp/onecli-combined-ca.pem"] as const;

export type OneCliCertContainerPath = (typeof ONECLI_CERT_CONTAINER_PATHS)[number];

export type OneCliCertVolumeSpec = {
  hostPath: string;
  containerPath: OneCliCertContainerPath;
  mode: string;
};

export type RelocateOneCliCertMountsOptions = {
  dataDir: string;
  logger?: {
    info(message: string, details?: Record<string, unknown>): void;
  };
};

export function parseOneCliCertVolumeSpec(spec: string): OneCliCertVolumeSpec | null {
  for (const containerPath of ONECLI_CERT_CONTAINER_PATHS) {
    const marker = ":" + containerPath;
    const index = spec.lastIndexOf(marker);
    if (index <= 0) continue;
    const suffix = spec.slice(index + marker.length);
    if (suffix && !suffix.startsWith(":")) continue;
    return {
      hostPath: spec.slice(0, index),
      containerPath,
      mode: suffix.startsWith(":") ? suffix.slice(1) : ""
    };
  }
  return null;
}

export function relocateOneCliCertMounts(args: string[], options: RelocateOneCliCertMountsOptions): string[] {
  const certDir = path.join(options.dataDir, "runtime", "onecli-certs");
  const relocated: string[] = [];

  for (let index = 0; index < args.length - 1; index++) {
    if (args[index] !== "-v" && args[index] !== "--volume") continue;
    const parsed = parseOneCliCertVolumeSpec(args[index + 1]);
    if (!parsed) continue;

    let stat: fs.Stats;
    try {
      stat = fs.statSync(parsed.hostPath);
    } catch (err) {
      throw new Error(
        "OneCLI CA mount source is missing for " +
          parsed.containerPath +
          ": " +
          (err instanceof Error ? err.message : String(err))
      );
    }
    if (!stat.isFile() || stat.size <= 0) {
      throw new Error(
        "OneCLI CA mount source for " +
          parsed.containerPath +
          " must be a non-empty file, got " +
          (stat.isDirectory() ? "directory" : "non-file")
      );
    }

    fs.mkdirSync(certDir, { recursive: true });
    const target = path.join(certDir, path.basename(parsed.containerPath));
    if (path.resolve(parsed.hostPath) !== path.resolve(target)) {
      fs.copyFileSync(parsed.hostPath, target);
      fs.chmodSync(target, 0o644);
    }
    const mode = parsed.mode ? ":" + parsed.mode : "";
    args[index + 1] = target + ":" + parsed.containerPath + mode;
    relocated.push(parsed.containerPath);
  }

  if (relocated.length > 0) {
    options.logger?.info("Relocated OneCLI cert mounts", { count: relocated.length, targets: relocated, certDir });
  }

  return relocated;
}
