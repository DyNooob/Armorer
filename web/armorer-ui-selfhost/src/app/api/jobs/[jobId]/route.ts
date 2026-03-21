import { proxyGet } from "@/lib/proxy";

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ jobId: string }> }
) {
  const { jobId } = await ctx.params;
  return proxyGet(null, `/api/jobs/${encodeURIComponent(jobId)}`);
}
