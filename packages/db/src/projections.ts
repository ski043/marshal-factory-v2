// Adapted from render-examples/software-factory (MIT, © 2026 Render Services, Inc.), app/db/projections.ts@21ce196
import { agentQuestionId, canTurnTransition, type LoopRounds, NO_ROUNDS, factoryQuestionId, JobId, OUTCOMES, reportPlace, sourceOf, TurnId, type TurnState } from "@factory/core";
import {
  agentUsage,
  attemptStarted,
  controlRequested,
  jobClaimed,
  jobStageChanged,
  mergeRecorded,
  prFailed,
  prFailureQuestion,
  prObserved,
  prOpened,
  sandboxAttached,
  sandboxReserved,
  sessionReady,
  stageReported,
  turnDispatched,
  turnEnded,
  turnRequested,
  turnStarted,
  workspacePrepared,
} from "@factory/events";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { Db, Tx } from "./pool";
import { type QuestionRow, questionRow } from "./question";
import { EVENT_COLUMNS, type LogEvent } from "./read";
import { attempts, events, jobs, merges, turns } from "./schema";
import { parseStream, turnStream } from "./streams";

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

/** Which loop a turn's cause is a round of; owner turns and the first turn count toward none. */
const ROUND_OF: Readonly<Record<string, keyof LoopRounds>> = { ci_fix: "ciFix", conflict: "conflict", "changes:review": "review" };

const jobsProjection: Projection = {
  table: "jobs",
  async apply(tx, event) {
    const updated = async (rows: Promise<{ id: string }[]>) => {
      if ((await rows).length === 0) throw new ProjectionError(`${event.type} on ${event.stream} names a job that was never claimed`);
    };
    switch (event.type) {
      case jobClaimed.type: {
        const { key, title, repo, task } = jobClaimed.payload.parse(event.payload);
        const id = JobId.parse(event.job);
        await tx.insert(jobs).values({ id, source: sourceOf(id), key, title, repo, stage: "queued", stageAt: event.createdAt, stageEventId: null, attempt: 0, task: task ?? null });
        return;
      }
      case jobStageChanged.type: {
        const { to, move_id, at } = jobStageChanged.payload.parse(event.payload);
        const asked = to === "waiting" ? await reportedQuestion(tx, move_id) : null;
        await updated(
          tx
            .update(jobs)
            .set({ stage: to, stageAt: new Date(at), stageEventId: move_id, ...(to === "waiting" ? (asked ? { question: asked } : {}) : { question: null }) })
            .where(eq(jobs.id, JobId.parse(event.job)))
            .returning({ id: jobs.id }),
        );
        return;
      }
      case attemptStarted.type: {
        const key = parseStream(event.stream);
        if (key.kind !== "attempt") throw new ProjectionError(`${event.type} belongs on an attempt stream, not ${event.stream}`);
        await updated(tx.update(jobs).set({ attempt: key.attempt, rounds: NO_ROUNDS }).where(eq(jobs.id, key.job)).returning({ id: jobs.id }));
        return;
      }
      case turnRequested.type: {
        const { cause } = turnRequested.payload.parse(event.payload);
        const round = cause && ROUND_OF[cause.kind === "changes" ? `changes:${cause.from}` : cause.kind];
        if (!round) return;
        const bumped = sql`jsonb_set(${jobs.rounds}, ${`{${round}}`}::text[], to_jsonb(coalesce((${jobs.rounds}->>${round})::int, 0) + 1))`;
        await updated(tx.update(jobs).set({ rounds: bumped }).where(eq(jobs.id, attemptKey(event).job)).returning({ id: jobs.id }));
        return;
      }
      case prOpened.type: {
        const { number, url, head_sha } = prOpened.payload.parse(event.payload);
        await updated(tx.update(jobs).set({ prNumber: number, prUrl: url, prHead: head_sha }).where(eq(jobs.id, attemptKey(event).job)).returning({ id: jobs.id }));
        return;
      }
      case controlRequested.type: {
        if (controlRequested.payload.parse(event.payload).kind !== "stop") return;
        await updated(tx.update(jobs).set({ stopRequestedAt: event.createdAt }).where(eq(jobs.id, JobId.parse(event.job))).returning({ id: jobs.id }));
        return;
      }
      case prObserved.type: {
        const { observation, head_owned } = prObserved.payload.parse(event.payload);
        const values = { prState: observation.state, checks: observation.checks, prHeadOwned: head_owned };
        await updated(tx.update(jobs).set(values).where(eq(jobs.id, JobId.parse(event.job))).returning({ id: jobs.id }));
        return;
      }
      case mergeRecorded.type:
        await updated(tx.update(jobs).set({ prState: "merged" }).where(eq(jobs.id, JobId.parse(event.job))).returning({ id: jobs.id }));
        return;
      case prFailed.type: {
        const { turn_id, reason, detail } = prFailed.payload.parse(event.payload);
        const text = prFailureQuestion(reason, detail);
        if (text === null) return;
        const question = { id: factoryQuestionId(turn_id), source: "factory", text, options: [], turn: turn_id, askedAt: event.createdAt } as const;
        await updated(tx.update(jobs).set({ question: questionRow(question) }).where(eq(jobs.id, attemptKey(event).job)).returning({ id: jobs.id }));
        return;
      }
    }
  },
};

/**
 * The agent's question, read when its report's move lands rather than when the report is appended: ingest appends a
 * whole batch of lines before it applies their moves, so an earlier report's move would clear a question set at append.
 */
async function reportedQuestion(tx: Tx, moveId: string): Promise<QuestionRow | null> {
  const place = reportPlace(moveId);
  if (!place) return null;
  const turn = TurnId.parse(place.turn);
  const [row] = await tx
    .select({ payload: events.payload, createdAt: events.createdAt })
    .from(events)
    .where(and(eq(events.stream, turnStream(turn)), eq(events.streamVersion, place.seq), eq(events.type, stageReported.type)));
  const report = row ? stageReported.payload.parse(row.payload) : null;
  if (!row || report?.stage !== "waiting") return null;
  return questionRow({ id: agentQuestionId(turn, place.seq), source: "agent", text: report.question.text, options: report.question.options, turn, askedAt: row.createdAt });
}

function attemptKey(event: LogEvent) {
  const key = parseStream(event.stream);
  if (key.kind !== "attempt") throw new ProjectionError(`${event.type} belongs on an attempt stream, not ${event.stream}`);
  return key;
}

function turnOf(event: LogEvent): TurnId {
  const key = parseStream(event.stream);
  if (key.kind !== "turn") throw new ProjectionError(`${event.type} belongs on a turn stream, not ${event.stream}`);
  return key.turn;
}

const attemptsProjection: Projection = {
  table: "attempts",
  async apply(tx, event) {
    const set = async (values: Partial<typeof attempts.$inferInsert>) => {
      const { job, attempt } = attemptKey(event);
      const rows = await tx.update(attempts).set(values).where(and(eq(attempts.job, job), eq(attempts.n, attempt))).returning({ n: attempts.n });
      if (rows.length === 0) throw new ProjectionError(`${event.type} on ${event.stream} names an attempt that never started`);
    };
    switch (event.type) {
      case attemptStarted.type: {
        const { job, attempt } = attemptKey(event);
        await tx.insert(attempts).values({ job, n: attempt });
        return;
      }
      case sandboxReserved.type:
        return set({ sandboxName: sandboxReserved.payload.parse(event.payload).name });
      case sandboxAttached.type: {
        const { sandbox_id, snapshot_id } = sandboxAttached.payload.parse(event.payload);
        return set({ sandboxId: sandbox_id, snapshotId: snapshot_id });
      }
      case workspacePrepared.type: {
        const { path, base_sha } = workspacePrepared.payload.parse(event.payload);
        return set({ workspacePath: path, baseSha: base_sha });
      }
      case sessionReady.type: {
        const { session_id } = sessionReady.payload.parse(event.payload);
        await tx.execute(sql`update ${attempts} set session_id = ${session_id} from ${turns}
          where ${turns.id} = ${turnOf(event)} and ${attempts.job} = ${turns.job} and ${attempts.n} = ${turns.attempt}`);
        return;
      }
    }
  },
};

const turnsProjection: Projection = {
  table: "turns",
  async apply(tx, event) {
    const update = async (turn: TurnId, values: Partial<typeof turns.$inferInsert>, to?: TurnState) => {
      const [row] = await tx.select({ state: turns.state }).from(turns).where(eq(turns.id, turn));
      if (!row) throw new ProjectionError(`${event.type} names turn ${turn}, which was never requested`);
      if (to && !canTurnTransition(row.state, to)) throw new ProjectionError(`${event.type} moves turn ${turn} from ${row.state} to ${to}`);
      await tx.update(turns).set(to ? { ...values, state: to } : values).where(eq(turns.id, turn));
    };
    switch (event.type) {
      case turnRequested.type: {
        const { job, attempt } = attemptKey(event);
        const { turn_id, n, kind, prompt, model } = turnRequested.payload.parse(event.payload);
        await tx.insert(turns).values({ id: turn_id, job, attempt, n, kind, prompt, model, state: "pending", requestedAt: event.createdAt });
        return;
      }
      case turnDispatched.type: {
        const { turn_id, generation, run_id } = turnDispatched.payload.parse(event.payload);
        return update(turn_id, { generation, runId: run_id });
      }
      case turnStarted.type: {
        const { turn_id, run_id, sandbox_id, deadline } = turnStarted.payload.parse(event.payload);
        return update(turn_id, { runId: run_id, sandboxId: sandbox_id, deadline: new Date(deadline), startedAt: event.createdAt }, "running");
      }
      case turnEnded.type: {
        const { turn_id, outcome, last_seq, cost_usd } = turnEnded.payload.parse(event.payload);
        return update(turn_id, { outcome, lastSeq: last_seq, costUsd: cost_usd, endedAt: event.createdAt }, OUTCOMES[outcome].state);
      }
      case sessionReady.type:
        return update(turnOf(event), { sessionId: sessionReady.payload.parse(event.payload).session_id });
      case agentUsage.type:
        return update(turnOf(event), { sessionCostUsd: agentUsage.payload.parse(event.payload).session_cost_usd });
    }
  },
};

const mergesProjection: Projection = {
  table: "merges",
  async apply(tx, event) {
    if (event.type !== mergeRecorded.type) return;
    const { attempt, number, sha, via, by } = mergeRecorded.payload.parse(event.payload);
    await tx.insert(merges).values({ job: JobId.parse(event.job), attempt, number, sha, via, by, at: event.createdAt });
  },
};

export const PROJECTIONS: readonly Projection[] = [jobsProjection, turnsProjection, attemptsProjection, mergesProjection];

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
