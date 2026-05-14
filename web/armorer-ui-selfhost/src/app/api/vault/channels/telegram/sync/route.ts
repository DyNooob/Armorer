import { channelSyncPayload } from "@/lib/armorer-core";

export async function POST() {
  const payload = await channelSyncPayload();
  return Response.json(payload, { status: payload.sync?.ok === false ? 400 : 200 });
}
