import { boardCard, JOB_LIMITS, jobSpendCapUsd } from "@factory/core";
import { listBoard } from "@factory/db";
import { randomUUID } from "node:crypto";
import { Board } from "@/components/board/board";
import { requireOwner } from "../../owner";
import { db, demoRepo } from "../../services";
import { NewJobForm } from "./new-job-form";

export const dynamic = "force-dynamic";

export default async function Home() {
  await requireOwner();
  const cards = (await listBoard(db().db)).map((row) => boardCard(row, jobSpendCapUsd(process.env, JOB_LIMITS.jobSpendUsd)));
  return (
    <main className="flex flex-col gap-8 px-4 py-8">
      <div className="w-full max-w-3xl">
        <NewJobForm submissionId={randomUUID()} repo={demoRepo()} />
      </div>
      <Board initial={cards} />
    </main>
  );
}
