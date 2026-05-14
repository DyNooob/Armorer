import { NextRequest } from "next/server";
import { vaultChannelsPayload, vaultPayload } from "@/lib/armorer-core";

export async function GET() {
  return Response.json(await vaultPayload());
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const payload = await vaultChannelsPayload(body);
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}

export async function PATCH(req: NextRequest) {
  return POST(req);
}
