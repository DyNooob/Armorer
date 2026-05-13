import { runtimeEventsPayload } from "@/lib/armorer-core";

export async function GET(req: Request) {
  return Response.json(await runtimeEventsPayload(new URL(req.url).searchParams));
}
