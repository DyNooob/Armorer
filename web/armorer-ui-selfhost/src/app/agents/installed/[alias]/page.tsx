import { InstalledAgentsWorkspace } from "@/components/installed-agents-workspace";

export const dynamic = "force-dynamic";

export default async function InstalledAgentDetailPage({
  params,
}: {
  params: Promise<{ alias: string }>;
}) {
  const { alias } = await params;
  return <InstalledAgentsWorkspace detailAlias={alias} />;
}
