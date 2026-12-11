import { boardCard, type ControlReason, type HarnessId, inboxItemOf, type JobId, type JobSpend, modelSpendOf, type RepoFullName, type RetentionPolicy, retentionStep, type SettledWindow, settledAwake, type Stage } from "@factory/core";
import { controlRequested, deliveryRecorded, jobArchived, prOpened } from "@factory/events";
import { eq, type SQL, sql } from "drizzle-orm";
import { loadBoardRow } from "./board";
import type { Db, Queryable, Tx } from "./pool";
import { attempts, jobs, jobWakes, merges, prunedJobs, prunedTurns, retentionCursor, turns } from "./schema";
import { jobSpends, meteringOfRow, prunedAwakeOf, prunedTurnMetering, turnSpendUsd } from "./spend";
import { insertEvents } from "./store";
import { jobStream } from "./streams";

export class JobPruned extends Error {
  override readonly name = "JobPruned";
  constructor(readonly job: JobId) {
    super(`job ${job} was pruned and cannot be claimed again`);
  }
}

export async function isPruned(db: Queryable, job: JobId): Promise<boolean> {
  const [row] = await db.select({ id: prunedJobs.id }).from(prunedJobs).where(eq(prunedJobs.id, job));
  return row !== undefined;
}

export interface RetentionCursor {
  at: Date;
  job: JobId;
}

export async function retentionCandidates(db: Queryable, now: Date, policy: RetentionPolicy, limit: number, after: RetentionCursor | null = null): Promise<RetentionCursor[]> {
  const finishedBefore = new Date(now.getTime() - policy.archiveAfterMs).toISOString();
  const archivedBefore = new Date(now.getTime() - policy.pruneAfterMs).toISOString();
  const { rows } = await db.execute<{ id: JobId; at: string | Date }>(sql`
    select j.id, coalesce(j.archived_at, j.stage_at) as at from jobs j left join job_wakes w on w.job = j.id
    where w.wake_at is null and (
      (j.archived_at is null and j.stage in ('merged', 'failed') and j.stage_at <= ${finishedBefore}::timestamptz)
      or j.archived_at <= ${archivedBefore}::timestamptz)
    ${after ? sql`and (coalesce(j.archived_at, j.stage_at), j.id) > (${after.at.toISOString()}::timestamptz, ${after.job})` : sql``}
    order by at, j.id
    limit ${limit}`);
  return rows.map((r) => ({ job: r.id, at: new Date(r.at) }));
}

export async function loadRetentionCursor(db: Queryable): Promise<RetentionCursor | null> {
  const [row] = await db.select().from(retentionCursor);
  return row ? { at: row.afterAt, job: row.afterJob } : null;
}

export async function saveRetentionCursor(db: Queryable, cursor: RetentionCursor | null): Promise<void> {
  if (cursor === null) {
    await db.delete(retentionCursor);
    return;
  }
  const values = { afterAt: cursor.at, afterJob: cursor.job };
  await db.insert(retentionCursor).values(values).onConflictDoUpdate({ target: retentionCursor.id, set: values });
}

export type RetentionOutcome = "archived" | "pruned" | "kept" | "gone";

export function retainJob(db: Db, job: JobId, now: Date, policy: RetentionPolicy): Promise<RetentionOutcome> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ stage: jobs.stage, stageAt: jobs.stageAt, stageEventId: jobs.stageEventId, archivedAt: jobs.archivedAt, attempt: jobs.attempt }).from(jobs).where(eq(jobs.id, job)).for("update");
    if (!row) return "gone";
    const [wake] = await tx.select({ wakeAt: jobWakes.wakeAt }).from(jobWakes).where(eq(jobWakes.job, job)).for("update");
    const board = await loadBoardRow(tx, job);
    const needsPerson = board !== null && inboxItemOf(boardCard(board, now), now) !== null;
    const spend = (await jobSpends(tx, [{ id: job, attempt: row.attempt }])).get(job);
    const step = retentionStep({ ...row, wakeAt: wake?.wakeAt ?? null, needsPerson, settledAwake: settledAwake(spend?.awake ?? []) }, now, policy);
    switch (step.kind) {
      case "keep":
        return "kept";
      case "archive":
        await insertEvents(tx, jobStream(job), [{ type: jobArchived, source: "workflows", payload: { move_id: step.moveId }, idempotencyKey: `job-archived:${job}:${step.moveId}` }]);
        return "archived";
      case "prune":
        await pruneJob(tx, job, step.awake);
        return "pruned";
    }
  });
}

/** The reason of the stop recorded for `attempt` of `job`, or null. A stop event from before attempts were stamped belongs to attempt 1. */
export const stopReasonOf = (job: SQL, attempt: SQL) =>
  sql<ControlReason | null>`(select e.payload->>'reason' from events e where e.job = ${job} and e.type = ${controlRequested.type} and e.payload->>'kind' = 'stop' and coalesce((e.payload->>'attempt')::int, 1) = ${attempt} order by e.seq desc limit 1)`;

async function pruneJob(tx: Tx, job: JobId, awake: readonly SettledWindow[]): Promise<void> {
  const turnsOfJob = sql`(select id from turns where job = ${job})`;
  const awakeUntil = awake.length === 0 ? null : new Date(Math.max(...awake.map((w) => w.to))).toISOString();
  await tx.execute(sql`
    insert into pruned_jobs (id, source, repo, title, harness, model, stage, attempts, pr_number, pr_url, stop_reason, claimed_at, finished_at, archived_at, awake, awake_until)
    select j.id, j.source, j.repo, j.title, j.harness, j.model, j.stage, j.attempt, (pr.payload->>'number')::int, pr.payload->>'url', ${stopReasonOf(sql`j.id`, sql`j.attempt`)}, j.claimed_at, j.stage_at, j.archived_at,
           ${JSON.stringify(awake)}::jsonb, ${awakeUntil}::timestamptz
    from jobs j
    left join lateral (select payload from events where job = j.id and type = ${prOpened.type} order by seq desc limit 1) pr on true
    where j.id = ${job}
    on conflict (id) do nothing`);
  await tx.execute(sql`
    insert into pruned_turns (id, job, attempt, n, kind, repo, harness, model, outcome, started_at, ended_at, cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
    select t.id, t.job, t.attempt, t.n, t.kind, j.repo, j.harness, coalesce(t.model, j.model), t.outcome, t.started_at, t.ended_at, ${turnSpendUsd("t")},
           t.input_tokens, t.output_tokens, t.cache_read_tokens, t.cache_write_tokens
    from turns t join jobs j on j.id = t.job
    where t.job = ${job}
    on conflict (id) do nothing`);
  await tx.execute(sql`delete from llm_calls where turn_id in ${turnsOfJob}`);
  await tx.execute(sql`delete from llm_closed_turns where turn_id in ${turnsOfJob}`);
  await tx.execute(sql`delete from events where job = ${job}`);
  await tx.delete(merges).where(eq(merges.job, job));
  await tx.delete(attempts).where(eq(attempts.job, job));
  await tx.delete(turns).where(eq(turns.job, job));
  await tx.delete(jobWakes).where(eq(jobWakes.job, job));
  await tx.delete(jobs).where(eq(jobs.id, job));
}

export async function pruneDeliveries(db: Queryable, before: Date, limit: number): Promise<number> {
  const { rows } = await db.execute<{ seq: string }>(sql`
    delete from events where seq in (
      select seq from events where type = ${deliveryRecorded.type} and created_at < ${before.toISOString()}::timestamptz order by seq limit ${limit})
    returning seq`);
  return rows.length;
}

export interface PrunedJob {
  id: JobId;
  repo: RepoFullName;
  title: string;
  harness: HarnessId;
  model: string | null;
  stage: Stage;
  attempts: number;
  pr: { number: number; url: string } | null;
  claimedAt: Date;
  finishedAt: Date;
  archivedAt: Date;
  prunedAt: Date;
  turns: number;
  spend: JobSpend;
}

export async function loadPrunedJob(db: Queryable, job: JobId): Promise<PrunedJob | null> {
  const [row] = await db.select().from(prunedJobs).where(eq(prunedJobs.id, job));
  if (!row) return null;
  const turnRows = await db
    .select({ ...prunedTurnMetering, ran: sql<boolean>`${prunedTurns.startedAt} is not null and ${prunedTurns.endedAt} is not null` })
    .from(prunedTurns)
    .where(eq(prunedTurns.job, job));
  return {
    id: job,
    repo: row.repo,
    title: row.title,
    harness: row.harness,
    model: row.model,
    stage: row.stage,
    attempts: row.attempts,
    pr: row.prNumber !== null && row.prUrl !== null ? { number: row.prNumber, url: row.prUrl } : null,
    claimedAt: row.claimedAt,
    finishedAt: row.finishedAt,
    archivedAt: row.archivedAt,
    prunedAt: row.prunedAt,
    turns: turnRows.length,
    spend: { model: modelSpendOf(turnRows.map((t) => ({ metering: meteringOfRow(t), ran: t.ran }))), awake: prunedAwakeOf(row.awake) },
  };
}
