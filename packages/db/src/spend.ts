import { sql } from "drizzle-orm";

/**
 * An agent reports its session's cumulative cost, and a resumed turn carries the session on, so a turn's own share is
 * its report less the report of the latest earlier turn in the same session. Both expressions read the outer `turns` row.
 */
export const sessionShareUsd = sql`case when turns.session_cost_usd is null then null else greatest(0, turns.session_cost_usd - coalesce((
  select prior.session_cost_usd from turns prior
  where prior.job = turns.job and prior.session_id = turns.session_id and prior.session_cost_usd is not null and (prior.attempt, prior.n) < (turns.attempt, turns.n)
  order by prior.attempt desc, prior.n desc limit 1
), 0)) end`;

export const turnSpendUsd = sql`coalesce(turns.cost_usd, ${sessionShareUsd})`;
