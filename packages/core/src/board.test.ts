import { describe, expect, test } from "bun:test";
import { type ActionState, BOARD_COLUMNS, boardCard, type BoardRow, type DecisionRow, jobActions } from "./board";
import { ROLES } from "./actors";
import { MAX_ATTEMPTS } from "./retry";
import { JobId, RepoFullName, TurnId } from "./ids";
import { agentQuestionId } from "./questions";

const TURN = TurnId.parse("t-0000000000000001");
import { STAGES } from "./stages";

const row = (over: Partial<BoardRow> = {}): BoardRow => ({
  id: JobId.parse("dashboard:00000000-0000-4000-8000-000000000000"),
  key: "d-abcdefgh",
  title: "Create hello.txt",
  repo: RepoFullName.parse("acme/web"),
  stage: "implementing",
  stageAt: new Date("2026-11-26T10:00:00Z"),
  stageCause: null,
  stageEventId: null,
  attempt: 1,
  costUsd: 0.12,
  pr: null,
  turn: null,
  prFailure: null,
  question: null,
  stopRequested: false,
  prState: null,
  observed: null,
  decision: null,
  merging: null,
  watch: null,
  retry: null,
  dismissedItem: null,
  ...over,
});

const OWNER = { role: "owner" } as const;

const state = (over: Partial<ActionState> = {}): ActionState => ({
  stage: "pr",
  attempt: 1,
  stopRequested: false,
  prState: "open",
  decision: null,
  merging: null,
  watch: null,
  retryOpen: false,
  dismissible: null,
  ...over,
});

const since = new Date("2026-11-26T09:59:00Z");

describe("the board", () => {
  test("BOARD_COLUMNS equals STAGES", () => {
    expect(BOARD_COLUMNS).toEqual(STAGES);
  });

  test("a pending or running turn is live; an ended one is not", () => {
    expect(boardCard(row({ turn: { id: TURN, kind: "start", state: "running", outcome: null, since } })).live).toEqual({ kind: "start", state: "running", since });
    expect(boardCard(row({ turn: { id: TURN, kind: "start", state: "pending", outcome: null, since } })).live).toEqual({ kind: "start", state: "pending", since });
    expect(boardCard(row({ turn: { id: TURN, kind: "start", state: "done", outcome: "done", since } })).live).toBeNull();
  });

  test("a failed job whose last turn failed needs attention with that outcome; a done turn or a working stage needs none", () => {
    expect(boardCard(row({ stage: "failed", turn: { id: TURN, kind: "start", state: "failed", outcome: "failed_sandbox", since } })).attention).toEqual({ kind: "failed", outcome: "failed_sandbox" });
    expect(boardCard(row({ stage: "failed", turn: { id: TURN, kind: "start", state: "done", outcome: "done", since } })).attention).toBeNull();
    expect(boardCard(row({ stage: "implementing", turn: { id: TURN, kind: "start", state: "failed", outcome: "failed_agent", since } })).attention).toBeNull();
  });

  test("a waiting job whose latest turn's PR failed needs attention with the reason; the same failure at another stage needs none", () => {
    const done = { id: TURN, kind: "start", state: "done", outcome: "done", since } as const;
    const noChanges = { id: agentQuestionId(TURN, 1), text: "No PR: the turn changed no files", options: [] };
    expect(boardCard(row({ stage: "waiting", turn: done, prFailure: "not_installed" })).attention).toEqual({ kind: "pr_failed", reason: "not_installed", turn: TURN });
    expect(boardCard(row({ stage: "pr", turn: done, prFailure: "not_installed" })).attention).toBeNull();
    expect(boardCard(row({ stage: "waiting", turn: done, prFailure: "no_changes", question: noChanges })).attention, "an open question wins over its PR failure").toEqual({ kind: "question", ...noChanges });
    expect(boardCard(row({ stage: "queued", turn: done, question: { ...noChanges, text: "Which name?" } })).attention, "a question shows only while the job waits").toBeNull();
    expect(boardCard(row({ stage: "waiting", turn: done })).attention).toBeNull();
  });

  test("the card carries no turn row, only live, attention, CI and the state jobActions reads", () => {
    expect(Object.keys(boardCard(row())).sort()).toEqual(["acts", "attempt", "attention", "ci", "costUsd", "id", "key", "live", "dismissedItem", "pr", "repo", "stage", "stageAt", "stageCause", "stageEventId", "title"].sort());
  });

  test("a queued job with no turn is waiting for a slot; once it has a turn it is not", () => {
    expect(boardCard(row({ stage: "queued" })).attention).toEqual({ kind: "slot" });
    expect(boardCard(row({ stage: "queued", turn: { id: TURN, kind: "start", state: "pending", outcome: null, since } })).attention).toBeNull();
  });

  test("a stop shows Stopping until the job is terminal, and an interrupted turn of a working job shows Interrupted", () => {
    const interrupted = { id: TURN, kind: "start", state: "cancelled", outcome: "interrupted", since } as const;
    expect(boardCard(row({ stopRequested: true, turn: { ...interrupted, state: "running", outcome: null } })).attention).toEqual({ kind: "stopping" });
    expect(boardCard(row({ stopRequested: true, stage: "failed", turn: { ...interrupted, outcome: "cancelled" } })).attention).toEqual({ kind: "failed", outcome: "cancelled" });
    expect(boardCard(row({ turn: interrupted })).attention).toEqual({ kind: "interrupted", turn: TURN });
    expect(boardCard(row({ stage: "merged", turn: interrupted })).attention).toBeNull();
  });

  test("an open PR's checks show on the card, and its attention is the recorded decision: blockers first, then reasons", () => {
    const pr = { number: 7, url: "https://github.com/acme/web/pull/7" };
    const observed = (checks: NonNullable<BoardRow["observed"]>["checks"]) => ({ state: "open" as const, checks, headOwned: true, mergeable: "mergeable" as const });
    const at = (checks: NonNullable<BoardRow["observed"]>["checks"], decision: DecisionRow | null = null) => boardCard(row({ stage: "pr", pr, observed: observed(checks), decision }));
    expect(at({ kind: "read", value: { kind: "pending", names: ["test"] } }).ci).toEqual({ state: "running" });
    expect(at({ kind: "read", value: { kind: "success", names: ["test"] } }).ci).toEqual({ state: "passed" });
    expect(at({ kind: "read", value: { kind: "failure", failed: [{ name: "test", runId: 3 }] } }).ci).toEqual({ state: "failed", names: ["test"] });
    expect(at({ kind: "read", value: { kind: "none" } }).ci).toEqual({ state: "none" });
    type Checks = NonNullable<BoardRow["observed"]>["checks"];
    const missing: Checks = { kind: "missing_permission", grant: "checksRead", needs: ["statuses"], detail: "422" };
    const handover: DecisionRow = { headSha: "a".repeat(40), outcome: "handover", blockers: ["The App needs Commit statuses read."], reasons: ["The agent didn't report an assessment."] };
    expect([at(missing).ci, at(missing, handover).attention]).toEqual([null, { kind: "handover", reason: "The App needs Commit statuses read.", headSha: "a".repeat(40) }]);
    const green: Checks = { kind: "read", value: { kind: "success", names: ["test"] } };
    expect(at(green, { headSha: "a".repeat(40), outcome: "handover", blockers: [], reasons: ["No CI ran on this repo. A human must review."] }).attention).toEqual({ kind: "handover", reason: "No CI ran on this repo. A human must review.", headSha: "a".repeat(40) });
    expect(at(green, { headSha: "a".repeat(40), outcome: "would_merge", blockers: [], reasons: [] }).attention).toEqual({ kind: "would_merge", headSha: "a".repeat(40) });
    expect(at(green, { headSha: "a".repeat(40), outcome: "pending", blockers: ["Checks are still running on the latest commit."], reasons: [] }).attention, "pending is no handover").toBeNull();
    expect(boardCard(row({ stage: "pr", pr, observed: observed(green), decision: { headSha: "a".repeat(40), outcome: "would_merge", blockers: [], reasons: [] }, merging: "merge:j:a:r1" })).attention).toEqual({ kind: "merging" });
    expect(boardCard(row({ stage: "implementing", pr, observed: observed(green), decision: handover })).attention, "a loop turn at work shows no handover").toBeNull();
  });

  test("jobActions keeps Phase 2's Merge answer for every Phase 2 fixture, and names the reason it is not offered", () => {
    const head = "a".repeat(40);
    const offer = (over: Partial<ActionState> = {}) => jobActions(state({ decision: { headSha: head, blockers: [] }, ...over }), OWNER).merge;
    expect(offer()).toEqual({ headSha: head });
    expect(offer({ decision: { headSha: head, blockers: ["Checks are still running on the latest commit."] } })).toEqual({ no: "not_offered" });
    expect(offer({ merging: `merge:dashboard:j1:${head}:r1` }), "an open approval or merge effect").toEqual({ no: "merging" });
    expect(offer({ decision: null })).toEqual({ no: "not_offered" });
    expect(offer({ prState: "merged" })).toEqual({ no: "not_offered" });
    expect(offer({ stage: "implementing" })).toEqual({ no: "not_offered" });
    expect(offer({ stopRequested: true })).toEqual({ no: "stopping" });
  });

  test("a job the PR-closed ladder failed shows Closed on GitHub, and a merged job shows no CI", () => {
    const closed = boardCard(row({ stage: "failed", stageCause: "closed", turn: { id: TURN, kind: "start", state: "done", outcome: "interrupted", since } }));
    expect(closed.attention).toEqual({ kind: "closed" });
    expect(boardCard(row({ stage: "merged", observed: { state: "merged", checks: { kind: "read", value: { kind: "success", names: [] } }, headOwned: true, mergeable: "unknown" } })).ci).toBeNull();
  });

  test("a factory merge shows its watch on the card: Watching until the window ends, Reverted #n, or the failed revert, and Retry revert is offered once", () => {
    const at = new Date("2026-11-27T10:00:00Z");
    const merged = (watch: BoardRow["watch"], now = new Date("2026-11-27T10:05:00Z")) => boardCard(row({ stage: "merged", watch }), now).attention;
    const watch = { at, state: null, detail: null, revertNumber: null, retried: false };
    expect(merged(watch)).toEqual({ kind: "watching", until: new Date("2026-11-27T11:00:00Z") });
    expect(merged(watch, new Date("2026-11-27T11:00:00Z")), "a watch that never ended shows nothing past its window").toBeNull();
    expect(merged({ ...watch, state: "reverting" })).toEqual({ kind: "reverting" });
    expect(merged({ ...watch, state: "reverted", revertNumber: 14 })).toEqual({ kind: "reverted", number: 14 });
    expect(merged({ ...watch, state: "revert_failed", detail: "FORBIDDEN" })).toEqual({ kind: "revert_failed", reason: "FORBIDDEN", retried: false });
    expect(merged({ ...watch, state: "retrying", retried: true })).toEqual({ kind: "reverting" });
    expect(merged({ ...watch, state: "red_preexisting" })).toEqual({ kind: "red_preexisting" });
    expect(merged({ ...watch, state: "green" })).toBeNull();
    expect(merged(null), "a human merge has no watch").toBeNull();

    const retry = (over: Partial<ActionState>) => jobActions(state({ stage: "merged", prState: "merged", watch: { state: "revert_failed", retried: false }, ...over }), OWNER).retryRevert;
    expect(retry({})).toBe(true);
    expect(retry({ watch: { state: "revert_failed", retried: true } })).toEqual({ no: "not_offered" });
    expect(retry({ watch: { state: "reverted", retried: false } })).toEqual({ no: "not_offered" });
    expect(retry({ watch: null })).toEqual({ no: "not_offered" });
  });

  test("retryJob is offered only on a failed job with no open request, and each refusal names its reason", () => {
    const retry = (over: Partial<ActionState>) => jobActions(state({ stage: "failed", prState: "closed", ...over }), OWNER).retryJob;
    expect(retry({})).toBe(true);
    expect(retry({ attempt: MAX_ATTEMPTS - 1 })).toBe(true);
    for (const stage of ["queued", "triage", "implementing", "waiting", "pr", "merged"] as const) expect(retry({ stage }), stage).toEqual({ no: "not_failed" });
    expect(retry({ attempt: MAX_ATTEMPTS })).toEqual({ no: "too_many_attempts" });
    expect(retry({ retryOpen: true })).toEqual({ no: "retry_open" });
    expect(retry({ stage: "merged", retryOpen: true }), "a merged job's open request is void").toEqual({ no: "not_failed" });
  });

  test("every role the contract lets act is offered the same answers, so no role refusal hides a state refusal", () => {
    for (const role of ROLES) {
      expect(jobActions(state({ stage: "failed" }), { role }).retryJob, role).toBe(true);
      expect(jobActions(state({ decision: { headSha: "b".repeat(40), blockers: [] } }), { role }).merge, role).toEqual({ headSha: "b".repeat(40) });
    }
  });

  test("the card of a retried job shows attempt 2 and the job total, and carries the state jobActions reads", () => {
    const card = boardCard(row({ stage: "queued", attempt: 2, costUsd: 1.75, stopRequested: true, retry: null, turn: null }));
    expect(card.attempt).toBe(2);
    expect(card.costUsd, "the cost of every attempt's turns").toBe(1.75);
    expect(card.acts).toEqual({ stage: "queued", attempt: 2, stopRequested: true, prState: null, decision: null, merging: null, watch: null, retryOpen: false, dismissible: null });
    const open = boardCard(row({ stage: "failed", retry: { requestId: crypto.randomUUID(), from: 1, note: "use the v2 API", by: "user:owner" } }));
    expect(open.acts.retryOpen).toBe(true);
    expect(jobActions(open.acts, OWNER).retryJob).toEqual({ no: "retry_open" });
  });
});
