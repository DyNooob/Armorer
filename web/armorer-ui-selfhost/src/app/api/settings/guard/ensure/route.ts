import { guardEnsurePayload } from "@/lib/armorer-core";

export async function POST() {
  const payload = await guardEnsurePayload();
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}
