import { describe, expect, test } from "bun:test";
import { BOARD_COLUMNS, boardCard, type BoardRow, NO_ROUNDS } from "./board";
import { JobId, RepoFullName } from "./ids";
import { STAGES } from "./stages";

const row = (over: Partial<BoardRow> = {}): BoardRow => ({
  id: JobId.parse("dashboard:00000000-0000-4000-8000-000000000000"),
  key: "d-abcdefgh",
  title: "Create hello.txt",
  repo: RepoFullName.parse("acme/web"),
  stage: "implementing",
  stageAt: new Date("2026-11-26T10:00:00Z"),
  stageCause: null,
  attempt: 1,
  costUsd: 0.12,
  pr: null,
  turn: null,
  prFailure: null,
  question: null,
  stopRequested: false,
  observed: null,
  rounds: NO_ROUNDS,
  reviews: [],
  reviewTurns: [],
  ...over,
});

const since = new Date("2026-11-26T09:59:00Z");

describe("the board", () => {
  test("BOARD_COLUMNS equals STAGES", () => {
    expect(BOARD_COLUMNS).toEqual(STAGES);
  });

  test("a pending or running turn is live; an ended one is not", () => {
    expect(boardCard(row({ turn: { kind: "start", state: "running", outcome: null, since } })).live).toEqual({ kind: "start", state: "running", since });
    expect(boardCard(row({ turn: { kind: "start", state: "pending", outcome: null, since } })).live).toEqual({ kind: "start", state: "pending", since });
    expect(boardCard(row({ turn: { kind: "start", state: "done", outcome: "done", since } })).live).toBeNull();
  });

  test("a failed job whose last turn failed needs attention with that outcome; a done turn or a working stage needs none", () => {
    expect(boardCard(row({ stage: "failed", turn: { kind: "start", state: "failed", outcome: "failed_sandbox", since } })).attention).toEqual({ kind: "failed", outcome: "failed_sandbox" });
    expect(boardCard(row({ stage: "failed", turn: { kind: "start", state: "done", outcome: "done", since } })).attention).toBeNull();
    expect(boardCard(row({ stage: "implementing", turn: { kind: "start", state: "failed", outcome: "failed_agent", since } })).attention).toBeNull();
  });

  test("a waiting job whose latest turn's PR failed needs attention with the reason; the same failure at another stage needs none", () => {
    const done = { kind: "start", state: "done", outcome: "done", since } as const;
    expect(boardCard(row({ stage: "waiting", turn: done, prFailure: "not_installed" })).attention).toEqual({ kind: "pr_failed", reason: "not_installed" });
    expect(boardCard(row({ stage: "pr", turn: done, prFailure: "not_installed" })).attention).toBeNull();
    expect(boardCard(row({ stage: "waiting", turn: done, prFailure: "no_changes", question: "No PR: the turn changed no files" })).attention, "an open question wins over its PR failure").toEqual({
      kind: "question",
      text: "No PR: the turn changed no files",
    });
    expect(boardCard(row({ stage: "queued", turn: done, question: "Which name?" })).attention, "a question shows only while the job waits").toBeNull();
    expect(boardCard(row({ stage: "waiting", turn: done })).attention).toBeNull();
  });

  test("the card carries no turn row, only live, attention and CI", () => {
    expect(Object.keys(boardCard(row())).sort()).toEqual(["attempt", "attention", "ci", "costUsd", "id", "key", "live", "pr", "repo", "stage", "stageAt", "title"]);
  });

  test("a queued job with no turn is waiting for a slot; once it has a turn it is not", () => {
    expect(boardCard(row({ stage: "queued" })).attention).toEqual({ kind: "slot" });
    expect(boardCard(row({ stage: "queued", turn: { kind: "start", state: "pending", outcome: null, since } })).attention).toBeNull();
  });

  test("a stop shows Stopping until the job is terminal, and an interrupted turn of a working job shows Interrupted", () => {
    const interrupted = { kind: "start", state: "cancelled", outcome: "interrupted", since } as const;
    expect(boardCard(row({ stopRequested: true, turn: { ...interrupted, state: "running", outcome: null } })).attention).toEqual({ kind: "stopping" });
    expect(boardCard(row({ stopRequested: true, stage: "failed", turn: { ...interrupted, outcome: "cancelled" } })).attention).toEqual({ kind: "failed", outcome: "cancelled" });
    expect(boardCard(row({ turn: interrupted })).attention).toEqual({ kind: "interrupted" });
    expect(boardCard(row({ stage: "merged", turn: interrupted })).attention).toBeNull();
  });

  test("an open PR's checks show on the card, and a missing checks grant is a handover, never no CI", () => {
    const pr = { number: 7, url: "https://github.com/acme/web/pull/7" };
    const at = (checks: NonNullable<BoardRow["observed"]>["checks"], headOwned = true) => boardCard(row({ stage: "pr", pr, observed: { state: "open", checks, headOwned, mergeable: "mergeable" } }));
    expect(at({ kind: "read", value: { kind: "pending", names: ["test"] } }).ci).toEqual({ state: "running" });
    expect(at({ kind: "read", value: { kind: "success", names: ["test"] } }).ci).toEqual({ state: "passed" });
    expect(at({ kind: "read", value: { kind: "failure", failed: [{ name: "test", runId: 3 }] } }).ci).toEqual({ state: "failed", names: ["test"] });
    expect(at({ kind: "read", value: { kind: "none" } }).ci).toEqual({ state: "none" });
    const missing = at({ kind: "missing_permission", grant: "checksRead", needs: ["statuses"], detail: "422" });
    expect([missing.ci, missing.attention]).toEqual([null, { kind: "handover", reason: "The App needs Commit statuses read" }]);
    expect(at({ kind: "read", value: { kind: "success", names: [] } }, false).attention).toEqual({ kind: "handover", reason: "The branch has commits the factory did not make." });
  });

  test("red CI after 3 fix rounds, a conflict after 3 conflict rounds, or spend past the cap is a handover with the reason, and rounds left need none", () => {
    const pr = { number: 7, url: "https://github.com/acme/web/pull/7" };
    const red = { state: "open" as const, checks: { kind: "read" as const, value: { kind: "failure" as const, failed: [{ name: "test", runId: 3 }] } }, headOwned: true, mergeable: "mergeable" as const };
    const card = (over: Partial<BoardRow>, cap?: number) => boardCard(row({ stage: "pr", pr, observed: red, ...over }), cap);
    expect(card({ rounds: { ciFix: 2, conflict: 0, review: 0 } }).attention).toBeNull();
    expect(card({ rounds: { ciFix: 3, conflict: 0, review: 0 } }).attention).toEqual({ kind: "handover", reason: "CI still fails after 3 fix rounds: test" });
    expect(card({ costUsd: 0.5 }, 0.25).attention).toEqual({ kind: "handover", reason: "This job has spent its $0.25 cap, so CI fixes stopped." });
    expect(card({ stage: "implementing", rounds: { ciFix: 3, conflict: 0, review: 0 } }).attention, "a fix turn still at work is no handover").toBeNull();
    const green = { ...red, checks: { kind: "read" as const, value: { kind: "success" as const, names: ["test"] } } };
    const conflicting = { ...green, mergeable: "conflicting" as const };
    expect(card({ observed: conflicting, rounds: { ciFix: 0, conflict: 2, review: 0 } }).attention, "a conflict round left needs no handover").toBeNull();
    expect(card({ observed: conflicting, rounds: { ciFix: 0, conflict: 3, review: 0 } }).attention).toEqual({ kind: "handover", reason: "The pull request still conflicts with main after 3 conflict rounds." });
    const asked = { id: 9, by: "jan", human: true, state: "changes_requested" as const, at: "2026-11-26T11:00:00.000Z", body: "Rename it." };
    const fiveDone = Array.from({ length: 5 }, (_, i) => ({ cause: { kind: "changes" as const, from: "review" as const, review: 100 + i }, requestedAt: new Date("2026-11-26T10:30:00Z") }));
    const atCap = { observed: green, rounds: { ciFix: 0, conflict: 0, review: 5 }, reviewTurns: fiveDone };
    expect(card({ ...atCap, reviews: [asked] }).attention, "an unanswered review past the cap").toEqual({ kind: "handover", reason: "The review loop gave up after 5 rounds." });
    expect(card({ ...atCap, reviews: [] }).attention, "the cap with no review waiting is no handover").toBeNull();
    expect(card({ ...atCap, reviews: [asked, { ...asked, id: 10, state: "approved", body: "" }] }).attention, "an approval cleared the request").toBeNull();
  });

  test("a job the PR-closed ladder failed shows Closed on GitHub, and a merged job shows no CI", () => {
    const closed = boardCard(row({ stage: "failed", stageCause: "closed", turn: { kind: "start", state: "done", outcome: "interrupted", since } }));
    expect(closed.attention).toEqual({ kind: "closed" });
    expect(boardCard(row({ stage: "merged", observed: { state: "merged", checks: { kind: "read", value: { kind: "success", names: [] } }, headOwned: true, mergeable: "unknown" } })).ci).toBeNull();
  });
});
