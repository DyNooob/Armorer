import { type NextRequest } from "next/server";

export async function POST(req: NextRequest) {
  return Response.json({
    ok: true,
    agent: req.nextUrl.searchParams.get("agent") || "openclaw",
    message: "Native UI approval is handled by the OpenClaw runtime; the TypeScript Armorer UI handles this route directly.",
  });
}
