import { AttemptNumber, controlIdOf, EffectId, QuestionId, RepoFullName, TurnId } from "@factory/core";
import type { FeedEvent } from "@factory/db";
import { parseLine } from "@factory/events";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { actsOf, attemptsOf, canInterrupt, EMPTY_VIEW, foldFeed, isStopping, jobCost, jobTotal, latestTurn, messageRoute, MESSAGE_TEXT_MAX, type OlderRows, openQuestion, retriablePrTurn, retryAnswered, withOlder } from "./timeline";

const TURN = TurnId.parse("turn_a");
const FIXTURE = fileURLToPath(new URL("../../../../packages/testing/fixtures/acp/claude-0.110.1-turn.events.jsonl", import.meta.url));

let seq = 0;
const at = (event: FeedEvent["event"], stream: FeedEvent["stream"] = "turn"): FeedEvent => {
  seq++;
  return { cursor: `100-${seq}`, at: new Date(1_700_000_000_000 + seq).toISOString(), stream, turn: stream === "job" ? null : TURN, streamVersion: seq, source: "web", event };
};
const claimed = () => [
  at({ type: "job.claimed", payload: { key: "d-abc", title: "Create hello.txt", repo: RepoFullName.parse("acme/web") } }, "job"),
  at({ type: "turn.requested", payload: { turn_id: TURN, n: 1, kind: "start", prompt: "Create hello.txt\nwith a greeting", model: null } }, "attempt"),
];
const part = (id: string, n: number, text: string) => at({ type: "agent.message", payload: { message_id: id, part: n, role: "assistant", text } });

describe("questions", () => {
  const move = (from: "triage" | "implementing" | "waiting", to: "implementing" | "waiting" | "queued", cause: "report" | "pr_result" | "resume", moveId = `${cause}:x`) =>
    at({ type: "job.stage_changed", payload: { from, to, cause, move_id: moveId, at: new Date().toISOString() } }, "job");

  test("an agent's waiting report opens its question until the job leaves waiting, and the answer is a row with the option's label", () => {
    const start = claimed();
    const working = at({ type: "stage.reported", payload: { stage: "implementing", summary: "renaming" } });
    const report = at({ type: "stage.reported", payload: { stage: "waiting", summary: "two names fit", question: { text: "Which name?", options: ["max_items", "limit"] } } });
    const batch = [working, report, move("triage", "implementing", "report", `report:${TURN}:${working.streamVersion}`), move("implementing", "waiting", "report", `report:${TURN}:${report.streamVersion}`)];
    const asked = foldFeed(EMPTY_VIEW, [...start, ...batch]);
    const id = QuestionId.parse(`q:${TURN}:${report.streamVersion}`);
    expect(openQuestion(asked)).toEqual({ id, source: "agent", text: "Which name?", options: ["max_items", "limit"], turn: TURN });

    const answered = foldFeed(asked, [
      at({ type: "answer.recorded", payload: { question_id: id, option: 1, text: "keep it short", by: "owner", request_id: crypto.randomUUID() } }, "job"),
    ]);
    expect(answered.answers[id]).toEqual({ option: 1, text: "keep it short", by: "owner" });
    expect(answered.items.at(-1)).toMatchObject({ kind: "answer", by: "owner", text: "limit: keep it short" });
    expect(openQuestion(foldFeed(answered, [move("waiting", "queued", "resume")]))).toBeNull();
  });

  test("a PR failure a retry cannot fix is the factory's question, and one Retry PR can fix asks nothing", () => {
    const failed = (reason: "no_changes" | "not_installed") => [...claimed(), at({ type: "pr.failed", payload: { turn_id: TURN, reason, detail: "d" } }, "attempt"), move("implementing", "waiting", "pr_result")];
    const refused = foldFeed(EMPTY_VIEW, failed("no_changes"));
    expect(openQuestion(refused)).toMatchObject({ id: `q:${TURN}:pr`, source: "factory", options: [], text: expect.stringContaining("Tell it what to change.") });
    expect(openQuestion(foldFeed(EMPTY_VIEW, failed("not_installed")))).toBeNull();
  });
});

describe("foldTimeline", () => {
  test("message parts m1#0 and m1#1 become one message; a replayed m1#1 with the same cursor is dropped", () => {
    const events = [...claimed(), part("m1", 0, "Hello, "), part("m1", 1, "world.")];
    const view = foldFeed(EMPTY_VIEW, events);
    const again = foldFeed(view, [events.at(-1)!]);
    expect(again).toBe(view);
    expect(view.items.filter((i) => i.kind === "message")).toEqual([expect.objectContaining({ messageId: "m1", text: "Hello, world." })]);
  });

  test("a row the server could not read is a warning notice in its place, and later events still fold", () => {
    const view = foldFeed(EMPTY_VIEW, [
      ...claimed(),
      at({ type: "feed.unreadable", payload: { type: "job.renamed", stream: "job:d-abc", reason: "its type has no spec in this build" } }, "job"),
      part("m1", 0, "after"),
    ]);
    expect(view.items.map((i) => i.kind)).toEqual(["queued", "turn", "notice", "message"]);
    expect(view.items[2]).toMatchObject({ kind: "notice", level: "warn", text: expect.stringContaining("job.renamed") });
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

  test("pr.opened adds a PR row and puts the PR in the header; pr.failed is a PR failure row with its reason and detail", () => {
    const view = foldFeed(EMPTY_VIEW, [
      ...claimed(),
      at({ type: "pr.opened", payload: { turn_id: TURN, number: 12, url: "https://github.com/acme/web/pull/12", head_sha: "a".repeat(40) } }, "attempt"),
    ]);
    expect(view.pr).toEqual({ number: 12, url: "https://github.com/acme/web/pull/12" });
    expect(view.items.at(-1)).toMatchObject({ kind: "pr_opened", number: 12, url: "https://github.com/acme/web/pull/12" });
    const failed = foldFeed(EMPTY_VIEW, [...claimed(), at({ type: "pr.failed", payload: { turn_id: TURN, reason: "head_unknown", detail: "refs/heads/factory/d-abc moved" } }, "attempt")]);
    expect(failed.pr).toBeNull();
    expect(failed.items.at(-1)).toMatchObject({ kind: "pr_failed", reason: "head_unknown", detail: "refs/heads/factory/d-abc moved" });
    const workflows = foldFeed(EMPTY_VIEW, [
      ...claimed(),
      at({ type: "pr.failed", payload: { turn_id: TURN, reason: "workflow_files", detail: "Workflow files: .github/workflows/ci.yml" } }, "attempt"),
    ]);
    expect(workflows.items.at(-1)).toMatchObject({ kind: "pr_failed", reason: "workflow_files" });
  });

  describe("Retry PR", () => {
    const ended = () => at({ type: "turn.ended", payload: { turn_id: TURN, outcome: "done", last_seq: 0, cost_usd: null } }, "attempt");
    const dispatched = (generation?: number) => at({ type: "pr.dispatched", payload: { turn_id: TURN, request_seq: null, run_id: `trn-${generation ?? 1}`, ...(generation ? { generation } : {}) } }, "attempt");
    const failed = (reason: "not_installed" | "github_files" | "no_changes") => at({ type: "pr.failed", payload: { turn_id: TURN, reason, detail: "d" } }, "attempt");

    test("a done turn whose PR failed not_installed keeps Retry PR while generation 2 runs, so a run that dies without a result can be replaced", () => {
      const view = foldFeed(EMPTY_VIEW, [...claimed(), ended(), dispatched(), failed("not_installed")]);
      expect(retriablePrTurn(view)).toBe(TURN);
      expect(latestTurn(view)?.pr).toEqual({ result: { kind: "failed", reason: "not_installed" }, retrying: false });
      const retrying = foldFeed(view, [dispatched(2)]);
      expect(retriablePrTurn(retrying)).toBe(TURN);
      expect(latestTurn(retrying)?.pr).toEqual({ result: { kind: "failed", reason: "not_installed" }, retrying: true });
      expect(retrying.items.at(-1)).toMatchObject({ kind: "notice", level: "info", text: "Retrying the PR." });
      expect(latestTurn(foldFeed(retrying, [failed("not_installed")]))?.pr?.retrying).toBe(false);
    });

    test("a PR that opened, a reason a retry cannot fix, and a turn that is not done offer no Retry PR", () => {
      const opened = () => at({ type: "pr.opened", payload: { turn_id: TURN, number: 3, url: "https://github.com/acme/web/pull/3", head_sha: "b".repeat(40) } }, "attempt");
      expect(retriablePrTurn(foldFeed(EMPTY_VIEW, [...claimed(), ended(), dispatched(), failed("not_installed"), dispatched(2), opened()]))).toBeNull();
      expect(retriablePrTurn(foldFeed(EMPTY_VIEW, [...claimed(), ended(), dispatched(), failed("github_files")]))).toBeNull();
      expect(retriablePrTurn(foldFeed(EMPTY_VIEW, [...claimed(), ended(), dispatched(), failed("no_changes")]))).toBeNull();
      expect(retriablePrTurn(foldFeed(EMPTY_VIEW, [...claimed(), failed("not_installed")]))).toBeNull();
    });
  });

  test("folding the server's first page, then the live rest, gives the same view as folding it all at once", () => {
    const events = [...claimed(), part("m2", 0, "a"), at({ type: "agent.usage", payload: { session_cost_usd: 0.1, context_used: 1, context_size: 2 } }), part("m2", 1, "b")];
    const split = foldFeed(foldFeed(EMPTY_VIEW, events.slice(0, 3)), events.slice(2));
    expect(split).toEqual(foldFeed(EMPTY_VIEW, events));
    expect(jobCost(split)).toBe(0.1);
  });

  test("a message stops growing at its cap and says so", () => {
    const chunk = "x".repeat(10_000);
    const events = [...claimed(), ...Array.from({ length: 8 }, (_, n) => part("m3", n, chunk))];
    const view = foldFeed(EMPTY_VIEW, events);
    const messageOf = (v: typeof view) => v.items.find((i) => i.kind === "message");
    expect(messageOf(view)).toMatchObject({ kind: "message", clipped: true });
    const shown = messageOf(view);
    expect(shown?.kind === "message" ? shown.text.length : 0).toBe(MESSAGE_TEXT_MAX);
    expect(messageOf(foldFeed(view, [part("m3", 9, "more")]))).toEqual(messageOf(view)!);
  });
});

describe("the timeline window", () => {
  const tool = (id: string) => at({ type: "tool.started", payload: { call_id: id, title: `Run ${id}`, kind: "execute", input: id } });
  const done = (id: string) => at({ type: "tool.finished", payload: { call_id: id, status: "completed", output: `${id} ok`, diffs: [] } });
  const feed = () => [...claimed(), tool("c1"), part("m1", 0, "Thinking"), tool("c2"), part("m1", 1, " more"), done("c2"), tool("c3"), tool("c4"), done("c1"), tool("c5")];
  const server = (events: FeedEvent[], view: { items: { key: string }[]; cursor: string }): OlderRows => {
    const before = view.items[0]!.key;
    const through = Number(view.cursor.split("-")[1]);
    const folded = foldFeed(EMPTY_VIEW, events.filter((e) => Number(e.cursor.split("-")[1]) <= through), { keepNewest: 3, onlyBefore: before });
    return { before, through: view.cursor, items: folded.items, hasOlder: folded.hasOlder };
  };

  test("keeps the newest rows exactly as the whole fold has them, and a late update to an older row adds no row", () => {
    const events = feed();
    const whole = foldFeed(EMPTY_VIEW, events);
    const windowed = foldFeed(EMPTY_VIEW, events, { keepNewest: 3 });
    expect(windowed.items).toEqual(whole.items.slice(-3));
    expect(windowed.hasOlder).toBe(true);
    expect([windowed.stage, windowed.turns, windowed.events]).toEqual([whole.stage, whole.turns, whole.events]);
    expect(whole.hasOlder).toBe(false);
  });

  test("loading older rows page by page, while live updates reach rows not yet loaded, ends with the whole fold's rows", () => {
    const events = feed();
    const initial = foldFeed(EMPTY_VIEW, events.slice(0, 9), { keepNewest: 3 });
    const page = server(events, initial);
    const live = foldFeed(initial, events.slice(9));
    expect(live.items.map((i) => i.key)).toEqual([...initial.items.map((i) => i.key), ...live.items.slice(3).map((i) => i.key)]);
    expect(live.unloadedUpdates.length).toBeGreaterThan(0);

    let view = withOlder(live, page);
    while (view.hasOlder) view = withOlder(view, server(events, view));
    const whole = foldFeed(EMPTY_VIEW, events);
    expect(view.items).toEqual(whole.items);
    expect(view.unloadedUpdates).toEqual([]);
    expect(view.items.find((i) => i.kind === "tool" && i.callId === "c1")).toMatchObject({ status: "completed", output: "c1 ok" });
  });

  test("a page for a window the view has since moved past is ignored", () => {
    const events = feed();
    const view = foldFeed(EMPTY_VIEW, events, { keepNewest: 3 });
    const page = server(events, view);
    const loaded = withOlder(view, page);
    expect(withOlder(loaded, page)).toBe(loaded);
  });
});

describe("controls", () => {
  const steerId = controlIdOf("steer", new Date(1_700_000_000_000), "r1");
  const stopId = controlIdOf("stop", new Date(1_700_000_001_000), "r2");
  const requested = (control_id: typeof steerId, kind: "steer" | "stop") =>
    at({ type: "control.requested", payload: { control_id, kind, text: kind === "steer" ? "Use two spaces." : null, reason: "owner", by: "owner", request_id: crypto.randomUUID() } }, "job");
  const phaseOf = (view: ReturnType<typeof foldFeed>, id: string) => view.items.find((i) => i.kind === "control" && i.control.id === id);
  const stage = (to: "pr" | "failed", cause: "pr_result" | "stop") => at({ type: "job.stage_changed", payload: { from: "implementing", to, cause, move_id: `${cause}:x`, at: new Date().toISOString() } }, "job");

  test("a steer shows recorded, delivered, then applied once a steer prompt follows its control.received", () => {
    const started = at({ type: "turn.started", payload: { turn_id: TURN, run_id: "trn-1", sandbox_id: "sbx-1" as never, deadline: new Date().toISOString() } }, "attempt");
    let view = foldFeed(EMPTY_VIEW, [...claimed(), started, requested(steerId, "steer")]);
    expect(phaseOf(view, steerId)).toMatchObject({ control: { phase: "recorded", text: "Use two spaces." } });
    view = foldFeed(view, [at({ type: "control.delivered", payload: { control_id: steerId, turn_id: TURN } }, "job")]);
    expect(phaseOf(view, steerId)).toMatchObject({ control: { phase: "delivered" } });
    view = foldFeed(view, [at({ type: "control.received", payload: { control_id: steerId, control: "steer" } })]);
    expect(phaseOf(view, steerId), "received is not yet applied").toMatchObject({ control: { phase: "delivered" } });
    expect(view.items.filter((i) => i.kind === "notice"), "a control the page knows gets no notice row").toEqual([]);
    view = foldFeed(view, [at({ type: "prompt.sent", payload: { input_id: steerId, source: "steer", text: "frame" } })]);
    expect(phaseOf(view, steerId)).toMatchObject({ control: { phase: "applied", appliedAs: "prompt" } });
  });

  test("a steer its turn ended without is applied by a steer turn of its own", () => {
    const view = foldFeed(EMPTY_VIEW, [
      ...claimed(),
      requested(steerId, "steer"),
      at({ type: "turn.requested", payload: { turn_id: TurnId.parse("turn_b"), n: 2, kind: "steer", prompt: "frame", model: null, cause: { kind: "steer", control: steerId } } }, "attempt"),
    ]);
    expect(phaseOf(view, steerId)).toMatchObject({ control: { phase: "applied", appliedAs: "turn" } });
  });

  test("the message box label follows the reactor's routing, and a stop shows Stopping until the job fails", () => {
    const start = claimed();
    const running = at({ type: "turn.started", payload: { turn_id: TURN, run_id: "trn-1", sandbox_id: "sbx-1" as never, deadline: new Date().toISOString() } }, "attempt");
    const view = foldFeed(EMPTY_VIEW, [...start, running]);
    expect([messageRoute(view), canInterrupt(view)]).toEqual(["steer", true]);
    const interrupted = foldFeed(view, [at({ type: "turn.ended", payload: { turn_id: TURN, outcome: "interrupted", last_seq: 3, cost_usd: null } }, "attempt")]);
    expect([messageRoute(interrupted), canInterrupt(interrupted)]).toEqual(["continue", false]);
    expect(messageRoute(foldFeed(interrupted, [stage("pr", "pr_result")]))).toBe("send_back");

    const stopping = foldFeed(view, [requested(stopId, "stop")]);
    expect([isStopping(stopping), messageRoute(stopping), canInterrupt(stopping)]).toEqual([true, null, false]);
    const stopped = foldFeed(stopping, [stage("failed", "stop")]);
    expect(isStopping(stopped)).toBe(false);
    expect(phaseOf(stopped, stopId), "a stop that moved the job is applied, even with no driver to tell").toMatchObject({ control: { phase: "applied" } });
  });
});

describe("the job's activity", () => {
  test("is the same fold as /activity: the claim by its source, a steer by its actor, and no row for a pr_closed stop", () => {
    const [claim, request] = claimed();
    const steer = at({ type: "control.requested", payload: { control_id: controlIdOf("steer", new Date(), "r1"), kind: "steer", text: "Use tabs.", reason: "owner", by: "user:u1", request_id: crypto.randomUUID() } }, "job");
    const closed = at({ type: "control.requested", payload: { control_id: controlIdOf("interrupt", new Date(), "r2"), kind: "stop", text: null, reason: "pr_closed", by: "factory", request_id: null } }, "job");
    const view = foldFeed(EMPTY_VIEW, [{ ...claim!, source: "octocat" }, request!, steer, closed]);
    expect(view.activity.map((a) => [a.key, a.actor, a.action, a.detail])).toEqual([
      [claim!.cursor, "octocat", "filed", "Create hello.txt"],
      [steer.cursor, "user:u1", "steered", "Use tabs."],
    ]);
    expect(foldFeed(view, [steer]).activity, "a replayed event adds no row").toHaveLength(2);
  });
});

describe("attempts", () => {
  const TURN2 = TurnId.parse("turn_b");
  const ONE = AttemptNumber.parse(1);
  const requestId = crypto.randomUUID();
  const stopId = controlIdOf("stop", new Date("2026-11-30T02:00:00Z"), crypto.randomUUID());
  const move = (from: "implementing" | "failed", to: "failed" | "queued", cause: "stop" | "retry", moveId: string) =>
    at({ type: "job.stage_changed", payload: { from, to, cause, move_id: moveId, at: new Date().toISOString() } }, "job");
  const closeId = (number: number) => EffectId.parse(`close-pr:job:${number}:${requestId}`);
  const closeStarted = (number: number) =>
    at({ type: "effect.started", payload: { effect_id: closeId(number), args: { op: "close_pr", id: closeId(number), number, headSha: "d".repeat(40), reason: "superseded", byAttempt: AttemptNumber.parse(2) }, attempt: 1, run_id: "run_1", lease_until: new Date().toISOString() } }, "job");
  const attempt1Failed = () => [
    ...claimed(),
    at({ type: "turn.ended", payload: { turn_id: TURN, outcome: "cancelled", last_seq: 0, cost_usd: 0.4 } }),
    at({ type: "pr.opened", payload: { turn_id: TURN, number: 12, url: "https://github.com/acme/web/pull/12", head_sha: "a".repeat(40) } }, "attempt"),
    at({ type: "control.requested", payload: { control_id: stopId, kind: "stop", text: null, reason: "owner", by: "user:owner", request_id: crypto.randomUUID() } }, "job"),
    move("implementing", "failed", "stop", "stop:j"),
  ];
  const retried = () => [
    at({ type: "attempt.retry_requested", payload: { from: ONE, note: "Use the v2 API this time.", by: "user:owner", request_id: requestId } }, "job"),
    at({ type: "attempt.started", payload: { retry: {
      of: ONE, by: "user:owner", request_id: requestId, note: "Use the v2 API this time.",
      failure: { cause: "stop", outcome: "cancelled", at: "2026-11-30T02:00:00.000Z" },
      pr: { number: 12, url: "https://github.com/acme/web/pull/12", closedBy: "factory" },
      spendUsd: 0.4, keepSandboxUntil: "2026-12-03T02:00:00.000Z",
    } } }, "attempt"),
    move("failed", "queued", "retry", "retry:j#2"),
    { ...at({ type: "turn.requested", payload: { turn_id: TURN2, n: 1, kind: "start", prompt: "Create hello.txt\n\nThis is attempt 2 of this job.", model: null } }, "attempt"), turn: TURN2 },
  ];

  test("attempt.started starts a new attempt view: the note shows, the old stop does not read as stopping, Turn 1 appears once per attempt, and view.pr is the new attempt's", () => {
    const before = foldFeed(EMPTY_VIEW, attempt1Failed());
    expect(before.pr).toEqual({ number: 12, url: "https://github.com/acme/web/pull/12" });
    const view = foldFeed(before, retried());
    expect(view.attempt).toBe(2);
    expect(view.pr, "attempt 1's PR is not attempt 2's").toBeNull();
    expect(isStopping(view), "attempt 1's stop does not read as stopping").toBe(false);
    expect(messageRoute(view)).toBe("steer");
    expect(view.turns.map((t) => t.n)).toEqual([1]);
    expect(view.items.filter((i) => i.kind === "turn" && i.mark.phase === "requested").map((i) => i.kind === "turn" && i.n)).toEqual([1, 1]);
    const divider = view.items.find((i) => i.kind === "attempt");
    expect(divider).toMatchObject({ kind: "attempt", n: 2, note: "Use the v2 API this time.", by: "user:owner", failure: "stop", pr: { number: 12, closedBy: "factory" } });
    expect(view.items.findIndex((i) => i.kind === "attempt"), "the divider sits before attempt 2's first turn").toBeLessThan(view.items.findLastIndex((i) => i.kind === "turn"));
    expect(view.prompt, "the header shows the current attempt's prompt").toContain("This is attempt 2");
    expect(view.retry, "the request is spent").toBeNull();

    const opened = foldFeed(view, [at({ type: "pr.opened", payload: { turn_id: TURN2, number: 14, url: "https://github.com/acme/web/pull/14", head_sha: "c".repeat(40) } }, "attempt")]);
    expect(opened.pr).toEqual({ number: 14, url: "https://github.com/acme/web/pull/14" });
  });

  test("two views that each start attempt 2 share no state", () => {
    const first = foldFeed(foldFeed(EMPTY_VIEW, attempt1Failed()), retried());
    const second = foldFeed(foldFeed(EMPTY_VIEW, attempt1Failed()), retried());
    expect(first.turns.map((t) => t.id)).toEqual([TURN2]);
    expect(second.turns.map((t) => t.id), "the reset hands each view its own collections").toEqual([TURN2]);
    expect(second.turns).not.toBe(first.turns);
  });

  test("the Attempts list shows each earlier attempt's cause, PR, cost and sandbox window, and the job total counts every attempt", () => {
    const view = foldFeed(foldFeed(EMPTY_VIEW, attempt1Failed()), retried());
    const late = foldFeed(view, [{ ...at({ type: "turn.ended", payload: { turn_id: TURN2, outcome: "done", last_seq: 0, cost_usd: 0.25 } }), turn: TURN2 }]);
    expect(attemptsOf(late)).toEqual([
      { n: 1, cause: "stop", outcome: "cancelled", pr: { number: 12, url: "https://github.com/acme/web/pull/12", closedBy: "factory" }, costUsd: 0.4, keepSandboxUntil: "2026-12-03T02:00:00.000Z" },
      { n: 2, cause: null, outcome: null, pr: null, costUsd: 0.25, keepSandboxUntil: null },
    ]);
    expect(jobCost(late), "the current attempt").toBe(0.25);
    expect(jobTotal(late), "every attempt").toBe(0.65);
  });

  test("a retry request shows until the attempt starts, and a refusal shows GitHub's message and frees Retry again", () => {
    const failed = foldFeed(EMPTY_VIEW, attempt1Failed());
    expect(actsOf(failed)).toMatchObject({ stage: "failed", attempt: 1, retryOpen: false });
    const asked = foldFeed(failed, retried().slice(0, 1));
    expect(asked.retry).toEqual({ requestId, from: 1, note: "Use the v2 API this time.", by: "user:owner" });
    expect(actsOf(asked).retryOpen).toBe(true);
    expect(asked.items.at(-1)).toMatchObject({ kind: "notice", actor: "user:owner", text: "pressed Retry job: “Use the v2 API this time.”" });

    const refused = foldFeed(asked, [
      closeStarted(12),
      at({ type: "attempt.retry_refused", payload: { from: ONE, request_id: requestId, reason: "close_refused", detail: "Pull request is locked" } }, "job"),
    ]);
    expect(refused.retry).toBeNull();
    expect(refused.retryRefused).toEqual({ requestId, reason: "close_refused", detail: "Pull request is locked", close: { number: 12, merged: false } });
    expect(refused.items.at(-1)).toMatchObject({ kind: "notice", level: "warn", text: "Retry job was refused. PR #12 was not closed: Pull request is locked. Close PR #12 on GitHub, then press Retry again." });
    expect(actsOf(refused).retryOpen).toBe(false);
  });

  test("a close of a PR openPr never recorded names that PR, one found merged reads as merged, and a refused close is not a refused merge", () => {
    const asked = foldFeed(EMPTY_VIEW, [...attempt1Failed().filter((e) => e.event.type !== "pr.opened"), ...retried().slice(0, 1)]);
    expect(asked.pr, "no PR is recorded").toBeNull();
    const effectId = closeId(40);
    const detail = "#40 was merged on GitHub before the factory could close it. Press Retry again to start a new attempt anyway.";
    const merged = foldFeed(asked, [
      closeStarted(40),
      at({ type: "effect.finished", payload: { effect_id: effectId, attempt: 1, result: { kind: "already_merged" } } }, "job"),
      at({ type: "attempt.retry_refused", payload: { from: ONE, request_id: requestId, reason: "close_refused", detail } }, "job"),
    ]);
    expect(merged.retryRefused).toEqual({ requestId, reason: "close_refused", detail, close: { number: 40, merged: true } });
    expect(merged.items.at(-1)).toMatchObject({ kind: "notice", text: expect.stringContaining("PR #40 was merged on GitHub before the factory could close it, so its work is on main.") });

    const refused = foldFeed(asked, [closeStarted(40), at({ type: "effect.finished", payload: { effect_id: effectId, attempt: 1, result: { kind: "refused", reasons: ["The factory has not observed its own PR's author yet."] } } }, "job")]);
    expect(refused.items.at(-1)).toMatchObject({ kind: "notice", level: "warn", text: "PR #40 was not closed: The factory has not observed its own PR's author yet." });
  });

  test("a request refused in the same read it was recorded in still answers the press that made it", () => {
    const failed = foldFeed(EMPTY_VIEW, attempt1Failed());
    const detail = "#12 has commits the factory did not push (head c0a34ec). Close it on GitHub, then press Retry again.";
    const both = foldFeed(failed, [...retried().slice(0, 1), at({ type: "attempt.retry_refused", payload: { from: ONE, request_id: requestId, reason: "pr_not_owned", detail } }, "job")]);
    expect(both.retry, "the request never shows as under way").toBeNull();
    expect(retryAnswered(both, requestId), "the form stops waiting on this request").toBe(true);
    expect(retryAnswered(both, crypto.randomUUID()), "a later press waits on its own request").toBe(false);
  });
});
