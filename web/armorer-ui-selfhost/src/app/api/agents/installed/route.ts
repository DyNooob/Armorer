import { NextRequest, NextResponse } from "next/server";
import { proxyGet } from "@/lib/proxy";

function requestOrigin(req: NextRequest): string {
  const forwardedProto = req.headers.get("x-forwarded-proto");
  const forwardedHost = req.headers.get("x-forwarded-host");
  const host = forwardedHost || req.headers.get("host") || req.nextUrl.host;
  const proto = forwardedProto || req.nextUrl.protocol.replace(/:$/, "") || "http";
  return `${proto}://${host}`;
}

function rewriteDashboardUrl(origin: string, agentId: string, alias: string, value: string): string {
  const raw = String(value || "").trim();
  if (!raw) return raw;
  try {
    const parsed = new URL(raw);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
      return raw;
    }
    const originUrl = new URL(origin);
    if (["127.0.0.1", "localhost", "[::1]"].includes(originUrl.hostname)) {
      return raw;
    }
    const normalizedAgent = String(agentId || "").trim().toLowerCase();
    let nativePath = "";
    if (normalizedAgent === "openclaw") {
      nativePath = `/native/openclaw/${encodeURIComponent(alias)}/`;
    } else if (normalizedAgent === "influencerpy") {
      nativePath = `/native/influencerpy/${encodeURIComponent(alias)}/`;
    } else {
      return raw;
    }
    originUrl.pathname = nativePath;
    originUrl.search = parsed.search;
    originUrl.hash = parsed.hash;
    return originUrl.toString();
  } catch {
    return raw;
  }
}

export async function GET(req: NextRequest) {
  const upstream = await proxyGet(req, "/api/agents/installed");
  const body = await upstream.text();
  const contentType = upstream.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    return new NextResponse(body, {
      status: upstream.status,
      headers: { "content-type": contentType || "text/plain; charset=utf-8" },
    });
  }
  try {
    const payload = JSON.parse(body) as { agents?: Array<Record<string, unknown>> };
    const origin = requestOrigin(req);
    const agents = Array.isArray(payload.agents) ? payload.agents : [];
    for (const agent of agents) {
      const dashboardUrl = agent.dashboard_url;
      if (typeof dashboardUrl === "string" && dashboardUrl.trim()) {
        const alias = String(agent.alias || "openclaw").trim() || "openclaw";
        const agentId = String(agent.agent_id || "").trim();
        agent.dashboard_url = rewriteDashboardUrl(origin, agentId, alias, dashboardUrl);
      }
    }
    return NextResponse.json(payload, { status: upstream.status });
  } catch {
    return new NextResponse(body, {
      status: upstream.status,
      headers: { "content-type": contentType || "application/json; charset=utf-8" },
    });
  }
}
