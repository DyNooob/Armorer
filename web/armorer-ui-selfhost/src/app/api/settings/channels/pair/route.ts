import { NextRequest } from "next/server";
import { channelPairPayload } from "@/lib/armorer-core";

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  try {
    const payload = await channelPairPayload(body);
    return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
  } catch (error) {
    return Response.json(
      { ok: false, message: error instanceof Error ? error.message : "Could not start channel pairing." },
      { status: 500 }
    );
  }
}
