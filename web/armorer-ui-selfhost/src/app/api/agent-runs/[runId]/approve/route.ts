import { NextRequest, NextResponse } from "next/server";

import { apiErrorPayload } from "@/lib/api-errors";
import { approveAgentRunPayload } from "@/lib/armorer-core";

export async function POST(req: NextRequest, context: { params: Promise<{ runId: string }> }) {
  const { runId } = await context.params;
  try {
    const payload = await approveAgentRunPayload(runId, await req.json().catch(() => ({})));
    return NextResponse.json(payload, { status: payload.ok === false ? 400 : 200 });
  } catch (error) {
    return NextResponse.json(apiErrorPayload(error, "Agent run approval failed."), { status: 500 });
  }
}
