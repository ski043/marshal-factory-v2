// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/db/projections.ts@21ce196
import { JobId, sourceOf } from "@factory/core";
import { attemptStarted, jobClaimed, jobStageChanged } from "@factory/events";
import { eq, gt, asc, sql } from "drizzle-orm";
import type { Db, Tx } from "./pool";
import { EVENT_COLUMNS, type LogEvent } from "./read";
import { events, jobs } from "./schema";
import { parseStream } from "./streams";

/**
 * A table kept from the log, in the same transaction as each append. It applies facts only:
 * whether a move was allowed (decideStage) is the caller's decision before it appends.
 */
export interface Projection {
  table: string;
  apply(tx: Tx, event: LogEvent): Promise<void>;
}

export class ProjectionError extends Error {
  override readonly name = "ProjectionError";
}

const jobsProjection: Projection = {
  table: "jobs",
  async apply(tx, event) {
    const updated = async (rows: Promise<{ id: string }[]>) => {
      if ((await rows).length === 0) throw new ProjectionError(`${event.type} on ${event.stream} names a job that was never claimed`);
    };
    switch (event.type) {
      case jobClaimed.type: {
        const { key, title, repo } = jobClaimed.payload.parse(event.payload);
        const id = JobId.parse(event.job);
        await tx.insert(jobs).values({ id, source: sourceOf(id), key, title, repo, stage: "queued", stageAt: event.createdAt, stageEventId: null, attempt: 0 });
        return;
      }
      case jobStageChanged.type: {
        const { to, move_id, at } = jobStageChanged.payload.parse(event.payload);
        await updated(
          tx
            .update(jobs)
            .set({ stage: to, stageAt: new Date(at), stageEventId: move_id })
            .where(eq(jobs.id, JobId.parse(event.job)))
            .returning({ id: jobs.id }),
        );
        return;
      }
      case attemptStarted.type: {
        const key = parseStream(event.stream);
        if (key.kind !== "attempt") throw new ProjectionError(`${event.type} belongs on an attempt stream, not ${event.stream}`);
        await updated(tx.update(jobs).set({ attempt: key.attempt }).where(eq(jobs.id, key.job)).returning({ id: jobs.id }));
        return;
      }
    }
  },
};

export const PROJECTIONS: readonly Projection[] = [jobsProjection];

export async function project(tx: Tx, event: LogEvent, projections = PROJECTIONS): Promise<void> {
  for (const projection of projections) await projection.apply(tx, event);
}

/** Empties the projections and replays the whole log into them, in seq order. Returns how many events it replayed. */
export async function rebuild(db: Db, projections = PROJECTIONS): Promise<number> {
  return db.transaction(async (tx) => {
    // Share mode blocks appends, so no event lands between the truncate and the end of the replay.
    await tx.execute(sql`lock table ${events} in share mode`);
    if (projections.length) await tx.execute(sql.raw(`truncate ${projections.map((p) => `"${p.table}"`).join(", ")}`));
    let replayed = 0;
    for (let after = 0; ; ) {
      const batch = await tx.select(EVENT_COLUMNS).from(events).where(gt(events.seq, after)).orderBy(asc(events.seq)).limit(1000);
      if (batch.length === 0) break;
      for (const event of batch) {
        await project(tx, event, projections);
        after = event.seq;
      }
      replayed += batch.length;
    }
    return replayed;
  });
}
