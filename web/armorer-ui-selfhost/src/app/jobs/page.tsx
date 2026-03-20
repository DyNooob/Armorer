"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

type JobRow = {
  job_id: string;
  type: string;
  status: string;
  phase: string;
  message: string;
  updated_at?: number;
};

export default function JobsPage() {
  const [jobs, setJobs] = useState<JobRow[]>([]);

  useEffect(() => {
    fetch("/api/jobs")
      .then((r) => r.json())
      .then((d) => setJobs(d.jobs || []))
      .catch(() => setJobs([]));
  }, []);

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">Jobs</h1>
      <div className="space-y-2">
        {jobs.map((j) => (
          <Link
            key={j.job_id}
            href={`/jobs/${encodeURIComponent(j.job_id)}`}
            className="block rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 hover:border-zinc-700"
          >
            <p className="font-semibold">{j.type || "job"} • {j.status}</p>
            <p className="text-xs text-zinc-400">{j.phase}</p>
            <p className="mt-1 text-sm text-zinc-300">{j.message}</p>
          </Link>
        ))}
      </div>
    </div>
  );
}

