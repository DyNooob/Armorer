import { NextResponse } from "next/server";
import { statusPayload } from "@/lib/armorer-core";

export async function GET() {
  return NextResponse.json(await statusPayload());
}
