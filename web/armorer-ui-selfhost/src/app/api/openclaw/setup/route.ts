import { NextRequest } from "next/server";
import { applyOpenclawSetupPayload, openclawSetupPayload } from "@/lib/armorer-core";

export async function GET(req: NextRequest) {
  const payload = await openclawSetupPayload(req.nextUrl.searchParams);
  return Response.json(payload, { status: payload.ok === false ? 404 : 200 });
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const payload = await applyOpenclawSetupPayload(req.nextUrl.searchParams, body);
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}
