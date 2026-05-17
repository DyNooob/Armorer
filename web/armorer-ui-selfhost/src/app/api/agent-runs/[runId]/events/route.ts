import { NextResponse } from "next/server";
import { agentRunEventsPayload } from "@/lib/armorer-core";

export async function GET(
  req: Request,
  ctx: { params: Promise<{ runId: string }> }
) {
  const { runId } = await ctx.params;
  const payload = await agentRunEventsPayload(runId, new URL(req.url).searchParams);
  return NextResponse.json(payload, { status: payload.ok === false ? 404 : 200 });
}
