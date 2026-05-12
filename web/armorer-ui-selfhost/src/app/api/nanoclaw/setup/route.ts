import { NextRequest } from "next/server";
import { proxyGet, proxyPost } from "@/lib/proxy";

export async function GET(req: NextRequest) {
  const query = req.nextUrl.search || "";
  return proxyGet(req, `/api/nanoclaw/setup${query}`);
}

export async function POST(req: NextRequest) {
  const query = req.nextUrl.search || "";
  return proxyPost(req, `/api/nanoclaw/setup${query}`);
}
