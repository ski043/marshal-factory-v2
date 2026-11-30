import { ActorId, boardCard, inboxOf, type JobActions, JobId, jobActions } from "@factory/core";
import { type Intent, listBoard, ownerPrincipal, submitIntent } from "@factory/db";
import { z } from "zod";
import { db, tasks } from "../src/services";

const Press = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("take_over"), job: JobId, displaces: ActorId.nullable().default(null) }),
  z.strictObject({ kind: z.literal("hand_back"), job: JobId, note: z.string().nullable().default(null) }),
  z.strictObject({ kind: z.literal("steer"), job: JobId, text: z.string().min(1) }),
  z.strictObject({ kind: z.literal("interrupt"), job: JobId }),
  z.strictObject({ kind: z.literal("stop"), job: JobId }),
  z.strictObject({ kind: z.literal("merge"), job: JobId, headSha: z.string().regex(/^[0-9a-f]{40}$/) }),
]);

const me = await ownerPrincipal(db().db);
if (!me) throw new Error("no owner is bound yet");

const watched = process.argv.slice(2).filter((arg) => !arg.startsWith("{")).map((job) => JobId.parse(job));
const presses = process.argv.slice(2).filter((arg) => arg.startsWith("{"));

const offersOf = (can: JobActions) => Object.fromEntries(Object.entries(can).map(([action, offer]) => [action, typeof offer === "object" && "no" in offer ? `no:${offer.no}` : offer]));

async function show(label: string) {
  const now = new Date();
  const rows = await listBoard(db().db, undefined, now);
  const cards = rows.map((row) => boardCard(row, now));
  const items = inboxOf(cards, now);
  const jobs = watched.map((job) => {
    const row = rows.find((r) => r.id === job);
    const card = cards.find((c) => c.id === job);
    const item = items.find((i) => i.card.id === job);
    const pr = row && { observed: row.observed && { state: row.observed.state, mergeable: row.observed.mergeable, checks: row.observed.checks.kind === "read" ? row.observed.checks.value.kind : row.observed.checks.kind }, decision: row.decision, merging: row.merging, turn: row.turn };
    return { job, stage: card?.stage, live: card?.live ?? null, driver: card?.driver ?? null, attention: card?.attention ?? null, pr, item: item ? { key: item.key, kind: item.kind } : null, offers: card ? offersOf(jobActions(card.acts, me)) : null };
  });
  console.log(JSON.stringify({ label, at: now.toISOString(), jobs }));
}

await show("before");
for (const arg of presses) {
  const press = Press.parse(JSON.parse(arg));
  const requestId = crypto.randomUUID();
  const intent: Intent = (() => {
    switch (press.kind) {
      case "take_over":
        return { kind: "take_over", displaces: press.displaces, requestId };
      case "hand_back":
        return { kind: "hand_back", note: press.note, requestId };
      case "steer":
        return { kind: "steer", text: press.text, requestId };
      case "interrupt":
        return { kind: "interrupt", requestId };
      case "stop":
        return { kind: "stop", requestId, reason: "owner" };
      case "merge":
        return { kind: "approve_merge", headSha: press.headSha, requestId };
    }
  })();
  console.log(JSON.stringify({ press, result: await submitIntent(db().db, tasks, me, press.job, intent) }));
}
if (presses.length > 0) await show("after");
await db().end();
