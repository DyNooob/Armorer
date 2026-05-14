import { type NextRequest } from "next/server";
import { chatHistoryPayload } from "@/lib/armorer-core";

export async function GET(req: NextRequest) {
  const params = new URLSearchParams(req.nextUrl.searchParams);
  params.set("surface", "openclaw");
  return Response.json(await chatHistoryPayload(params));
}
