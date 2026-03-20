"use client";

import { useParams } from "next/navigation";
import { JobProgressCard } from "@/components/job-progress-card";

export default function JobDetailPage() {
  const params = useParams<{ jobId: string }>();
  const jobId = String(params?.jobId || "");
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">Job Detail</h1>
      {jobId ? <JobProgressCard jobId={jobId} /> : <p className="text-zinc-400">Missing job id.</p>}
    </div>
  );
}

