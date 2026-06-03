import { getRecoveryOrchestrator, recoveryEventsForRun } from "@armorer/core";

import { coreStorage } from "@/lib/armorer-core";
import { apiErrorPayload } from "@/lib/api-errors";

export const runtime = "nodejs";

const IDLE_TIMEOUT_MS = 120000;

export async function GET(req: Request) {
  const runId = String(new URL(req.url).searchParams.get("runId") || "").trim();
  if (!runId) return new Response("Missing runId.", { status: 400 });
  const storage = coreStorage();
  const orchestrator = getRecoveryOrchestrator({ storage });
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\n`));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
        } catch {
          closed = true;
        }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        unsubscribe();
        req.signal.removeEventListener("abort", close);
        try {
          controller.close();
        } catch {
          // Client already disconnected.
        }
      };
      const unsubscribe = orchestrator.subscribe(runId, (event) => {
        send("event", event);
        if (isTerminalRecoveryEvent(event)) {
          send("done", { run_id: runId, status: event.status, phase: event.phase });
          close();
        }
      });
      req.signal.addEventListener("abort", close);
      try {
        const initial = await recoveryEventsForRun(runId, storage.paths.configDir);
        for (const event of initial) {
          send("event", event);
          if (isTerminalRecoveryEvent(event)) {
            send("done", { run_id: runId, status: event.status, phase: event.phase });
            close();
            return;
          }
        }
        setTimeout(() => {
          if (!closed) {
            send("done", { run_id: runId, status: "idle" });
            close();
          }
        }, IDLE_TIMEOUT_MS);
      } catch (error) {
        send("error", apiErrorPayload(error, "Recovery stream failed."));
        close();
      }
    }
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    },
  });
}

function isTerminalRecoveryEvent(event: { phase?: string; status?: string }): boolean {
  return ["succeeded", "failed", "skipped", "escalated"].includes(String(event.phase || "").toLowerCase())
    || ["success", "failed", "skipped", "escalated"].includes(String(event.status || "").toLowerCase());
}
