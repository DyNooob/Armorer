import { observabilitySyncPayload } from "@/lib/armorer-core";

export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  return Response.json(await observabilitySyncPayload(body));
}
