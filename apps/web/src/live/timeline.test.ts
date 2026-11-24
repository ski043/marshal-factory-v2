import { RepoFullName, TurnId } from "@factory/core";
import type { FeedEvent } from "@factory/db";
import { parseLine, type StoredEvent } from "@factory/events";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EMPTY_VIEW, foldFeed, jobCost, latestTurn } from "./timeline";

const TURN = TurnId.parse("turn_a");
const FIXTURE = fileURLToPath(new URL("../../../../packages/testing/fixtures/acp/claude-0.110.1-turn.events.jsonl", import.meta.url));

let seq = 0;
const at = (event: StoredEvent, stream: FeedEvent["stream"] = "turn"): FeedEvent => {
  seq++;
  return { cursor: `100-${seq}`, at: new Date(1_700_000_000_000 + seq).toISOString(), stream, turn: stream === "job" ? null : TURN, streamVersion: seq, event };
};
const claimed = () => [
  at({ type: "job.claimed", payload: { key: "d-abc", title: "Create hello.txt", repo: RepoFullName.parse("acme/web") } }, "job"),
  at({ type: "turn.requested", payload: { turn_id: TURN, n: 1, kind: "start", prompt: "Create hello.txt\nwith a greeting", model: null } }, "attempt"),
];
const part = (id: string, n: number, text: string) => at({ type: "agent.message", payload: { message_id: id, part: n, role: "assistant", text } });

describe("foldTimeline", () => {
  test("message parts m1#0 and m1#1 become one message; a replayed m1#1 with the same cursor is dropped", () => {
    const events = [...claimed(), part("m1", 0, "Hello, "), part("m1", 1, "world.")];
    const view = foldFeed(EMPTY_VIEW, events);
    const again = foldFeed(view, [events.at(-1)!]);
    expect(again).toBe(view);
    expect(view.items.filter((i) => i.kind === "message")).toEqual([expect.objectContaining({ messageId: "m1", text: "Hello, world." })]);
  });

  test("a tool's start and finish are one row, completed with its output and diffs", () => {
    const view = foldFeed(EMPTY_VIEW, [
      ...claimed(),
      at({ type: "tool.started", payload: { call_id: "c1", title: "Write hello.txt", kind: "edit", input: "hello.txt" } }),
      at({ type: "tool.finished", payload: { call_id: "c1", status: "completed", output: "ok", diffs: [{ path: "hello.txt", added: 1, removed: 0 }] } }),
    ]);
    expect(view.items.filter((i) => i.kind === "tool")).toEqual([
      expect.objectContaining({ callId: "c1", title: "Write hello.txt", status: "completed", output: "ok", diffs: [{ path: "hello.txt", added: 1, removed: 0 }] }),
    ]);
  });

  test("the recorded live turn folds into one row per tool call and one per report, and the header follows the turn", () => {
    const lines = readFileSync(FIXTURE, "utf8").trim().split("\n").map(parseLine);
    const events = [
      ...claimed(),
      at({ type: "turn.started", payload: { turn_id: TURN, run_id: "trn-1", sandbox_id: "sbx-a" as never, deadline: new Date().toISOString() } }, "attempt"),
      ...lines.map((line) => at(line.kind === "event" ? line.event : (null as never))),
      at({ type: "turn.ended", payload: { turn_id: TURN, outcome: "done", last_seq: lines.length, cost_usd: 0.25 } }, "attempt"),
    ];
    const starts = lines.filter((l) => l.kind === "event" && l.event.type === "tool.started").length;
    const view = foldFeed(EMPTY_VIEW, events);
    const kinds = view.items.map((i) => i.kind);
    expect(kinds.filter((k) => k === "tool")).toHaveLength(starts);
    expect(view.items.filter((i) => i.kind === "tool").every((i) => i.kind === "tool" && i.status === "completed")).toBe(true);
    expect(kinds.filter((k) => k === "report")).toHaveLength(2);
    expect(kinds.filter((k) => k === "pr")).toHaveLength(1);
    expect(view.items.map((i) => i.key)).toEqual([...new Set(view.items.map((i) => i.key))]);
    expect(latestTurn(view)).toMatchObject({ state: "done", outcome: "done", costUsd: 0.25 });
    expect(jobCost(view)).toBe(0.25);
    expect(view.events).toBe(events.length);
    expect(view.prompt).toBe("Create hello.txt\nwith a greeting");
  });

  test("a stage move the agent reported moves the header without a second row; a factory move gets its own row", () => {
    const move = (to: "implementing" | "failed", cause: "report" | "turn_failed") =>
      at({ type: "job.stage_changed", payload: { from: "queued", to, cause, move_id: `${cause}:${to}`, at: new Date().toISOString() } }, "job");
    const reported = foldFeed(EMPTY_VIEW, [...claimed(), at({ type: "stage.reported", payload: { stage: "implementing", summary: "Adding it" } }), move("implementing", "report")]);
    expect(reported.stage).toBe("implementing");
    expect(reported.items.map((i) => i.kind)).toEqual(["queued", "turn", "report"]);
    const failed = foldFeed(reported, [move("failed", "turn_failed")]);
    expect([failed.stage, failed.items.at(-1)?.kind]).toEqual(["failed", "stage"]);
  });

  test.each(["failed_sandbox", "failed_start"] as const)("a turn that ends %s fails the header's turn and gets an ended row naming it", (outcome) => {
    const view = foldFeed(EMPTY_VIEW, [...claimed(), at({ type: "turn.ended", payload: { turn_id: TURN, outcome, last_seq: 0, cost_usd: null } }, "attempt")]);
    expect(latestTurn(view)).toMatchObject({ state: "failed", outcome });
    expect(view.items.at(-1)).toMatchObject({ kind: "turn", mark: { phase: "ended", outcome } });
  });

  test("a turn blocked by a missing installation names the repo in its ended row and the header", () => {
    const view = foldFeed(EMPTY_VIEW, [...claimed(), at({ type: "turn.ended", payload: { turn_id: TURN, outcome: "failed_github_not_installed", last_seq: 0, cost_usd: null } }, "attempt")]);
    expect(view.items.at(-1)).toMatchObject({ kind: "turn", mark: { phase: "ended", text: "GitHub App not installed on acme/web" } });
  });

  test("pr.opened adds a PR row and puts the PR in the header; pr.failed is an error row with its reason", () => {
    const view = foldFeed(EMPTY_VIEW, [
      ...claimed(),
      at({ type: "pr.opened", payload: { turn_id: TURN, number: 12, url: "https://github.com/acme/web/pull/12", head_sha: "a".repeat(40) } }, "attempt"),
    ]);
    expect(view.pr).toEqual({ number: 12, url: "https://github.com/acme/web/pull/12" });
    expect(view.items.at(-1)).toMatchObject({ kind: "pr_opened", number: 12, url: "https://github.com/acme/web/pull/12" });
    const failed = foldFeed(EMPTY_VIEW, [...claimed(), at({ type: "pr.failed", payload: { turn_id: TURN, reason: "head_unknown", detail: "refs/heads/factory/d-abc moved" } }, "attempt")]);
    expect(failed.pr).toBeNull();
    expect(failed.items.at(-1)).toMatchObject({ kind: "notice", level: "error", text: "No PR: the branch has commits the factory did not make. refs/heads/factory/d-abc moved" });
    const workflows = foldFeed(EMPTY_VIEW, [
      ...claimed(),
      at({ type: "pr.failed", payload: { turn_id: TURN, reason: "workflow_files", detail: "Workflow files: .github/workflows/ci.yml" } }, "attempt"),
    ]);
    expect(workflows.items.at(-1)).toMatchObject({
      kind: "notice",
      level: "error",
      text: "No PR: the change edits GitHub Actions workflows, which the factory's GitHub App may not push. Workflow files: .github/workflows/ci.yml",
    });
  });

  test("folding the server's first page, then the live rest, gives the same view as folding it all at once", () => {
    const events = [...claimed(), part("m2", 0, "a"), at({ type: "agent.usage", payload: { session_cost_usd: 0.1, context_used: 1, context_size: 2 } }), part("m2", 1, "b")];
    const split = foldFeed(foldFeed(EMPTY_VIEW, events.slice(0, 3)), events.slice(2));
    expect(split).toEqual(foldFeed(EMPTY_VIEW, events));
    expect(jobCost(split)).toBe(0.1);
  });
});
