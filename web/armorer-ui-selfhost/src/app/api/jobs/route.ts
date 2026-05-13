import { NextResponse } from "next/server";
import { jobsPayload } from "@/lib/armorer-core";

export async function GET() {
  return NextResponse.json(await jobsPayload());
}
