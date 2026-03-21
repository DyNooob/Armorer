import { proxyGet } from "@/lib/proxy";

export async function GET() {
  return proxyGet(null, "/api/agents/supported");
}
