import { describe, expect, test } from "bun:test";
import { AttemptNumber, JobId, SandboxId, TurnId } from "./ids";
import { JOB_LIMITS, type JobProgress, type JobStep, type RunMemory, nextJobStep, type TurnView } from "./job-steps";

const sandboxId = SandboxId.parse("sbx-job");
const turnId = TurnId.parse("turn_1");
const stageAt = new Date("2026-11-26T10:00:00Z");
const fresh: RunMemory = { triedRetries: new Set() };

function turn(over: Partial<TurnView> = {}): TurnView {
  return { id: turnId, n: 1, state: "done", dispatch: { generation: 1, runId: "trn-1" }, pr: "none", prDispatchSeq: null, ...over };
}

type Over = { job?: Partial<JobProgress["job"]>; attempt?: Partial<JobProgress["attempt"]>; intents?: JobProgress["intents"]; capacity?: JobProgress["capacity"] };

function progress(over: Over = {}): JobProgress {
  const turns = over.attempt?.turns ?? [turn()];
  return {
    job: { id: JobId.parse("dashboard:j1"), task: "Create hello.txt", stage: "implementing", stageAt, stageCause: "report", version: 4, ...over.job },
    wake: { version: 2 },
    attempt: { n: AttemptNumber.parse(1), version: 9, sandbox: { state: "attached", name: "fx-a", sandboxId }, released: false, ...over.attempt, turns },
    live: turns.find((t) => t.state === "pending" || t.state === "running") ?? null,
    intents: over.intents ?? { prRetries: [] },
    capacity: over.capacity ?? { ahead: 0, max: 3 },
  };
}

const after = (ms: number) => new Date(stageAt.getTime() + ms);

describe("nextJobStep", () => {
  test("a turn_failed job keeps its sandbox until stage_at + 3 days, then releases it", () => {
    const failed = progress({ job: { stage: "failed", stageCause: "turn_failed" }, attempt: { turns: [turn({ state: "failed" })] } });
    const until = after(JOB_LIMITS.keptSandboxMs);
    expect(nextJobStep(failed, fresh, after(60_000))).toEqual({ kind: "wait", until, on: "kept_sandbox" });
    expect(nextJobStep(failed, fresh, until)).toEqual({ kind: "release", sandboxId });
    expect(nextJobStep({ ...failed, attempt: { ...failed.attempt, released: true } }, fresh, until)).toEqual({ kind: "wait", until: null, on: "settled" });
  });

  test("a stopped job releases its sandbox at once", () => {
    const stopped = progress({ job: { stage: "failed", stageCause: "stop" }, attempt: { turns: [turn({ state: "cancelled" })] } });
    expect(nextJobStep(stopped, fresh, after(1_000))).toEqual({ kind: "release", sandboxId });
  });

  test("a job that is not terminal keeps its sandbox, and a terminal job with a live turn waits for it", () => {
    expect(nextJobStep(progress({ job: { stage: "pr", stageCause: "pr_result" } }), fresh, after(1_000))).toEqual({ kind: "wait", until: null, on: "settled" });
    const live = progress({ job: { stage: "failed", stageCause: "stop" }, attempt: { turns: [turn({ state: "running" })] } });
    expect(nextJobStep(live, fresh, after(1_000))).toEqual({ kind: "wait", until: null, on: "turn" });
  });

  test("a pending turn with no dispatch dispatches", () => {
    const pending = turn({ id: TurnId.parse("turn_2"), n: 2, state: "pending", dispatch: null });
    expect(nextJobStep(progress({ attempt: { turns: [turn(), pending] } }), fresh, after(1_000))).toEqual({ kind: "dispatch_turn", turn: pending.id });
    const dispatched = { ...pending, dispatch: { generation: 1, runId: "trn-2" } };
    expect(nextJobStep(progress({ attempt: { turns: [turn(), dispatched] } }), fresh, after(1_000))).toEqual({ kind: "wait", until: null, on: "turn" });
  });

  test("a retry_pr intent gives revive_pr", () => {
    const retried = progress({ job: { stage: "waiting" }, attempt: { turns: [turn({ pr: "failed", prDispatchSeq: 40 })] }, intents: { prRetries: [{ requestId: "r1", turn: turnId, seq: 50 }] } });
    expect(nextJobStep(retried, fresh, after(1_000))).toEqual({ kind: "revive_pr", turn: turnId, requestId: "r1" });
  });

  test("a retry_pr intent is done once a newer pr.dispatched, an open PR, or this run's own try covers it", () => {
    const retries = { prRetries: [{ requestId: "r1", turn: turnId, seq: 50 }] };
    const settled: JobStep = { kind: "wait", until: null, on: "settled" };
    expect(nextJobStep(progress({ attempt: { turns: [turn({ pr: "dispatched", prDispatchSeq: 51 })] }, intents: retries }), fresh, after(1_000))).toEqual(settled);
    expect(nextJobStep(progress({ attempt: { turns: [turn({ pr: "opened", prDispatchSeq: 40 })] }, intents: retries }), fresh, after(1_000))).toEqual(settled);
    expect(nextJobStep(progress({ attempt: { turns: [turn({ pr: "failed", prDispatchSeq: 40 })] }, intents: retries }), { triedRetries: new Set(["r1"]) }, after(1_000))).toEqual(settled);
  });

  test("a terminal job dispatches no turn and retries no PR, and a retry for an earlier turn is skipped", () => {
    const pending = turn({ id: TurnId.parse("turn_2"), n: 2, state: "pending", dispatch: null });
    const stopped = { stage: "failed", stageCause: "stop" } as const;
    const released = { released: true };
    expect(nextJobStep(progress({ job: stopped, attempt: { ...released, turns: [turn(), pending] } }), fresh, after(1_000))).toEqual({ kind: "wait", until: null, on: "settled" });
    expect(nextJobStep(progress({ job: stopped, attempt: { turns: [turn(), pending] } }), fresh, after(1_000)), "an undispatched turn holds no sandbox").toEqual({ kind: "release", sandboxId });
    const retries = { prRetries: [{ requestId: "r1", turn: turnId, seq: 50 }] };
    const failedPr = turn({ pr: "failed", prDispatchSeq: 40 });
    expect(nextJobStep(progress({ job: stopped, attempt: { ...released, turns: [failedPr] }, intents: retries }), fresh, after(1_000))).toEqual({ kind: "wait", until: null, on: "settled" });
    const later = turn({ id: TurnId.parse("turn_2"), n: 2, state: "done" });
    expect(nextJobStep(progress({ job: { stage: "waiting" }, attempt: { turns: [failedPr, later] }, intents: retries }), fresh, after(1_000))).toEqual({ kind: "wait", until: null, on: "settled" });
  });

  test("a queued job with no turn requests the start turn when a slot is free, and polls every 30 s while none is", () => {
    const queued = { job: { stage: "queued", stageCause: null }, attempt: { sandbox: { state: "none", name: "fx-a" }, turns: [] } } as const;
    const start: JobStep = { kind: "request_turn", kindOf: "start", cause: { kind: "start" }, prompt: "Create hello.txt" };
    expect(nextJobStep(progress({ ...queued, capacity: { ahead: 2, max: 3 } }), fresh, after(1_000))).toEqual(start);
    expect(nextJobStep(progress({ ...queued, capacity: { ahead: 3, max: 3 } }), fresh, after(1_000))).toEqual({ kind: "wait", until: after(1_000 + JOB_LIMITS.slotPollMs), on: "slot" });
    expect(nextJobStep(progress({ job: { stage: "queued", stageCause: null }, attempt: { turns: [turn({ state: "running" })] } }), fresh, after(1_000)), "a queued job with a turn is not waiting for a slot").toEqual({
      kind: "wait",
      until: null,
      on: "turn",
    });
  });

  test("many retry_pr intents give one revive_pr for the newest, and none once this run tried it", () => {
    const retries = { prRetries: Array.from({ length: 21 }, (_, i) => ({ requestId: `r${i}`, turn: turnId, seq: 50 + i })) };
    const failed = progress({ job: { stage: "waiting" }, attempt: { turns: [turn({ pr: "failed", prDispatchSeq: 40 })] }, intents: retries });
    expect(nextJobStep(failed, fresh, after(1_000))).toEqual({ kind: "revive_pr", turn: turnId, requestId: "r20" });
    expect(nextJobStep(failed, { triedRetries: new Set(["r20"]) }, after(1_000))).toEqual({ kind: "wait", until: null, on: "settled" });
  });
});
