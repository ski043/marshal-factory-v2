import { type BoardRow, causeOf, type ChecksAtHead, type JobId, type LoopRounds, type PrSnapshot, TurnCause, type Readable, type RepoFullName, type Stage, type TurnKind, type TurnOutcome, type TurnState } from "@factory/core";
import { prDispatched, prFailed, prObserved, prOpened, StoredPrFailure, turnRequested } from "@factory/events";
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
  stage_event_id: string | null;
  attempt: number;
  pr_number: number | null;
  pr_url: string | null;
  cost_usd: number | string | null;
  turn_kind: TurnKind | null;
  turn_state: TurnState | null;
  turn_outcome: TurnOutcome | null;
  turn_since: Date | string | null;
  pr_failure: string | null;
  question: string | null;
  stop_requested: boolean;
  pr_state: "open" | "closed" | "merged" | null;
  checks: Readable<ChecksAtHead> | null;
  pr_head_owned: boolean | null;
  pr_mergeable: "mergeable" | "conflicting" | "unknown" | null;
  rounds: LoopRounds;
  reviews: PrSnapshot["reviews"] | null;
  review_turns: { cause: unknown; at: string }[] | null;
}

export async function listBoard(db: Queryable, limit = BOARD_LIMIT): Promise<BoardRow[]> {
  const result = await db.execute<Raw>(sql`
    select j.id, j.key, j.title, j.repo, j.stage, j.stage_at, j.stage_event_id, j.attempt, j.pr_number, j.pr_url, j.pr_state, j.checks, j.pr_head_owned, j.pr_mergeable, j.rounds, rv.reviews, rt.review_turns,
      cost.usd as cost_usd, t.kind as turn_kind, t.state as turn_state, t.outcome as turn_outcome,
      coalesce(t.started_at, t.requested_at) as turn_since, case when pr.type = ${prFailed.type} then pr.reason end as pr_failure,
      j.question->>'text' as question, j.stop_requested_at is not null as stop_requested
    from jobs j
    left join lateral (select id, kind, state, outcome, started_at, requested_at from turns where job = j.id and attempt = j.attempt order by n desc limit 1) t on true
    left join lateral (select sum(coalesce(cost_usd, session_cost_usd)) as usd from turns where job = j.id) cost on true
    left join lateral (
      select e.type, e.payload->>'reason' as reason from events e
      where e.stream = 'attempt:' || j.id || '#' || j.attempt and e.type in (${prDispatched.type}, ${prFailed.type}, ${prOpened.type}) and e.payload->>'turn_id' = t.id
      order by e.stream_version desc limit 1
    ) pr on true
    left join lateral (
      select e.payload->'observation'->'reviews' as reviews from events e
      where j.stage = 'pr' and e.stream = 'job:' || j.id and e.type = ${prObserved.type} and (e.payload->>'attempt')::int = j.attempt
      order by e.stream_version desc limit 1
    ) rv on true
    left join lateral (
      select jsonb_agg(jsonb_build_object('cause', e.payload->'cause', 'at', e.created_at) order by e.stream_version) as review_turns from events e
      where j.stage = 'pr' and e.stream = 'attempt:' || j.id || '#' || j.attempt and e.type = ${turnRequested.type} and e.payload->'cause'->>'from' = 'review'
    ) rt on true
    order by j.stage_at desc, j.id
    limit ${limit}`);
  return result.rows.map((r) => ({
    id: r.id as JobId,
    key: r.key,
    title: r.title,
    repo: r.repo as RepoFullName,
    stage: r.stage,
    stageAt: new Date(r.stage_at),
    stageCause: r.stage_event_id === null ? null : causeOf(r.stage_event_id),
    attempt: r.attempt,
    costUsd: r.cost_usd === null ? null : Number(r.cost_usd),
    pr: r.pr_number !== null && r.pr_url !== null ? { number: r.pr_number, url: r.pr_url } : null,
    turn: r.turn_kind && r.turn_state && r.turn_since ? { kind: r.turn_kind, state: r.turn_state, outcome: r.turn_outcome, since: new Date(r.turn_since) } : null,
    prFailure: r.pr_failure === null ? null : StoredPrFailure.parse(r.pr_failure),
    question: r.question,
    stopRequested: r.stop_requested,
    observed: r.pr_state && r.checks ? { state: r.pr_state, checks: r.checks, headOwned: r.pr_head_owned ?? true, mergeable: r.pr_mergeable ?? "unknown" } : null,
    rounds: r.rounds,
    reviews: r.reviews ?? [],
    reviewTurns: (r.review_turns ?? []).map((t) => ({ cause: TurnCause.parse(t.cause), requestedAt: new Date(t.at) })),
  }));
}
