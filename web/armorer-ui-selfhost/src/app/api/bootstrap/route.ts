import { NextResponse } from "next/server";

export async function GET() {
  const token = process.env.ARMORER_UI_API_TOKEN || process.env.ARMORER_UI_DEFAULT_TOKEN || "";
  return NextResponse.json({
    ok: true,
    configured: Boolean(String(token).trim()),
    defaultUiToken: token,
  });
}
