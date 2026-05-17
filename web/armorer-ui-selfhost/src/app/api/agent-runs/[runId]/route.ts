import { NextResponse } from "next/server";
import { agentRunPayload } from "@/lib/armorer-core";

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ runId: string }> }
) {
  const { runId } = await ctx.params;
  const payload = await agentRunPayload(runId);
  if (!payload) return NextResponse.json({ ok: false, message: "Agent run not found." }, { status: 404 });
  return NextResponse.json(payload);
}
