import { NextResponse } from "next/server";

import { steerAgentRunPayload } from "@/lib/armorer-core";
import { apiErrorPayload } from "@/lib/api-errors";

export async function POST(
  req: Request,
  ctx: { params: Promise<{ runId: string }> }
) {
  const { runId } = await ctx.params;
  try {
    const payload = await steerAgentRunPayload(runId, await req.json().catch(() => ({})));
    return NextResponse.json(payload, { status: payload.ok === false ? 400 : 200 });
  } catch (error) {
    return NextResponse.json(apiErrorPayload(error, "Agent run steering failed."), { status: 500 });
  }
}
