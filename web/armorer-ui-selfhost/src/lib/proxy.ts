import { NextRequest, NextResponse } from "next/server";

const UI_TOKEN_HEADER = "X-ARMORER-UI-TOKEN";

function serverUiToken(): string {
  return String(process.env.ARMORER_UI_API_TOKEN || process.env.ARMORER_UI_DEFAULT_TOKEN || "").trim();
}

function candidateApiBases(): string[] {
  const raw = [
    process.env.ARMORER_API_BASE || "",
    "http://127.0.0.1:8788",
    "http://host.docker.internal:8788",
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of raw) {
    const normalized = String(value || "").trim().replace(/\/+$/, "");
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function buildUpstreamUrl(base: string, path: string): string {
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

const API_TIMEOUT_MS = 90000;

async function proxyUpstream(
  path: string,
  init?: RequestInit,
): Promise<NextResponse> {
  let lastError = "Could not reach Armorer UI API.";
  for (const base of candidateApiBases()) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
    try {
      const upstream = await fetch(buildUpstreamUrl(base, path), {
        cache: "no-store",
        ...init,
        signal: controller.signal,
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
      lastError =
        error instanceof Error ? error.message : "Could not reach Armorer UI API.";
    } finally {
      clearTimeout(timeout);
    }
  }
  return NextResponse.json(
    {
      ok: false,
      message: lastError,
    },
    { status: 502 },
  );
}

export async function proxyGet(
  req: NextRequest | Request | null,
  path: string,
): Promise<NextResponse> {
  const headers: Record<string, string> = {};
  const uiToken = serverUiToken() || req?.headers.get(UI_TOKEN_HEADER);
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
  const uiToken = serverUiToken() || req.headers.get(UI_TOKEN_HEADER);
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
