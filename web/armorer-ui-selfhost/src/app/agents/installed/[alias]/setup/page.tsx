"use client";

import { useParams } from "next/navigation";
import { OpenClawSetupWorkspace } from "@/components/openclaw-setup-workspace";

export default function InstalledAgentSetupPage() {
  const params = useParams<{ alias: string }>();
  const alias = String(params?.alias || "");
  return <OpenClawSetupWorkspace alias={alias} />;
}
