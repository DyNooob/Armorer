import { spawn } from "node:child_process";

export interface GuardInspection {
  sanitized_text: string;
  suspicious: boolean;
  reasons: string[];
  confidence: number;
  backend: "external_binary";
}

export interface GuardInspectOptions {
  binaryPath?: string;
  timeoutMs?: number;
  context?: Record<string, unknown>;
}

export class ArmorerGuardUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArmorerGuardUnavailable";
  }
}

export async function inspectWithExternalArmorerGuard(
  text: string,
  options: GuardInspectOptions = {}
): Promise<GuardInspection> {
  const binary = options.binaryPath || process.env.ARMORER_GUARD_BIN || "armorer-guard";
  const mode = options.context ? "inspect-json" : "inspect";
  const input = options.context ? JSON.stringify({ text, context: options.context }) : text;
  const result = await runGuard(binary, [mode], input, options.timeoutMs ?? 2000);
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(result);
  } catch (error) {
    throw new ArmorerGuardUnavailable("Armorer-Guard returned invalid JSON");
  }
  const rawReasons = Array.isArray(parsed.reasons) ? parsed.reasons : [];
  return {
    sanitized_text: String(parsed.sanitized_text ?? ""),
    suspicious: Boolean(parsed.suspicious),
    reasons: rawReasons.map((reason) => String(reason)).filter(Boolean).sort(),
    confidence: Number(parsed.confidence ?? 0),
    backend: "external_binary"
  };
}

function runGuard(binary: string, args: string[], input: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new ArmorerGuardUnavailable(`Armorer-Guard timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new ArmorerGuardUnavailable(`Armorer-Guard failed to start: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new ArmorerGuardUnavailable(stderr.trim() || stdout.trim() || `Armorer-Guard exited with ${code}`));
      }
    });
    child.stdin.end(input);
  });
}
