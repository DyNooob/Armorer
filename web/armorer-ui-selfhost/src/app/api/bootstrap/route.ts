import { createHash } from "node:crypto";
import { NextResponse } from "next/server";

export async function GET() {
  const token = process.env.ARMORER_UI_API_TOKEN || process.env.ARMORER_UI_DEFAULT_TOKEN || "";
  const normalized = String(token || "").trim();
  const response = NextResponse.json({
    ok: true,
    configured: Boolean(normalized),
    session: Boolean(normalized),
  });
  if (normalized) {
    response.cookies.set("armorer_ui_session", createHash("sha256").update(normalized).digest("hex"), {
      httpOnly: true,
      sameSite: "lax",
      secure: false,
      path: "/",
      maxAge: 60 * 60 * 12,
    });
  }
  return response;
}
