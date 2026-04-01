import { OpenClawSetupWorkspace } from "@/components/openclaw-setup-workspace";

export const dynamic = "force-dynamic";

export default async function InstalledAgentSetupPage({
  params,
}: {
  params: Promise<{ alias: string }>;
}) {
  const { alias } = await params;
  return <OpenClawSetupWorkspace alias={alias} />;
}
