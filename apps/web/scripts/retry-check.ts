import { actionStateOf, boardCard, JobId, jobActions } from "@factory/core";
import { loadBoardRow, ownerPrincipal } from "@factory/db";
import { loadJobView } from "../src/live/job-view";
import { actsOf, attemptsOf, jobCost, jobTotal } from "../src/live/timeline";
import { db } from "../src/services";

const jobs = process.argv.slice(2).map((job) => JobId.parse(job));
const me = await ownerPrincipal(db().db);
if (!me) throw new Error("no owner is bound yet");

for (const job of jobs) {
  const view = await loadJobView(db().db, job);
  const row = await loadBoardRow(db().db, job);
  if (!view || !row) throw new Error(`${job} is not a job`);
  const card = boardCard(row);
  console.log(
    JSON.stringify({
      job,
      page: {
        stage: view.stage,
        attempt: view.attempt,
        pr: view.pr,
        retry: view.retry,
        retryRefused: view.retryRefused,
        dividers: view.items.filter((item) => item.kind === "attempt"),
        refusals: view.items.filter((item) => item.kind === "notice" && item.text.startsWith("Retry job was refused")).map((item) => item.kind === "notice" && item.text),
        attempts: attemptsOf(view),
        cost: { attempt: jobCost(view), total: jobTotal(view) },
        offers: jobActions(actsOf(view), me),
      },
      card: { stage: card.stage, attempt: card.attempt, costUsd: card.costUsd, pr: card.pr },
      intentGate: jobActions(actionStateOf(row), me),
    }),
  );
}
await db().end();
