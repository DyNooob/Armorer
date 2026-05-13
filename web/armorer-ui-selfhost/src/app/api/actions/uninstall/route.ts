import { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { actionPayload } from "@/lib/armorer-core";

export async function POST(req: NextRequest) {
  const payload = await actionPayload("uninstall", await req.json().catch(() => ({})));
  return NextResponse.json(payload, { status: payload.ok === false ? 400 : 200 });
}
