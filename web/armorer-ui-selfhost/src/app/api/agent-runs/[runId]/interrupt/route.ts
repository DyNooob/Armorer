import { NextResponse } from "next/server";

import { interruptAgentRunPayload } from "@/lib/armorer-core";
import { apiErrorPayload } from "@/lib/api-errors";

export async function POST(
  req: Request,
  ctx: { params: Promise<{ runId: string }> }
) {
  const { runId } = await ctx.params;
  try {
    const payload = await interruptAgentRunPayload(runId, await req.json().catch(() => ({})));
    return NextResponse.json(payload, { status: payload.ok === false ? 404 : 200 });
  } catch (error) {
    return NextResponse.json(apiErrorPayload(error, "Agent run interrupt failed."), { status: 500 });
  }
}
