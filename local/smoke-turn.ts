import { ActorId, RepoFullName } from "@factory/core";
import { claimJob, createDatabase, dispatchTurn } from "@factory/db";
import { renderTasks } from "@factory/sandbox";
import { randomUUID } from "node:crypto";

/**
 * Files one dashboard job and dispatches its first turn, for proving a real
 * turn runs end to end before a GitHub App exists (pair with
 * FACTORY_LOCAL_SCRATCH_TURNS=1). Usage:
 *   set -a; . local/.state/env; set +a
 *   bun local/smoke-turn.ts "task text" [model]
 * Prints the job id; watch the turn in local/.state/logs/workflows.log and
 * the job's events in Postgres.
 */
const task = process.argv[2] ?? "Create a file hello.txt containing the word factory, then say done.";
const model = process.argv[3] ?? "opencode/muse-ember-1.1-free";
const url = process.env.DATABASE_URL;
if (!url) throw new Error("set DATABASE_URL (source local/.state/env first)");

const database = createDatabase(url, 2);
try {
  const claimed = await claimJob(
    database.db,
    {
      source: "dashboard",
      externalId: randomUUID(),
      task,
      repo: RepoFullName.parse("local/smoke"),
      claimedBy: ActorId.parse("factory"),
      harness: "opencode",
      model,
    },
    3,
  );
  console.log("claimed", claimed.job, "turn", claimed.turn);
  if (claimed.turn) {
    const tasks = renderTasks("local-dev", process.env.FACTORY_WORKFLOW_SLUG ?? "local", { localDev: true });
    const { runId } = await dispatchTurn(database.db, tasks, claimed.turn, {});
    console.log("dispatched run", runId);
  }
} finally {
  await database.end();
}
