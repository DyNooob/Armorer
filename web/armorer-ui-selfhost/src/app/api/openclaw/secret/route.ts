import { NextRequest } from "next/server";
import { openclawSecretPayload } from "@/lib/armorer-core";

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const payload = await openclawSecretPayload(req.nextUrl.searchParams, body);
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}
