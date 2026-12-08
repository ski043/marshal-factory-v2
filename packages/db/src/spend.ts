import { AttemptNumber, clockWith, computeSeconds, type JobId, type JobSpend, meteringOf, modelSpendOf, NO_SANDBOX_CLOCK, type SandboxClock, type TurnTokens } from "@factory/core";
import { CLOCK_TYPES, clockFactsOf, specFor, type StoredEvent } from "@factory/events";
import { and, inArray, sql } from "drizzle-orm";
import type { Queryable } from "./pool";
import { events, turns } from "./schema";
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

export async function jobSpends(db: Queryable, jobs: readonly { id: JobId; attempt: number }[], now: Date): Promise<Map<JobId, JobSpend>> {
  if (jobs.length === 0) return new Map();
  const ids = jobs.map((j) => j.id);
  const turnRows = await db
    .select({
      job: turns.job,
      usd: sql<string | null>`${turnSpendUsd("turns")}`,
      tokens: sql<TurnTokens | null>`case when ${turns.inputTokens} is null then null else json_build_object('input', ${turns.inputTokens}, 'output', ${turns.outputTokens}, 'cacheRead', ${turns.cacheReadTokens}, 'cacheWrite', ${turns.cacheWriteTokens}) end`,
      ran: sql<boolean>`${turns.startedAt} is not null and ${turns.endedAt} is not null`,
    })
    .from(turns)
    .where(inArray(turns.job, ids));
  const streams = jobs.flatMap((j) => [jobStream(j.id), ...Array.from({ length: j.attempt }, (_, i) => attemptStream(j.id, AttemptNumber.parse(i + 1)))]);
  const clockRows = await db
    .select({ stream: events.stream, type: events.type, payload: events.payload, createdAt: events.createdAt })
    .from(events)
    .where(and(inArray(events.stream, streams), inArray(events.type, [...CLOCK_TYPES])))
    .orderBy(events.seq);

  const clocks = new Map<string, SandboxClock>();
  for (const row of clockRows) {
    const spec = specFor(row.type);
    if (!spec) continue;
    const event = { type: row.type, payload: spec.payload.parse(row.payload) } as StoredEvent;
    const key = parseStream(row.stream);
    if (key.kind !== "job" && key.kind !== "attempt") continue;
    const { attempt, facts } = clockFactsOf(event, row.createdAt.getTime(), key.kind === "attempt" ? key.attempt : null);
    if (attempt === null) continue;
    const slot = `${key.job}#${attempt}`;
    clocks.set(slot, facts.reduce(clockWith, clocks.get(slot) ?? NO_SANDBOX_CLOCK));
  }

  const turnsOf = new Map<string, typeof turnRows>();
  for (const t of turnRows) {
    const own = turnsOf.get(t.job);
    if (own) own.push(t);
    else turnsOf.set(t.job, [t]);
  }
  return new Map(
    jobs.map((j) => {
      const model = modelSpendOf((turnsOf.get(j.id) ?? []).map((t) => ({ metering: meteringOf({ costUsd: t.usd === null ? null : Number(t.usd), tokens: t.tokens, unmetered: false }), ran: t.ran })));
      const seconds = Array.from({ length: j.attempt }, (_, i) => computeSeconds(clocks.get(`${j.id}#${i + 1}`) ?? NO_SANDBOX_CLOCK, now.getTime())).reduce((a, b) => a + b, 0);
      return [j.id, { model, computeSeconds: seconds }];
    }),
  );
}
