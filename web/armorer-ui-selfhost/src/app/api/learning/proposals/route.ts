import { NextResponse } from "next/server";

import { createLearningProposalPayload, learningProposalsPayload } from "@/lib/armorer-core";
import { apiErrorPayload } from "@/lib/api-errors";

export async function GET(req: Request) {
  try {
    return NextResponse.json(await learningProposalsPayload(new URL(req.url).searchParams));
  } catch (error) {
    return NextResponse.json({ ...apiErrorPayload(error, "Learning proposals request failed."), proposals: [] }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    return NextResponse.json(await createLearningProposalPayload(await req.json().catch(() => ({}))));
  } catch (error) {
    return NextResponse.json(apiErrorPayload(error, "Create learning proposal failed."), { status: 500 });
  }
}
