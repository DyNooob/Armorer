import { channelSyncPayload } from "@/lib/armorer-core";

export async function POST() {
  try {
    const payload = await channelSyncPayload();
    return Response.json(payload, { status: payload.sync?.ok === false ? 400 : 200 });
  } catch (error) {
    return Response.json(
      { ok: false, message: error instanceof Error ? error.message : "Could not sync channel pairings." },
      { status: 500 }
    );
  }
}
