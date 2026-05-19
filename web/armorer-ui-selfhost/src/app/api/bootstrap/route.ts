import { NextResponse } from "next/server";

export async function GET() {
  const token = process.env.ARMORER_UI_API_TOKEN || process.env.ARMORER_UI_DEFAULT_TOKEN || "";
  const normalized = String(token || "").trim();
  return NextResponse.json({
    ok: true,
    configured: Boolean(normalized),
  });
}
