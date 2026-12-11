import { AttemptNumber, boardCard, inboxOf, type JobActions, JobId, jobActions } from "@factory/core";
import { type Intent, listBoard, ownerPrincipal, submitIntent } from "@factory/db";
import { z } from "zod";
import { badgeOf } from "../src/live/use-board-feed";
import { db, tasks } from "../src/services";

const Press = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("answer"), job: JobId, option: z.number().int().min(0).nullable(), text: z.string().default("") }),
  z.strictObject({ kind: z.literal("merge"), job: JobId }),
  z.strictObject({ kind: z.literal("dismiss"), job: JobId }),
  z.strictObject({ kind: z.literal("retry"), job: JobId, note: z.string().nullable().default(null) }),
]);

const me = await ownerPrincipal(db().db);
if (!me) throw new Error("no owner is bound yet");

const inbox = async () => {
  const now = new Date();
  const cards = (await listBoard(db().db, undefined, now)).map((row) => boardCard(row, now));
  const items = inboxOf(cards, now);
  return { cards, items, badge: badgeOf({ cards }, now) };
};

const watched = process.argv.slice(2).filter((arg) => !arg.startsWith("{")).map((job) => JobId.parse(job));
const presses = process.argv.slice(2).filter((arg) => arg.startsWith("{"));

const show = (label: string, { cards, items, badge }: Awaited<ReturnType<typeof inbox>>) => {
  const kinds = Object.fromEntries([...Map.groupBy(items, (item) => item.kind)].map(([kind, of]) => [kind, of.length]));
  const jobs = watched.map((job) => {
    const card = cards.find((c) => c.id === job);
    const item = items.find((i) => i.card.id === job);
    return { job, stage: card?.stage, attempt: card?.attempt, attention: card?.attention?.kind ?? null, item: item ? { key: item.key, kind: item.kind } : null, offers: card ? offersOf(jobActions(card.acts, me)) : null };
  });
  console.log(JSON.stringify({ label, badge, listed: items.length, kinds, jobs }));
};

const offersOf = (can: JobActions) => Object.fromEntries(Object.entries(can).map(([action, offer]) => [action, typeof offer === "object" && "no" in offer ? `no:${offer.no}` : offer]));

const before = await inbox();
show("before", before);

for (const arg of presses) {
  const press = Press.parse(JSON.parse(arg));
  const item = before.items.find((i) => i.card.id === press.job);
  if (!item) throw new Error(`${press.job} has no inbox item`);
  const can = jobActions(item.card.acts, me);
  const requestId = crypto.randomUUID();
  const intent: Intent = (() => {
    switch (press.kind) {
      case "answer":
        if (item.card.attention?.kind !== "question") throw new Error("not a question");
        return { kind: "answer", questionId: item.card.attention.id, option: press.option, text: press.text, requestId };
      case "merge":
        if ("no" in can.merge) throw new Error(`merge not offered: ${can.merge.no}`);
        return { kind: "approve_merge", headSha: can.merge.headSha, requestId };
      case "dismiss":
        if (typeof can.dismiss !== "string") throw new Error(`dismiss not offered: ${can.dismiss.no}`);
        return { kind: "dismiss", itemKey: can.dismiss, requestId };
      case "retry":
        return { kind: "retry_job", from: AttemptNumber.parse(item.card.attempt), note: press.note, requestId, reason: "owner" };
    }
  })();
  console.log(JSON.stringify({ press, result: await submitIntent(db().db, tasks, me, press.job, intent) }));
}

if (presses.length > 0) show("after", await inbox());
await db().end();
