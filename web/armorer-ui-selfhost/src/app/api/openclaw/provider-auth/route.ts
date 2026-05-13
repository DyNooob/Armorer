import { NextRequest } from "next/server";
import { openclawProviderAuthPayload } from "@/lib/armorer-core";

export async function GET(req: NextRequest) {
  const payload = await openclawProviderAuthPayload(req.nextUrl.searchParams);
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}
