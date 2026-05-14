import { NextRequest } from "next/server";
import {
  vaultDeleteModelCredentialPayload,
  vaultModelCredentialPayload,
  vaultPayload,
} from "@/lib/armorer-core";

export async function GET() {
  return Response.json(await vaultPayload());
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const payload = await vaultModelCredentialPayload(body);
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}

export async function PATCH(req: NextRequest) {
  return POST(req);
}

export async function DELETE(req: NextRequest) {
  const payload = await vaultDeleteModelCredentialPayload(req.nextUrl.searchParams);
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}
