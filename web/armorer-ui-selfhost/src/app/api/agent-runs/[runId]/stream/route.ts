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
  let closed = false;

  req.signal.addEventListener("abort", () => {
    closed = true;
  });

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        controller.enqueue(encoder.encode(`event: ${event}\n`));
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
      };

      try {
        while (!closed) {
          const params = new URLSearchParams({ after: String(lastId), limit: "100" });
          const payload = await agentRunEventsPayload(runId, params);
          if (payload.ok === false) {
            send("error", payload);
            break;
          }
          for (const event of payload.events || []) {
            lastId = Math.max(lastId, Number(event.id || 0));
            send("event", event);
          }
          const status = String(payload.status || "").toLowerCase();
          if (["completed", "failed", "cancelled", "waiting_input"].includes(status)) {
            send("done", { run_id: runId, status });
            break;
          }
          await sleep(900);
        }
      } catch (error) {
        send("error", apiErrorPayload(error, "Agent run stream failed."));
      }
      controller.close();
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
