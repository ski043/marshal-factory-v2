import { type Db, type IntentRefusal, resolveActors } from "@factory/db";

export async function driverName(db: Db, refusal: IntentRefusal): Promise<string | null> {
  if (refusal.refusal !== "held_by" || refusal.by === null) return null;
  const name = (await resolveActors(db, [refusal.by]))[refusal.by];
  return name && name !== refusal.by ? name : null;
}
