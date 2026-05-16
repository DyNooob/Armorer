import { NextRequest } from "next/server";
import { vaultConnectionTokenPayload } from "@/lib/armorer-core";

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const payload = await vaultConnectionTokenPayload(body);
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}

export async function PATCH(req: NextRequest) {
  return POST(req);
}
