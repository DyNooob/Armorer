import { NextResponse } from "next/server";
import { agentRunEventsPayload } from "@/lib/armorer-core";
import { apiErrorPayload } from "@/lib/api-errors";

export async function GET(
  req: Request,
  ctx: { params: Promise<{ runId: string }> }
) {
  const { runId } = await ctx.params;
  try {
    const payload = await agentRunEventsPayload(runId, new URL(req.url).searchParams);
    return NextResponse.json(payload, { status: payload.ok === false ? 404 : 200 });
  } catch (error) {
    return NextResponse.json({ ...apiErrorPayload(error, "Agent run events request failed."), events: [] }, { status: 500 });
  }
}
