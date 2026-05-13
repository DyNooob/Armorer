import { NextResponse } from "next/server";
import { alertsPayload } from "@/lib/armorer-core";

export async function GET() {
  return NextResponse.json(await alertsPayload());
}
