import { describe, expect, test } from "bun:test";
import { BOARD_COLUMNS, boardCard, type BoardRow } from "./board";
import { JobId, RepoFullName } from "./ids";
import { STAGES } from "./stages";

const row = (over: Partial<BoardRow> = {}): BoardRow => ({
  id: JobId.parse("dashboard:00000000-0000-4000-8000-000000000000"),
  key: "d-abcdefgh",
  title: "Create hello.txt",
  repo: RepoFullName.parse("acme/web"),
  stage: "implementing",
  stageAt: new Date("2026-11-26T10:00:00Z"),
  attempt: 1,
  costUsd: 0.12,
  pr: null,
  turn: null,
  prFailure: null,
  question: null,
  stopRequested: false,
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

  test("the card carries no turn row, only live and attention", () => {
    expect(Object.keys(boardCard(row())).sort()).toEqual(["attempt", "attention", "costUsd", "id", "key", "live", "pr", "repo", "stage", "stageAt", "title"]);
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
});
