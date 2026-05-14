import { vaultTelegramPairPayload } from "@/lib/armorer-core";

export async function POST() {
  const payload = await vaultTelegramPairPayload();
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}
