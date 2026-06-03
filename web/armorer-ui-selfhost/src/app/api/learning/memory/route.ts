import { NextResponse } from "next/server";

import { relevantMemoryPayload } from "@/lib/armorer-core";
import { apiErrorPayload } from "@/lib/api-errors";

export async function GET(req: Request) {
  try {
    return NextResponse.json(await relevantMemoryPayload(new URL(req.url).searchParams));
  } catch (error) {
    return NextResponse.json({ ...apiErrorPayload(error, "Memory search failed."), memories: [] }, { status: 500 });
  }
}
