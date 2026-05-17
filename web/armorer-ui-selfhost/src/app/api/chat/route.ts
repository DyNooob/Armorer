import { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { chatPayload } from "@/lib/armorer-core";
import { apiErrorPayload } from "@/lib/api-errors";

export async function POST(req: NextRequest) {
  try {
    const payload = await chatPayload(await req.json().catch(() => ({})));
    return NextResponse.json(payload, { status: payload.ok === false ? 400 : 200 });
  } catch (error) {
    return NextResponse.json(apiErrorPayload(error, "Chat request failed."), { status: 500 });
  }
}
