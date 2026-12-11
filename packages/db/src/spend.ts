import { AttemptNumber, awakeSeconds, clockWith, earliestClockFactFor, jobAwake, type JobId, type JobSpend, meteringOf, modelSpendOf, NO_SANDBOX_CLOCK, type Period, type RepoFullName, type SandboxClock, SettledWindow, type SpendSummary, summarizeSpend, type TurnTokens } from "@factory/core";
import { CLOCK_KEYS, CLOCK_TYPES, clockEventOf, clockFactsOf } from "@factory/events";
import { and, eq, gt, gte, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db, Queryable, Tx } from "./pool";
import { CLOCK_TYPE_LIST, events, jobs, prunedJobs, prunedTurns, turns } from "./schema";
import { attemptStream, jobStream, parseStream } from "./streams";

export const sessionShareUsd = (alias: string) => {
  const turn = sql.identifier(alias);
  return sql`case when ${turn}.session_cost_usd is null then null else greatest(0, ${turn}.session_cost_usd - coalesce((
  select prior.session_cost_usd from turns prior
  where prior.job = ${turn}.job and prior.session_id = ${turn}.session_id and prior.session_cost_usd is not null and (prior.attempt, prior.n) < (${turn}.attempt, ${turn}.n)
  order by prior.attempt desc, prior.n desc limit 1
), 0)) end`;
};

export const turnSpendUsd = (alias: string) => sql`case when ${sql.identifier(alias)}.credential = 'subscription' then null else coalesce(${sql.identifier(alias)}.cost_usd, ${sessionShareUsd(alias)}) end`;

const tokensOf = (t: typeof turns | typeof prunedTurns) =>
  sql<TurnTokens | null>`case when ${t.inputTokens} is null then null else json_build_object('input', ${t.inputTokens}, 'output', ${t.outputTokens}, 'cacheRead', ${t.cacheReadTokens}, 'cacheWrite', ${t.cacheWriteTokens}) end`;

const turnMetering = { usd: sql<string | null>`${turnSpendUsd("turns")}`, tokens: tokensOf(turns) };

export const prunedTurnMetering = { usd: prunedTurns.costUsd, tokens: tokensOf(prunedTurns) };

export const meteringOfRow = (row: { usd: string | number | null; tokens: TurnTokens | null }) => meteringOf({ costUsd: row.usd === null ? null : Number(row.usd), tokens: row.tokens, unmetered: false });

export const prunedAwakeOf = (stored: unknown): SettledWindow[] => z.array(SettledWindow).parse(stored);

const clockPayload = sql<unknown>`jsonb_strip_nulls(jsonb_build_object(${sql.join(CLOCK_KEYS.map((key) => sql`${key}::text, ${events.payload}->${key}::text`), sql`, `)}))`;

interface ClockRow {
  stream: string;
  type: string;
  payload: unknown;
  createdAt: Date;
}

type AttemptClocks = Map<string, Map<number, SandboxClock>>;

function foldClocks(rows: readonly ClockRow[]): AttemptClocks {
  const clocks: AttemptClocks = new Map();
  for (const row of rows) {
    const event = clockEventOf(row.type, row.payload);
    if (!event) continue;
    const key = parseStream(row.stream);
    if (key.kind !== "job" && key.kind !== "attempt") continue;
    const { attempt, facts } = clockFactsOf(event, row.createdAt.getTime(), key.kind === "attempt" ? key.attempt : null);
    if (attempt === null) continue;
    const ofJob = clocks.get(key.job) ?? new Map<number, SandboxClock>();
    clocks.set(key.job, ofJob.set(attempt, facts.reduce(clockWith, ofJob.get(attempt) ?? NO_SANDBOX_CLOCK)));
  }
  return clocks;
}

async function attemptClocks(db: Queryable, jobs: readonly { id: JobId; attempt: number }[]): Promise<AttemptClocks> {
  if (jobs.length === 0) return new Map();
  const streams = jobs.flatMap((j) => [jobStream(j.id), ...Array.from({ length: j.attempt }, (_, i) => attemptStream(j.id, AttemptNumber.parse(i + 1)))]);
  const rows = await db
    .select({ stream: events.stream, type: events.type, payload: clockPayload, createdAt: events.createdAt })
    .from(events)
    .where(and(inArray(events.stream, streams), inArray(events.type, [...CLOCK_TYPES])))
    .orderBy(events.seq);
  return foldClocks(rows);
}

const attemptsOf = (job: { attempt: number }) => Array.from({ length: job.attempt }, (_, i) => i + 1);

export async function jobSpends(db: Queryable, jobs: readonly { id: JobId; attempt: number }[]): Promise<Map<JobId, JobSpend>> {
  if (jobs.length === 0) return new Map();
  const turnRows = await db
    .select({ job: turns.job, ...turnMetering, ran: sql<boolean>`${turns.startedAt} is not null and ${turns.endedAt} is not null` })
    .from(turns)
    .where(inArray(turns.job, jobs.map((j) => j.id)));
  const clocks = await attemptClocks(db, jobs);
  const turnsOf = new Map<string, typeof turnRows>();
  for (const t of turnRows) {
    const own = turnsOf.get(t.job);
    if (own) own.push(t);
    else turnsOf.set(t.job, [t]);
  }
  return new Map(
    jobs.map((j) => {
      const model = modelSpendOf((turnsOf.get(j.id) ?? []).map((t) => ({ metering: meteringOfRow(t), ran: t.ran })));
      const awake = jobAwake(attemptsOf(j).map((n) => clocks.get(j.id)?.get(n) ?? NO_SANDBOX_CLOCK));
      return [j.id, { model, awake }];
    }),
  );
}

export function spendSummary(db: Db, period: Period, now = new Date()): Promise<SpendSummary> {
  return db.transaction((tx) => readSpendSummary(tx, period, now), { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function readSpendSummary(db: Tx, { from, to }: Period, now: Date): Promise<SpendSummary> {
  const until = Math.min(to.getTime(), now.getTime());
  const turnRows = await db
    .select({ harness: jobs.harness, model: sql<string | null>`coalesce(${turns.model}, ${jobs.model})`, repo: sql<RepoFullName>`${jobs.repo}`, ...turnMetering })
    .from(turns)
    .innerJoin(jobs, eq(jobs.id, turns.job))
    .where(and(gte(turns.endedAt, from), lt(turns.endedAt, to), isNotNull(turns.startedAt)));

  const clockRows = await db
    .select({ stream: events.stream, type: events.type, payload: clockPayload, createdAt: events.createdAt, job: sql<JobId>`${jobs.id}`, harness: jobs.harness, model: jobs.model, repo: sql<RepoFullName>`${jobs.repo}` })
    .from(events)
    .innerJoin(jobs, eq(jobs.id, events.job))
    .where(and(sql`${events.type} in (${CLOCK_TYPE_LIST})`, gte(events.createdAt, earliestClockFactFor(from)), lt(events.createdAt, new Date(until))))
    .orderBy(events.seq);
  const clocks = foldClocks(clockRows);
  const subjects = new Map(clockRows.map((r) => [r.job, { harness: r.harness, model: r.model, repo: r.repo }]));

  const prunedTurnRows = await db
    .select({ harness: prunedTurns.harness, model: prunedTurns.model, repo: prunedTurns.repo, ...prunedTurnMetering })
    .from(prunedTurns)
    .where(and(gte(prunedTurns.endedAt, from), lt(prunedTurns.endedAt, to), isNotNull(prunedTurns.startedAt)));
  const prunedJobRows = await db.select({ harness: prunedJobs.harness, model: prunedJobs.model, repo: prunedJobs.repo, awake: prunedJobs.awake }).from(prunedJobs).where(gt(prunedJobs.awakeUntil, from));

  return summarizeSpend(
    [...turnRows, ...prunedTurnRows].map((t) => ({ harness: t.harness, model: t.model, repo: t.repo, metering: meteringOfRow(t) })),
    [
      ...[...subjects].map(([job, subject]) => ({ ...subject, secondsInPeriod: awakeSeconds(jobAwake([...(clocks.get(job)?.values() ?? [])]), until, from.getTime()) })),
      ...prunedJobRows.map(({ awake, ...subject }) => ({ ...subject, secondsInPeriod: awakeSeconds(prunedAwakeOf(awake), until, from.getTime()) })),
    ],
  );
}
