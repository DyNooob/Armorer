import { NextResponse } from "next/server";

import { relevantSkillsPayload } from "@/lib/armorer-core";
import { apiErrorPayload } from "@/lib/api-errors";

export async function GET(req: Request) {
  try {
    return NextResponse.json(await relevantSkillsPayload(new URL(req.url).searchParams));
  } catch (error) {
    return NextResponse.json({ ...apiErrorPayload(error, "Skill load failed."), skills: [] }, { status: 500 });
  }
}
