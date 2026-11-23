// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/db/migrations/001_event_log.sql@21ce196
import type { Source, Stage } from "@factory/core";
import { sql } from "drizzle-orm";
import { bigserial, customType, index, integer, jsonb, pgTable, text, timestamp, unique } from "drizzle-orm/pg-core";

/** A transaction id. Text in TypeScript, so no precision is lost past 2^53. */
const xid8 = customType<{ data: string; driverData: string }>({ dataType: () => "xid8" });

export const events = pgTable(
  "events",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    tx: xid8("tx").notNull().default(sql`pg_current_xact_id()`),
    stream: text("stream").notNull(),
    streamVersion: integer("stream_version").notNull(),
    job: text("job"),
    type: text("type").notNull(),
    version: integer("version").notNull(),
    source: text("source").notNull(),
    idempotencyKey: text("idempotency_key").unique(),
    payload: jsonb("payload").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique("events_stream_version").on(t.stream, t.streamVersion), index("events_job_order").on(t.job, t.tx, t.seq).where(sql`${t.job} is not null`)],
);

/** Projection of the job streams; rebuilt from events by `bun run db:rebuild`. */
export const jobs = pgTable("jobs", {
  id: text("id").primaryKey(),
  source: text("source").$type<Source>().notNull(),
  key: text("key").notNull(),
  title: text("title").notNull(),
  repo: text("repo").notNull(),
  stage: text("stage").$type<Stage>().notNull(),
  stageAt: timestamp("stage_at", { withTimezone: true }).notNull(),
  stageEventId: text("stage_event_id"),
  /** 0 until the first attempt starts. */
  attempt: integer("attempt").notNull(),
});
