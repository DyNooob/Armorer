import { AgentSetupWorkspace } from "@/components/agent-setup-workspace";

export const dynamic = "force-dynamic";

export default async function InstalledAgentSetupPage({
  params,
}: {
  params: Promise<{ alias: string }>;
}) {
  const { alias } = await params;
  return <AgentSetupWorkspace alias={alias} />;
}
