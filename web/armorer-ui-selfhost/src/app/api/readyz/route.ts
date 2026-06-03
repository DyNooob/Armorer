import { readyzPayload } from "@/lib/armorer-core";

export async function GET() {
  const payload = await readyzPayload();
  return Response.json(payload, { status: payload.ok ? 200 : 503 });
}
