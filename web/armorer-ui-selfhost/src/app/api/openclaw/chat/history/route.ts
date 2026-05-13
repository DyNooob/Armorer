import { type NextRequest } from "next/server";

export async function GET(req: NextRequest) {
  return Response.json({
    ok: true,
    session_id: req.nextUrl.searchParams.get("sessionId") || req.nextUrl.searchParams.get("session_id") || "openclaw-web",
    messages: [],
  });
}
