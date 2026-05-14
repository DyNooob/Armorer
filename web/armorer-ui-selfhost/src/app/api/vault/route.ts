import { vaultPayload } from "@/lib/armorer-core";

export async function GET() {
  return Response.json(await vaultPayload());
}
