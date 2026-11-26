import type { BoardRow, JobId, RepoFullName, Stage, TurnKind, TurnOutcome, TurnState } from "@factory/core";
import { sql } from "drizzle-orm";
import type { Queryable } from "./pool";

export const BOARD_LIMIT = 200;

interface Raw extends Record<string, unknown> {
  id: string;
  key: string;
  title: string;
  repo: string;
  stage: Stage;
  stage_at: Date | string;
  attempt: number;
  pr_number: number | null;
  pr_url: string | null;
  cost_usd: number | string | null;
  turn_kind: TurnKind | null;
  turn_state: TurnState | null;
  turn_outcome: TurnOutcome | null;
  turn_since: Date | string | null;
}

/** Every job, newest stage move first: its cost summed over all its turns, and the latest turn of its current attempt. */
export async function listBoard(db: Queryable, limit = BOARD_LIMIT): Promise<BoardRow[]> {
  const result = await db.execute<Raw>(sql`
    select j.id, j.key, j.title, j.repo, j.stage, j.stage_at, j.attempt, j.pr_number, j.pr_url,
      cost.usd as cost_usd, t.kind as turn_kind, t.state as turn_state, t.outcome as turn_outcome,
      coalesce(t.started_at, t.requested_at) as turn_since
    from jobs j
    left join lateral (select kind, state, outcome, started_at, requested_at from turns where job = j.id and attempt = j.attempt order by n desc limit 1) t on true
    left join lateral (select sum(coalesce(cost_usd, session_cost_usd)) as usd from turns where job = j.id) cost on true
    order by j.stage_at desc, j.id
    limit ${limit}`);
  return result.rows.map((r) => ({
    id: r.id as JobId,
    key: r.key,
    title: r.title,
    repo: r.repo as RepoFullName,
    stage: r.stage,
    stageAt: new Date(r.stage_at),
    attempt: r.attempt,
    costUsd: r.cost_usd === null ? null : Number(r.cost_usd),
    pr: r.pr_number !== null && r.pr_url !== null ? { number: r.pr_number, url: r.pr_url } : null,
    turn: r.turn_kind && r.turn_state && r.turn_since ? { kind: r.turn_kind, state: r.turn_state, outcome: r.turn_outcome, since: new Date(r.turn_since) } : null,
  }));
}
