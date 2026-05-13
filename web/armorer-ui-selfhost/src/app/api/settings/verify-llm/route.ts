import { NextRequest } from "next/server";
import { verifyLlmPayload } from "@/lib/armorer-core";

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const payload = await verifyLlmPayload(body);
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}
