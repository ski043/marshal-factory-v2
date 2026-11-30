import { listConnections } from "@factory/db";
import { randomUUID } from "node:crypto";
import { Board } from "@/components/board/board";
import { requireOwner } from "../../owner";
import { db, demoRepo } from "../../services";
import { NewJobForm } from "./new-job-form";

export const dynamic = "force-dynamic";

export default async function Home() {
  await requireOwner();
  const connected = (await listConnections(db().db)).map((row) => row.provider);
  return (
    <main className="flex flex-col gap-8 px-4 py-8">
      <div className="w-full max-w-3xl">
        <NewJobForm submissionId={randomUUID()} repo={demoRepo()} connected={connected} />
      </div>
      <Board />
    </main>
  );
}
