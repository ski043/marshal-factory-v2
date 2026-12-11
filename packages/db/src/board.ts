import { ActorId, type BoardRow, boardCard, parseSummary, causeOf, type CommandFact, commandsOf, INBOX_FAILED_MAX_AGE_MS, inboxItemOf, NO_COMMANDS, type ItemKey, type RetryRow, type WatchRow, type ChecksAtHead, type DecisionRow, type HarnessId, type JobId, NO_JOB_SPEND, type Readable, type RepoFullName, type Stage, TurnId, type TurnKind, type TurnOutcome, type TurnState } from "@factory/core";
import { commandEnded, commandRequested, commandStarted, prDispatched, sandboxReleased, prFailed, prOpened, StoredPrFailure, turnRequested, workspaceSetUp } from "@factory/events";
import { type SQL, sql } from "drizzle-orm";
import type { Queryable } from "./pool";
import { type QuestionRow, questionOf } from "./question";
import { jobSpends } from "./spend";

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
  harness: HarnessId;
  pr_number: number | null;
  pr_url: string | null;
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
  driver: string | null;
  driver_since: Date | string | null;
  driver_active_at: Date | string | null;
  turns: number;
  command_facts: RawCommandFact[] | null;
  sandbox_live: boolean;
  pr_pushing: boolean;
  setup_step: string | null;
  setup_exit_code: number | null;
  evidence: unknown;
  pr_head: string | null;
}

interface RawCommandFact {
  type: string;
  turn: string | null;
  id: string | null;
  text: string | null;
  by: string | null;
  outcome: string | null;
  exit_code: number | null;
  reason: string | null;
  run_id: string | null;
}

const COMMAND_FACT_TYPES = [turnRequested.type, prOpened.type, prFailed.type, commandRequested.type, commandStarted.type, commandEnded.type];

function commandFactOf(raw: RawCommandFact): CommandFact {
  switch (raw.type) {
    case turnRequested.type:
      return { kind: "turn_requested", turn: TurnId.parse(raw.turn) };
    case prOpened.type:
      return { kind: "pr_settled", turn: TurnId.parse(raw.turn), failure: null };
    case prFailed.type:
      return { kind: "pr_settled", turn: TurnId.parse(raw.turn), failure: StoredPrFailure.parse(raw.reason) };
    case commandRequested.type: {
      const { id, text, by } = commandRequested.payload.pick({ id: true, text: true, by: true }).parse({ id: raw.id, text: raw.text, by: raw.by });
      return { kind: "command_requested", id, text, by };
    }
    case commandStarted.type: {
      const { id, run_id } = commandStarted.payload.parse({ id: raw.id, run_id: raw.run_id });
      return { kind: "command_started", id, runId: run_id };
    }
    default: {
      const { id, outcome, exit_code } = commandEnded.payload.pick({ id: true, outcome: true, exit_code: true }).parse({ id: raw.id, outcome: raw.outcome, exit_code: raw.exit_code });
      return { kind: "command_ended", id, outcome, exitCode: exit_code };
    }
  }
}

const mayNeedAPerson = (now: Date) => sql`((j.stage = 'failed' and j.stage_at >= ${new Date(now.getTime() - INBOX_FAILED_MAX_AGE_MS)}) or j.stage = 'waiting' or (j.stage = 'pr' and j.decision is not null) or (j.stage = 'merged' and m.watch_state = 'revert_failed') or t.outcome = 'interrupted' or j.driver is not null)`;

/** The newest `limit` jobs, plus every older job with an inbox item, so the result can pass `limit`. */
export async function listBoard(db: Queryable, limit = BOARD_LIMIT, now = new Date()): Promise<BoardRow[]> {
  const newest = await readRows(db, sql`true`, limit);
  const listed = new Set(newest.map((row) => row.id));
  const older = (await readRows(db, mayNeedAPerson(now), null)).filter((row) => !listed.has(row.id) && inboxItemOf(boardCard({ ...row, spend: NO_JOB_SPEND }, now), now) !== null);
  return withSpend(db, [...newest, ...older]);
}

/** One job's board row. recordIntent reads it under the jobs row lock to ask jobActions, so the page and the intent agree. */
export async function loadBoardRow(db: Queryable, job: JobId): Promise<BoardRow | null> {
  const [row] = await withSpend(db, await readRows(db, sql`j.id = ${job}`, 1));
  return row ?? null;
}

async function withSpend(db: Queryable, rows: Omit<BoardRow, "spend">[]): Promise<BoardRow[]> {
  const spends = await jobSpends(db, rows);
  return rows.map((row) => ({ ...row, spend: spends.get(row.id) ?? NO_JOB_SPEND }));
}

async function readRows(db: Queryable, where: SQL, limit: number | null): Promise<Omit<BoardRow, "spend">[]> {
  const result = await db.execute<Raw>(sql`
    select j.id, j.key, j.title, j.repo, j.stage, j.stage_at, j.stage_event_id, j.attempt, j.harness, j.pr_number, j.pr_url, j.pr_head, j.evidence, j.pr_state, j.checks, j.pr_head_owned, j.pr_mergeable, j.decision, j.merging, j.retry, j.dismissed_item, j.driver, j.driver_since, j.driver_active_at, cmd.facts as command_facts,
      (select count(*)::int from turns where job = j.id and attempt = j.attempt) as turns,
      t.id as turn_id, t.kind as turn_kind, t.state as turn_state, t.outcome as turn_outcome,
      coalesce(t.started_at, t.requested_at) as turn_since, case when pr.type = ${prFailed.type} then pr.reason end as pr_failure,
      coalesce((
        select count(*) filter (where e.type = ${prDispatched.type}) > count(*) filter (where e.type = ${prFailed.type}) and count(*) filter (where e.type = ${prOpened.type}) = 0
        from events e where e.stream = 'attempt:' || j.id || '#' || j.attempt and e.payload->>'turn_id' = t.id and e.type in (${prDispatched.type}, ${prFailed.type}, ${prOpened.type})
      ), false) as pr_pushing,
      j.question, j.stop_requested_at is not null as stop_requested,
      coalesce(a.sandbox_id is not null and a.workspace_path is not null and not exists (
        select 1 from events r where r.stream = 'job:' || j.id and r.type = ${sandboxReleased.type} and (r.payload->>'attempt')::int = j.attempt
      ), false) as sandbox_live,
      m.at as merged_at, m.watch_state, m.watch_detail, m.revert_number, m.revert_retried,
      su.step as setup_step, su.exit_code as setup_exit_code
    from jobs j
    left join attempts a on a.job = j.id and a.n = j.attempt
    left join merges m on m.job = j.id and m.attempt = j.attempt and m.via = 'factory' 
    left join lateral (select id, kind, state, outcome, started_at, requested_at from turns where job = j.id and attempt = j.attempt order by n desc limit 1) t on true
    left join lateral (
      select e.type, e.payload->>'reason' as reason from events e
      where e.stream = 'attempt:' || j.id || '#' || j.attempt and e.type in (${prDispatched.type}, ${prFailed.type}, ${prOpened.type}) and e.payload->>'turn_id' = t.id
      order by e.stream_version desc limit 1
    ) pr on true
    left join lateral (
      select jsonb_agg(jsonb_build_object('type', e.type, 'turn', e.payload->>'turn_id', 'id', e.payload->>'id', 'text', e.payload->>'text', 'by', e.payload->>'by', 'outcome', e.payload->>'outcome', 'exit_code', e.payload->'exit_code', 'reason', e.payload->>'reason', 'run_id', e.payload->>'run_id') order by e.stream_version) as facts
      from events e
      where e.stream = 'attempt:' || j.id || '#' || j.attempt and e.type in (${sql.join(COMMAND_FACT_TYPES.map((type) => sql`${type}`), sql`, `)})
        and exists (select 1 from events c where c.stream = 'attempt:' || j.id || '#' || j.attempt and c.type = ${commandRequested.type})
    ) cmd on true
    left join lateral (
      select e.payload->>'step' as step, (e.payload->>'exit_code')::int as exit_code from events e
      where j.stage = 'failed' and e.stream = 'attempt:' || j.id || '#' || j.attempt and e.type = ${workspaceSetUp.type} and e.payload->>'ok' = 'false'
      limit 1
    ) su on true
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
    harness: r.harness,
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
    driver: r.driver && r.driver_since && r.driver_active_at ? { by: ActorId.parse(r.driver), since: new Date(r.driver_since), activeAt: new Date(r.driver_active_at) } : null,
    turns: r.turns,
    commands: r.command_facts ? commandsOf(r.command_facts.map(commandFactOf)) : NO_COMMANDS,
    sandboxLive: r.sandbox_live,
    prPushing: r.pr_pushing,
    setupFailure: r.setup_step === null ? null : { step: r.setup_step, exitCode: r.setup_exit_code },
    evidence: parseSummary(r.evidence),
    prHead: r.pr_head,
  }));
}

function questionOfRow(row: QuestionRow | null): BoardRow["question"] {
  const question = questionOf(row);
  return question && { id: question.id, text: question.text, options: question.options };
}
