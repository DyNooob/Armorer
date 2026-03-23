"use client";

import { useParams } from "next/navigation";
import { InstalledAgentsWorkspace } from "@/components/installed-agents-workspace";

export default function InstalledAgentDetailPage() {
  const params = useParams<{ alias: string }>();
  const alias = String(params?.alias || "");
  return <InstalledAgentsWorkspace detailAlias={alias} />;
}
