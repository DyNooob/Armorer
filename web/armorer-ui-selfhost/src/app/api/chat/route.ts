import { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { chatPayload } from "@/lib/armorer-core";

export async function POST(req: NextRequest) {
  const payload = await chatPayload(await req.json().catch(() => ({})));
  return NextResponse.json(payload, { status: payload.ok === false ? 400 : 200 });
}
