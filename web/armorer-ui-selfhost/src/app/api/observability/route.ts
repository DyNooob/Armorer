import { observabilityPayload } from "@/lib/armorer-core";

export async function GET(req: Request) {
  return Response.json(await observabilityPayload(new URL(req.url).searchParams));
}
