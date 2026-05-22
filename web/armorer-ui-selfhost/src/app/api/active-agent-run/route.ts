import { NextResponse } from "next/server";

import { activeAgentRunForSessionPayload } from "@/lib/armorer-core";
import { apiErrorPayload } from "@/lib/api-errors";

export async function GET(req: Request) {
  try {
    const payload = await activeAgentRunForSessionPayload(new URL(req.url).searchParams);
    return NextResponse.json(payload, { status: payload.ok === false ? 400 : 200 });
  } catch (error) {
    return NextResponse.json(apiErrorPayload(error, "Active agent run lookup failed."), { status: 500 });
  }
}
