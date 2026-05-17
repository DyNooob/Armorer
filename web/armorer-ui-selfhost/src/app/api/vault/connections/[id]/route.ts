import { NextRequest } from "next/server";
import { vaultDeleteConnectionPayload, vaultPayload } from "@/lib/armorer-core";

export async function GET() {
  return Response.json(await vaultPayload());
}

export async function DELETE(_req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const payload = await vaultDeleteConnectionPayload(new URLSearchParams({ id }));
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}
