import { healthzPayload } from "@/lib/armorer-core";

export async function GET() {
  const payload = await healthzPayload();
  return Response.json(payload, { status: payload.ok ? 200 : 503 });
}
