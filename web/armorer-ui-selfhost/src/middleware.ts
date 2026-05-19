import { NextRequest, NextResponse } from "next/server";

const UI_TOKEN_HEADER = "x-armorer-ui-token";

const PUBLIC_API_PATHS = new Set([
  "/api/bootstrap",
  "/api/vault/connections/oauth/callback",
]);

export function middleware(req: NextRequest) {
  const pathname = req.nextUrl.pathname;
  if (!pathname.startsWith("/api/") || PUBLIC_API_PATHS.has(pathname)) {
    return NextResponse.next();
  }

  const expected = configuredUiToken();
  if (!expected) return NextResponse.next();

  const supplied = req.headers.get(UI_TOKEN_HEADER) || "";
  if (constantTimeEqual(supplied, expected)) return NextResponse.next();

  return NextResponse.json(
    { ok: false, message: "Invalid API token.", detail: "Invalid API token." },
    { status: 401 },
  );
}

export const config = {
  matcher: "/api/:path*",
};

function configuredUiToken(): string {
  return String(process.env.ARMORER_UI_API_TOKEN || process.env.ARMORER_UI_DEFAULT_TOKEN || "").trim();
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = new TextEncoder().encode(String(left || ""));
  const b = new TextEncoder().encode(String(right || ""));
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    diff |= (a[index] || 0) ^ (b[index] || 0);
  }
  return diff === 0;
}
