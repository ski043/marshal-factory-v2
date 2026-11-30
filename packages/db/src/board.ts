import { type BoardRow, boardCard, causeOf, inboxItemOf, type ItemKey, type RetryRow, type WatchRow, type ChecksAtHead, type DecisionRow, type JobId, type Readable, type RepoFullName, type Stage, type TurnId, type TurnKind, type TurnOutcome, type TurnState } from "@factory/core";
import { prDispatched, prFailed, prOpened, StoredPrFailure } from "@factory/events";
import { type SQL, sql } from "drizzle-orm";
import type { Queryable } from "./pool";
import { type QuestionRow, questionOf } from "./question";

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
  turn_id: TurnId | null;
  turn_kind: TurnKind | null;
  turn_state: TurnState | null;
  turn_outcome: TurnOutcome | null;
  turn_since: Date | string | null;
  pr_failure: string | null;
  question: QuestionRow | null;
  stop_requested: boolean;
  pr_state: "open" | "closed" | "merged" | null;
  checks: Readable<ChecksAtHead> | null;
  pr_head_owned: boolean | null;
  pr_mergeable: "mergeable" | "conflicting" | "unknown" | null;
  decision: DecisionRow | null;
  merging: string | null;
  merged_at: Date | string | null;
  watch_state: WatchRow["state"];
  watch_detail: string | null;
  revert_number: number | null;
  revert_retried: boolean | null;
  retry: RetryRow | null;
  dismissed_item: ItemKey | null;
}

/** Rows that may hold an inbox item: a wider net than inboxItemOf, which decides. */
const MAY_NEED_A_PERSON = sql`(j.stage in ('failed', 'waiting') or (j.stage = 'pr' and j.decision is not null) or (j.stage = 'merged' and m.watch_state = 'revert_failed') or t.outcome = 'interrupted')`;

/** The newest `limit` jobs, plus every older job with an inbox item, so the inbox and its badge never undercount. */
export async function listBoard(db: Queryable, limit = BOARD_LIMIT): Promise<BoardRow[]> {
  const newest = await readRows(db, sql`true`, limit);
  const listed = new Set(newest.map((row) => row.id));
  const older = (await readRows(db, MAY_NEED_A_PERSON, null)).filter((row) => !listed.has(row.id) && inboxItemOf(boardCard(row)) !== null);
  return [...newest, ...older];
}

/** One job's board row. recordIntent reads it under the jobs row lock to ask jobActions, so the page and the intent agree. */
export async function loadBoardRow(db: Queryable, job: JobId): Promise<BoardRow | null> {
  const [row] = await readRows(db, sql`j.id = ${job}`, 1);
  return row ?? null;
}

async function readRows(db: Queryable, where: SQL, limit: number | null): Promise<BoardRow[]> {
  const result = await db.execute<Raw>(sql`
    select j.id, j.key, j.title, j.repo, j.stage, j.stage_at, j.stage_event_id, j.attempt, j.pr_number, j.pr_url, j.pr_state, j.checks, j.pr_head_owned, j.pr_mergeable, j.decision, j.merging, j.retry, j.dismissed_item,
      cost.usd as cost_usd, t.id as turn_id, t.kind as turn_kind, t.state as turn_state, t.outcome as turn_outcome,
      coalesce(t.started_at, t.requested_at) as turn_since, case when pr.type = ${prFailed.type} then pr.reason end as pr_failure,
      j.question, j.stop_requested_at is not null as stop_requested,
      m.at as merged_at, m.watch_state, m.watch_detail, m.revert_number, m.revert_retried
    from jobs j
    left join merges m on m.job = j.id and m.attempt = j.attempt and m.via = 'factory' 
    left join lateral (select id, kind, state, outcome, started_at, requested_at from turns where job = j.id and attempt = j.attempt order by n desc limit 1) t on true
    left join lateral (select sum(coalesce(cost_usd, session_cost_usd)) as usd from turns where job = j.id) cost on true
    left join lateral (
      select e.type, e.payload->>'reason' as reason from events e
      where e.stream = 'attempt:' || j.id || '#' || j.attempt and e.type in (${prDispatched.type}, ${prFailed.type}, ${prOpened.type}) and e.payload->>'turn_id' = t.id
      order by e.stream_version desc limit 1
    ) pr on true
    where ${where}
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
    stageEventId: r.stage_event_id,
    attempt: r.attempt,
    costUsd: r.cost_usd === null ? null : Number(r.cost_usd),
    pr: r.pr_number !== null && r.pr_url !== null ? { number: r.pr_number, url: r.pr_url } : null,
    turn: r.turn_id && r.turn_kind && r.turn_state && r.turn_since ? { id: r.turn_id, kind: r.turn_kind, state: r.turn_state, outcome: r.turn_outcome, since: new Date(r.turn_since) } : null,
    prFailure: r.pr_failure === null ? null : StoredPrFailure.parse(r.pr_failure),
    question: questionOfRow(r.question),
    stopRequested: r.stop_requested,
    prState: r.pr_state,
    observed: r.pr_state && r.checks ? { state: r.pr_state, checks: r.checks, headOwned: r.pr_head_owned ?? true, mergeable: r.pr_mergeable ?? "unknown" } : null,
    decision: r.decision,
    merging: r.merging,
    watch: r.merged_at === null ? null : { at: new Date(r.merged_at), state: r.watch_state, detail: r.watch_detail, revertNumber: r.revert_number, retried: r.revert_retried ?? false },
    retry: r.retry,
    dismissedItem: r.dismissed_item,
  }));
}

function questionOfRow(row: QuestionRow | null): BoardRow["question"] {
  const question = questionOf(row);
  return question && { id: question.id, text: question.text, options: question.options };
}
