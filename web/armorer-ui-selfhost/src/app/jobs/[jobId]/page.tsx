"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { ArrowLeft, Activity } from "lucide-react";
import { PageHeader } from "@/components/app-page";
import { JobProgressCard } from "@/components/job-progress-card";

export default function JobDetailPage() {
  const params = useParams<{ jobId: string }>();
  const jobId = String(params?.jobId || "");
  return (
    <main className="min-h-[calc(100vh-4rem)] bg-[#070708] px-4 py-6 text-zinc-100 sm:px-6 lg:px-8">
      <div className="mx-auto flex w-full max-w-[1680px] flex-col gap-5">
        <PageHeader
          eyebrow="Job Inspector"
          title="Job Detail"
          description="Watch the current phase, heartbeat, and recent output for a background operation."
          icon={Activity}
          actions={
            <Link
              href="/jobs"
              className="inline-flex h-10 items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/70 px-3 text-sm font-medium text-zinc-200 transition hover:border-zinc-700"
            >
              <ArrowLeft className="h-4 w-4" />
              Back to jobs
            </Link>
          }
        />
        {jobId ? <JobProgressCard jobId={jobId} /> : <p className="text-zinc-400">Missing job id.</p>}
      </div>
    </main>
  );
}
