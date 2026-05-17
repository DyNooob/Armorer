import { NextRequest } from "next/server";
import {
  vaultConnectionGrantPayload,
  vaultDeleteConnectionGrantPayload,
} from "@/lib/armorer-core";

export async function POST(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const body = await req.json().catch(() => ({}));
  const payload = await vaultConnectionGrantPayload({ ...body, connection_id: body.connection_id || id });
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}

export async function DELETE(req: NextRequest) {
  const payload = await vaultDeleteConnectionGrantPayload(req.nextUrl.searchParams);
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}
