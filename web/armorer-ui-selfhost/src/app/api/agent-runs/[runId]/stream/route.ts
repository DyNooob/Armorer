import { isTerminalAgentRunStatus } from "@armorer/shared";

import { agentRunEventsPayload } from "@/lib/armorer-core";
import { apiErrorPayload } from "@/lib/api-errors";

export const runtime = "nodejs";

export async function GET(
  req: Request,
  ctx: { params: Promise<{ runId: string }> }
) {
  const { runId } = await ctx.params;
  const encoder = new TextEncoder();
  let lastId = Number(new URL(req.url).searchParams.get("after") || 0);

  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      const onAbort = () => {
        closed = true;
      };
      req.signal.addEventListener("abort", onAbort);

      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\n`));
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
        } catch {
          closed = true;
        }
      };

      try {
        while (!closed) {
          const params = new URLSearchParams({ after: String(lastId), limit: "100" });
          const payload = await agentRunEventsPayload(runId, params);
          if (closed) break;
          if (payload.ok === false) {
            send("error", payload);
            break;
          }
          for (const event of payload.events || []) {
            if (closed) break;
            lastId = Math.max(lastId, Number(event.id || 0));
            send("event", event);
          }
          if (closed) break;
          const status = String(payload.status || "").toLowerCase();
          if (payload.terminal || isTerminalAgentRunStatus(status)) {
            send("done", { run_id: runId, status });
            break;
          }
          await sleep(900, req.signal);
        }
      } catch (error) {
        send("error", apiErrorPayload(error, "Agent run stream failed."));
      } finally {
        req.signal.removeEventListener("abort", onAbort);
        closeController(controller);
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

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    signal?.addEventListener("abort", onAbort);
  });
}

function closeController(controller: ReadableStreamDefaultController): void {
  try {
    controller.close();
  } catch {
    // The client may have disconnected after the last enqueue.
  }
}
