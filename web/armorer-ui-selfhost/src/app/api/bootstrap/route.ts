import { NextResponse } from "next/server";

export async function GET() {
  return NextResponse.json({
    ok: true,
    defaultUiToken: process.env.ARMORER_UI_DEFAULT_TOKEN || "",
  });
}
