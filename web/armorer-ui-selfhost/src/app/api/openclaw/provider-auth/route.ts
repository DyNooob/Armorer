import { NextRequest } from "next/server";
import { proxyGet } from "@/lib/proxy";

export async function GET(req: NextRequest) {
  const query = req.nextUrl.search || "";
  return proxyGet(req, `/api/openclaw/provider-auth${query}`);
}
