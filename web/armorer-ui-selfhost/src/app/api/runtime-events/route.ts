import { proxyGet } from "@/lib/proxy";

export async function GET(req: Request) {
  const query = new URL(req.url).search;
  return proxyGet(req, `/api/runtime-events${query}`);
}
