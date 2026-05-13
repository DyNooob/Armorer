import { NextRequest } from "next/server";
import { settingsModelsPayload } from "@/lib/armorer-core";

export async function GET(req: NextRequest) {
  return Response.json(await settingsModelsPayload(req.nextUrl.searchParams));
}
