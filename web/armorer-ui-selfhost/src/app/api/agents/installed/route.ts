import { NextRequest, NextResponse } from "next/server";
import { installedAgentsPayload } from "@/lib/armorer-core";

function requestOrigin(req: NextRequest): string {
  const forwardedProto = req.headers.get("x-forwarded-proto");
  const forwardedHost = req.headers.get("x-forwarded-host");
  const host = forwardedHost || req.headers.get("host") || req.nextUrl.host;
  const proto = forwardedProto || req.nextUrl.protocol.replace(/:$/, "") || "http";
  return `${proto}://${host}`;
}

export async function GET(req: NextRequest) {
  return NextResponse.json(await installedAgentsPayload(requestOrigin(req)));
}
