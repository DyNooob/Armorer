import { NextResponse } from "next/server";

import { dismissLearningProposalPayload } from "@/lib/armorer-core";
import { apiErrorPayload } from "@/lib/api-errors";

export async function POST(
  _req: Request,
  ctx: { params: Promise<{ id: string }> }
) {
  const { id } = await ctx.params;
  try {
    const payload = await dismissLearningProposalPayload(id);
    return NextResponse.json(payload, { status: payload.ok === false ? 404 : 200 });
  } catch (error) {
    return NextResponse.json(apiErrorPayload(error, "Dismiss learning proposal failed."), { status: 500 });
  }
}
