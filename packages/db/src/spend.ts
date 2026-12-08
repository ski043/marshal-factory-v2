import { AttemptNumber, clockWith, computeSeconds, jobAwake, type JobId, type JobSpend, meteringOf, modelSpendOf, NO_SANDBOX_CLOCK, type Period, type RepoFullName, SANDBOX_IDLE_TAIL_MS, type SandboxClock, type SpendSummary, STAGE_GROUPS, summarizeSpend, type TurnTokens } from "@factory/core";
import { CLOCK_KEYS, CLOCK_TYPES, clockEventOf, clockFactsOf } from "@factory/events";
import { and, eq, gte, inArray, isNotNull, lt, notInArray, or, sql } from "drizzle-orm";
import type { Queryable } from "./pool";
import { CLOCK_TYPE_LIST, events, jobs, turns } from "./schema";
import { attemptStream, jobStream, parseStream } from "./streams";

export const sessionShareUsd = (alias: string) => {
  const turn = sql.identifier(alias);
  return sql`case when ${turn}.session_cost_usd is null then null else greatest(0, ${turn}.session_cost_usd - coalesce((
  select prior.session_cost_usd from turns prior
  where prior.job = ${turn}.job and prior.session_id = ${turn}.session_id and prior.session_cost_usd is not null and (prior.attempt, prior.n) < (${turn}.attempt, ${turn}.n)
  order by prior.attempt desc, prior.n desc limit 1
), 0)) end`;
};

export const turnSpendUsd = (alias: string) => sql`coalesce(${sql.identifier(alias)}.cost_usd, ${sessionShareUsd(alias)})`;

const turnMetering = {
  usd: sql<string | null>`${turnSpendUsd("turns")}`,
  tokens: sql<TurnTokens | null>`case when ${turns.inputTokens} is null then null else json_build_object('input', ${turns.inputTokens}, 'output', ${turns.outputTokens}, 'cacheRead', ${turns.cacheReadTokens}, 'cacheWrite', ${turns.cacheWriteTokens}) end`,
};

const meteringOfRow = (row: { usd: string | null; tokens: TurnTokens | null }) => meteringOf({ costUsd: row.usd === null ? null : Number(row.usd), tokens: row.tokens, unmetered: false });

const clockSlot = (job: string, attempt: number) => `${job}#${attempt}`;

async function attemptClocks(db: Queryable, jobs: readonly { id: JobId; attempt: number }[]): Promise<Map<string, SandboxClock>> {
  const clocks = new Map<string, SandboxClock>();
  if (jobs.length === 0) return clocks;
  const streams = jobs.flatMap((j) => [jobStream(j.id), ...Array.from({ length: j.attempt }, (_, i) => attemptStream(j.id, AttemptNumber.parse(i + 1)))]);
  const rows = await db
    .select({ stream: events.stream, type: events.type, payload: sql<unknown>`jsonb_strip_nulls(jsonb_build_object(${sql.join(CLOCK_KEYS.map((key) => sql`${key}::text, ${events.payload}->${key}::text`), sql`, `)}))`, createdAt: events.createdAt })
    .from(events)
    .where(and(inArray(events.stream, streams), inArray(events.type, [...CLOCK_TYPES])))
    .orderBy(events.seq);
  for (const row of rows) {
    const event = clockEventOf(row.type, row.payload);
    if (!event) continue;
    const key = parseStream(row.stream);
    if (key.kind !== "job" && key.kind !== "attempt") continue;
    const { attempt, facts } = clockFactsOf(event, row.createdAt.getTime(), key.kind === "attempt" ? key.attempt : null);
    if (attempt === null) continue;
    const slot = clockSlot(key.job, attempt);
    clocks.set(slot, facts.reduce(clockWith, clocks.get(slot) ?? NO_SANDBOX_CLOCK));
  }
  return clocks;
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
      const awake = jobAwake(attemptsOf(j).map((n) => clocks.get(clockSlot(j.id, n)) ?? NO_SANDBOX_CLOCK));
      return [j.id, { model, awake }];
    }),
  );
}

const TERMINAL = [...STAGE_GROUPS.merged.stages, ...STAGE_GROUPS.failed.stages];

export async function spendSummary(db: Queryable, { from, to }: Period, now = new Date()): Promise<SpendSummary> {
  const until = Math.min(to.getTime(), now.getTime());
  const turnRows = await db
    .select({ harness: jobs.harness, model: sql<string | null>`coalesce(${turns.model}, ${jobs.model})`, repo: sql<RepoFullName>`${jobs.repo}`, ...turnMetering })
    .from(turns)
    .innerJoin(jobs, eq(jobs.id, turns.job))
    .where(and(gte(turns.endedAt, from), lt(turns.endedAt, to), isNotNull(turns.startedAt)));

  const clockedSince = new Date(from.getTime() - SANDBOX_IDLE_TAIL_MS);
  const clocked = db
    .selectDistinct({ job: events.job })
    .from(events)
    .where(and(sql`${events.type} in (${CLOCK_TYPE_LIST})`, gte(events.createdAt, clockedSince), isNotNull(events.job)));
  const candidates = await db
    .select({ id: sql<JobId>`${jobs.id}`, attempt: jobs.attempt, harness: jobs.harness, model: jobs.model, repo: sql<RepoFullName>`${jobs.repo}` })
    .from(jobs)
    .where(and(lt(jobs.claimedAt, to), or(inArray(jobs.id, clocked), notInArray(jobs.stage, TERMINAL))));
  const clocks = await attemptClocks(db, candidates);

  return summarizeSpend(
    turnRows.map((t) => ({ harness: t.harness, model: t.model, repo: t.repo, metering: meteringOfRow(t) })),
    candidates.flatMap((j) => attemptsOf(j).map((n) => ({ harness: j.harness, model: j.model, repo: j.repo, seconds: computeSeconds(clocks.get(clockSlot(j.id, n)) ?? NO_SANDBOX_CLOCK, until, from.getTime()) }))),
  );
}
