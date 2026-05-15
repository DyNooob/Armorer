import { NextRequest } from "next/server";
import {
  vaultConnectionOAuthClientPayload,
  vaultDeleteConnectionOAuthClientPayload,
  vaultPayload,
} from "@/lib/armorer-core";

export async function GET() {
  return Response.json(await vaultPayload());
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const payload = await vaultConnectionOAuthClientPayload(body);
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}

export async function PATCH(req: NextRequest) {
  return POST(req);
}

export async function DELETE(req: NextRequest) {
  const payload = await vaultDeleteConnectionOAuthClientPayload(req.nextUrl.searchParams);
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}
