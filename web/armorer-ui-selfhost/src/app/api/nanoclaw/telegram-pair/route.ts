import { type NextRequest } from "next/server";
import { nanoclawTelegramPairPayload } from "@/lib/armorer-core";

export async function POST(req: NextRequest) {
  const payload = await nanoclawTelegramPairPayload(req.nextUrl.searchParams);
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}
