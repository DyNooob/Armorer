import { NextRequest } from "next/server";
import { proxyPost } from "@/lib/proxy";

export async function POST(req: NextRequest) {
  return proxyPost(req, "/api/settings/telegram/commands/sync");
}
