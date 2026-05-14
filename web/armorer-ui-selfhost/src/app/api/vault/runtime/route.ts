import { vaultRuntimePayload } from "@/lib/armorer-core";

export async function GET() {
  return Response.json(await vaultRuntimePayload());
}
