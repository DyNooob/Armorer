import { NextRequest } from "next/server";
import { loginOneCliSettingsPayload, oneCliSettingsPayload } from "@/lib/armorer-core";

export async function GET() {
  return Response.json(await oneCliSettingsPayload());
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const payload = await loginOneCliSettingsPayload(body);
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}
