import { NextResponse } from "next/server";
import { jobPayload } from "@/lib/armorer-core";

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ jobId: string }> }
) {
  const { jobId } = await ctx.params;
  const payload = await jobPayload(jobId);
  if (!payload) return NextResponse.json({ ok: false, message: "Job not found." }, { status: 404 });
  return NextResponse.json(payload);
}
