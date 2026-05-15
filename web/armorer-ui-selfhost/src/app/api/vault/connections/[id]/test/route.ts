import { NextRequest } from "next/server";
import { vaultConnectionTestPayload } from "@/lib/armorer-core";

export async function POST(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const body = await req.json().catch(() => ({}));
  const payload = await vaultConnectionTestPayload(new URLSearchParams({ id }), body);
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}
