import { NextResponse } from "next/server";
import { supportedAgentsPayload } from "@/lib/armorer-core";

export async function GET() {
  return NextResponse.json(await supportedAgentsPayload());
}
