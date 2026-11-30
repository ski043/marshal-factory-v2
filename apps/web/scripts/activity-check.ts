import { JobId } from "@factory/core";
import { listActivity, resolveActors } from "@factory/db";
import { loadJobView } from "../src/live/job-view";
import { db } from "../src/services";

const [job, limit = "12"] = process.argv.slice(2);

const page = await listActivity(db().db, { limit: Number(limit) });
const names = await resolveActors(db().db, page.actors);
for (const e of page.entries) console.log(JSON.stringify({ page: "/activity", at: e.at, who: names[e.actor], actor: e.actor, action: e.action, job: e.job, detail: e.detail }));

if (job) {
  const view = await loadJobView(db().db, JobId.parse(job));
  for (const e of [...(view?.activity ?? [])].reverse()) console.log(JSON.stringify({ page: "job", at: e.at, who: names[e.actor] ?? e.actor, actor: e.actor, action: e.action, detail: e.detail }));
}
await db().end();
