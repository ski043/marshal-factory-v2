import { sql } from "drizzle-orm";

export const sessionShareUsd = (alias: string) => {
  const turn = sql.identifier(alias);
  return sql`case when ${turn}.session_cost_usd is null then null else greatest(0, ${turn}.session_cost_usd - coalesce((
  select prior.session_cost_usd from turns prior
  where prior.job = ${turn}.job and prior.session_id = ${turn}.session_id and prior.session_cost_usd is not null and (prior.attempt, prior.n) < (${turn}.attempt, ${turn}.n)
  order by prior.attempt desc, prior.n desc limit 1
), 0)) end`;
};

export const turnSpendUsd = (alias: string) => sql`coalesce(${sql.identifier(alias)}.cost_usd, ${sessionShareUsd(alias)})`;
