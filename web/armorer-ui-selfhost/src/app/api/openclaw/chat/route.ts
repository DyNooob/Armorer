import { NextRequest } from "next/server";
import { chatPayload } from "@/lib/armorer-core";

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const prompt = String(body.prompt || "").trim();
  const sessionId = String(body.sessionId || body.session_id || "openclaw-web").trim();
  const payload = await chatPayload({
    prompt: prompt ? `[OpenClaw surface:${sessionId}] ${prompt}` : "",
    displayText: prompt,
    sessionId,
    surface: "openclaw",
  });
  return Response.json({
    ...payload,
    message: payload.message || "OpenClaw chat is served by the Armorer TypeScript harness until the native OpenClaw gateway is attached.",
  }, { status: payload.ok === false ? 400 : 200 });
}
