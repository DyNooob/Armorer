import { NextRequest } from "next/server";
import { proxyGet, proxyPost } from "@/lib/proxy";

export async function GET() {
  return proxyGet(null, "/api/settings");
}

export async function POST(req: NextRequest) {
  return proxyPost(req, "/api/settings");
}
