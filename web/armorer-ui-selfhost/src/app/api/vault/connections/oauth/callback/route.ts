import { NextRequest, NextResponse } from "next/server";
import { vaultConnectionOAuthCallbackPayload } from "@/lib/armorer-core";

export async function GET(req: NextRequest) {
  const payload = await vaultConnectionOAuthCallbackPayload(req.nextUrl.searchParams);
  const url = new URL("/connections", req.url);
  url.searchParams.set("tab", "connected");
  url.searchParams.set("connection", payload.ok === false ? "error" : "success");
  if (payload.ok === false && payload.message) url.searchParams.set("message", String(payload.message));
  return NextResponse.redirect(url);
}
