import { type ActorId, DEFAULT_SETTINGS, settingsChanges, WorkspaceSettings } from "@factory/core";
import { settingsChanged } from "@factory/events";
import { eq } from "drizzle-orm";
import type { Db, Queryable, Tx } from "./pool";
import { streamHead } from "./read";
import { events, settings } from "./schema";
import { insertEvents, withRetries } from "./store";
import { SETTINGS_STREAM } from "./streams";

const COLUMNS = { defaultHarness: settings.defaultHarness, defaultModel: settings.defaultModel, maxRunning: settings.maxRunning };

/** The factory's settings, or DEFAULT_SETTINGS before the row exists. */
export async function loadSettings(db: Queryable): Promise<WorkspaceSettings> {
  const [row] = await db.select(COLUMNS).from(settings);
  return row ? WorkspaceSettings.parse(row) : DEFAULT_SETTINGS;
}

/** Writes the row only when there is none, so a later deploy never undoes the owner's changes. */
export async function seedSettings(db: Queryable, initial: WorkspaceSettings): Promise<boolean> {
  const inserted = await db.insert(settings).values(initial).onConflictDoNothing().returning({ id: settings.id });
  return inserted.length > 0;
}

export type SettingsChange = { next: WorkspaceSettings; by: ActorId; requestId: string };
export type SettingsResult = "changed" | "unchanged" | "repeated";

const lockRow = async (tx: Tx): Promise<WorkspaceSettings> => {
  await tx.insert(settings).values(DEFAULT_SETTINGS).onConflictDoNothing();
  const [row] = await tx.select(COLUMNS).from(settings).for("update");
  return WorkspaceSettings.parse(row);
};

/** Saves the owner's settings and records what changed as one `settings.changed`, in one transaction. A save that changes nothing writes nothing. */
export async function changeSettings(db: Db, input: SettingsChange): Promise<SettingsResult> {
  const next = WorkspaceSettings.parse(input.next);
  const key = `settings.changed:${input.requestId}`;
  return withRetries(() =>
    db.transaction(async (tx): Promise<SettingsResult> => {
      const current = await lockRow(tx);
      if ((await tx.select({ key: events.idempotencyKey }).from(events).where(eq(events.idempotencyKey, key))).length > 0) return "repeated";
      const changes = settingsChanges(current, next);
      if (Object.keys(changes).length === 0) return "unchanged";
      const payload = { by: input.by, request_id: input.requestId, changes };
      await insertEvents(tx, SETTINGS_STREAM, [{ type: settingsChanged, source: "web", payload, idempotencyKey: key }], { expectedVersion: await streamHead(tx, SETTINGS_STREAM) });
      await tx.update(settings).set({ ...next, updatedBy: input.by, updatedAt: new Date() });
      return "changed";
    }),
  );
}
