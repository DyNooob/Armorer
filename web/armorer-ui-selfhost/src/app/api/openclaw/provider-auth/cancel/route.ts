import { NextRequest } from "next/server";
import { proxyPost } from "@/lib/proxy";

export async function POST(req: NextRequest) {
  const query = req.nextUrl.search || "";
  return proxyPost(req, `/api/openclaw/provider-auth/cancel${query}`);
}
