import { NextRequest } from "next/server";
import { chatHistoryPayload, deleteChatHistoryPayload, renameChatHistoryPayload, saveChatHistoryPayload } from "@/lib/armorer-core";

export async function GET(req: NextRequest) {
  return Response.json(await chatHistoryPayload(req.nextUrl.searchParams));
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const payload = await saveChatHistoryPayload(body);
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}

export async function PATCH(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const payload = await renameChatHistoryPayload(body);
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}

export async function DELETE(req: NextRequest) {
  const payload = await deleteChatHistoryPayload(req.nextUrl.searchParams);
  return Response.json(payload, { status: payload.ok === false ? 400 : 200 });
}
