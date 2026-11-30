import { JobId } from "@factory/core";
import { readJob, resolveActors } from "@factory/db";
import { actsOf } from "../src/live/timeline";
import { loadJobView } from "../src/live/job-view";
import { db } from "../src/services";

const [job] = process.argv.slice(2);
const id = JobId.parse(job);

for (let after = undefined as Parameters<typeof readJob>[2], more = true; more; ) {
  const events = await readJob(db().db, id, after, 500);
  for (const e of events.filter((e) => e.type.startsWith("command."))) {
    const p = e.payload as Record<string, unknown>;
    console.log(JSON.stringify({ label: "event", at: e.createdAt, type: e.type, id: p.id, seq: p.seq, stream: p.stream, text: typeof p.text === "string" ? p.text.slice(0, 160) : undefined, outcome: p.outcome, exit_code: p.exit_code, run_id: p.run_id, bytes: p.bytes, truncated: p.truncated }));
  }
  more = events.length === 500;
  const last = events.at(-1);
  if (last) after = { tx: last.tx, seq: last.seq };
}

const view = await loadJobView(db().db, id);
if (view) {
  const names = await resolveActors(db().db, [...new Set(view.commands.map((c) => c.by))]);
  for (const c of view.commands) console.log(JSON.stringify({ label: "page", id: c.id, text: c.text, by: names[c.by] ?? c.by, phase: c.phase, chunks: c.output.length }));
  console.log(JSON.stringify({ label: "acts", acts: actsOf(view) }));
}
await db().end();
