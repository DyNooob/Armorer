import { NextRequest, NextResponse } from "next/server";

const API_BASE = (process.env.ARMORER_API_BASE || "http://127.0.0.1:8788").replace(/\/+$/, "");
const UI_TOKEN_HEADER = "X-ARMORER-UI-TOKEN";

function buildUpstreamUrl(path: string): string {
  return `${API_BASE}${path.startsWith("/") ? path : `/${path}`}`;
}

async function proxyUpstream(
  path: string,
  init?: RequestInit,
): Promise<NextResponse> {
  try {
    const upstream = await fetch(buildUpstreamUrl(path), {
      cache: "no-store",
      ...init,
    });
    const body = await upstream.text();
    const contentType = upstream.headers.get("content-type") || "application/json; charset=utf-8";
    return new NextResponse(body, {
      status: upstream.status,
      headers: {
        "content-type": contentType,
      },
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Could not reach Armorer UI API.";
    return NextResponse.json(
      {
        ok: false,
        message,
      },
      { status: 502 },
    );
  }
}

export async function proxyGet(
  req: NextRequest | Request | null,
  path: string,
): Promise<NextResponse> {
  const headers: Record<string, string> = {};
  const uiToken = req?.headers.get(UI_TOKEN_HEADER);
  if (uiToken) {
    headers[UI_TOKEN_HEADER] = uiToken;
  }

  return proxyUpstream(path, {
    method: "GET",
    headers,
  });
}

export async function proxyPost(
  req: NextRequest,
  path: string,
): Promise<NextResponse> {
  const headers: Record<string, string> = {};
  const contentType = req.headers.get("content-type");
  const uiToken = req.headers.get(UI_TOKEN_HEADER);
  if (contentType) {
    headers["content-type"] = contentType;
  }
  if (uiToken) {
    headers[UI_TOKEN_HEADER] = uiToken;
  }

  return proxyUpstream(path, {
    method: "POST",
    headers,
    body: await req.text(),
  });
}
