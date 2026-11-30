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
  const cards = (await listBoard(db().db)).map((row) => boardCard(row));
  const items = inboxOf(cards);
  return { cards, items, badge: badgeOf({ cards }) };
};

const show = (label: string, { items, badge }: Awaited<ReturnType<typeof inbox>>) =>
  console.log(JSON.stringify({ label, badge, items: items.map((item) => ({ key: item.key, kind: item.kind, title: item.card.title, offers: offersOf(jobActions(item.card.acts, me)) })) }));

const offersOf = (can: JobActions) => Object.fromEntries(Object.entries(can).map(([action, offer]) => [action, typeof offer === "object" && "no" in offer ? `no:${offer.no}` : offer]));

const before = await inbox();
show("before", before);

for (const arg of process.argv.slice(2)) {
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
        return { kind: "retry_job", from: AttemptNumber.parse(item.card.attempt), note: press.note, requestId };
    }
  })();
  console.log(JSON.stringify({ press, result: await submitIntent(db().db, tasks, me, press.job, intent) }));
}

if (process.argv.length > 2) show("after", await inbox());
await db().end();
