import { describe, expect, test } from "bun:test";
import { AttemptNumber, JobId, SandboxId, TurnId } from "./ids";
import type { RunStatus } from "./dispatch";
import { agentQuestionId, factoryQuestionId, type Question } from "./questions";
import { freshRunMemory, JOB_LIMITS, type JobProgress, type JobStep, type RunMemory, nextJobStep, type TurnView } from "./job-steps";

const sandboxId = SandboxId.parse("sbx-job");
const turnId = TurnId.parse("turn_1");
const stageAt = new Date("2026-11-26T10:00:00Z");
const fresh: RunMemory = freshRunMemory();

function turn(over: Partial<TurnView> = {}): TurnView {
  return { id: turnId, n: 1, state: "done", dispatch: { generation: 1, runId: "trn-1" }, lastFactAt: stageAt, pr: "opened", prDispatchSeq: null, ...over };
}

type Over = {
  job?: Partial<JobProgress["job"]>;
  attempt?: Partial<JobProgress["attempt"]>;
  question?: JobProgress["question"];
  intents?: Partial<JobProgress["intents"]>;
  capacity?: JobProgress["capacity"];
};

function progress(over: Over = {}): JobProgress {
  const turns = over.attempt?.turns ?? [turn()];
  return {
    job: { id: JobId.parse("dashboard:j1"), task: "Create hello.txt", branch: "factory/d-j1", stage: "implementing", stageAt, stageCause: "report", version: 4, ...over.job },
    wake: { version: 2 },
    attempt: { n: AttemptNumber.parse(1), version: 9, sandbox: { state: "attached", name: "fx-a", sandboxId }, released: false, ...over.attempt, turns },
    live: turns.find((t) => t.state === "pending" || t.state === "running") ?? null,
    question: over.question ?? null,
    intents: { prRetries: [], answers: new Map(), ...over.intents },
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
    expect(nextJobStep(live, fresh, after(1_000))).toEqual({ kind: "wait", until: after(JOB_LIMITS.silentTurnMs), on: "turn" });
  });

  test("a job the agent reported failed while its turn ran ends the turn once its run is over, and revives nothing", () => {
    const reported = progress({ job: { stage: "failed", stageCause: "report" }, attempt: { turns: [turn({ state: "running" })] } });
    const hourLater = after(3_600_000);
    expect(nextJobStep(reported, fresh, hourLater)).toEqual({ kind: "check_run", runId: "trn-1" });
    expect(nextJobStep(reported, { ...fresh, runs: new Map([["trn-1", "running"]]) }, hourLater)).toEqual({ kind: "wait", until: new Date(hourLater.getTime() + JOB_LIMITS.silentTurnMs), on: "turn" });
    expect(nextJobStep(reported, { ...fresh, runs: new Map([["trn-1", "canceled"]]) }, hourLater)).toEqual({ kind: "end_lost_turn", turn: turnId });
  });

  test("the latest done turn of a live job with no PR dispatch is checked once per run, and an earlier turn or a terminal job is not", () => {
    const undispatched = turn({ pr: "none" });
    const p = progress({ job: { stage: "pr", stageCause: "report" }, attempt: { turns: [undispatched] } });
    expect(nextJobStep(p, fresh, after(1_000))).toEqual({ kind: "dispatch_pr", turn: turnId });
    expect(nextJobStep(p, { ...fresh, checkedPrDispatch: new Set([turnId]) }, after(1_000))).toEqual({ kind: "wait", until: null, on: "settled" });
    const later = turn({ id: TurnId.parse("turn_2"), n: 2, state: "failed" });
    expect(nextJobStep(progress({ attempt: { turns: [undispatched, later] } }), fresh, after(1_000))).toEqual({ kind: "wait", until: null, on: "settled" });
    const stopped = progress({ job: { stage: "failed", stageCause: "stop" }, attempt: { released: true, turns: [undispatched] } });
    expect(nextJobStep(stopped, fresh, after(1_000)), "a terminal job opens no PR, after its sandbox is released or before").toEqual({ kind: "wait", until: null, on: "settled" });
    expect(nextJobStep({ ...stopped, attempt: { ...stopped.attempt, released: false } }, fresh, after(1_000))).toEqual({ kind: "release", sandboxId });
  });

  test("a pending turn with no dispatch dispatches", () => {
    const pending = turn({ id: TurnId.parse("turn_2"), n: 2, state: "pending", dispatch: null });
    expect(nextJobStep(progress({ attempt: { turns: [turn(), pending] } }), fresh, after(1_000))).toEqual({ kind: "dispatch_turn", turn: pending.id });
    const dispatched = { ...pending, dispatch: { generation: 1, runId: "trn-2" } };
    expect(nextJobStep(progress({ attempt: { turns: [turn(), dispatched] } }), fresh, after(1_000))).toEqual({ kind: "wait", until: after(JOB_LIMITS.silentTurnMs), on: "turn" });
  });

  test("a dead run is revived, and generation 5's loss fails the turn failed_lost", () => {
    const running = (generation: number) => progress({ attempt: { turns: [turn({ state: "running", dispatch: { generation, runId: `trn-${generation}` } })] } });
    const read = (generation: number, status: RunStatus): RunMemory => ({ ...fresh, runs: new Map([[`trn-${generation}`, status]]) });
    const silent = after(JOB_LIMITS.silentTurnMs);

    expect(nextJobStep(running(1), fresh, after(60_000)), "a turn that spoke a minute ago is left alone until it has been silent 2 min").toEqual({ kind: "wait", until: silent, on: "turn" });
    expect(nextJobStep(running(1), fresh, silent)).toEqual({ kind: "check_run", runId: "trn-1" });
    expect(nextJobStep(running(1), read(1, "running"), silent), "a live but silent run is not nudged").toEqual({ kind: "wait", until: after(2 * JOB_LIMITS.silentTurnMs), on: "turn" });
    for (const status of ["canceled", "failed", "succeeded"] as const) {
      expect(nextJobStep(running(1), read(1, status), silent)).toEqual({ kind: "revive_turn", turn: turnId, runId: "trn-1" });
    }
    expect(nextJobStep(running(4), read(4, "canceled"), silent)).toEqual({ kind: "revive_turn", turn: turnId, runId: "trn-4" });
    expect(nextJobStep(running(JOB_LIMITS.turnGenerations), read(JOB_LIMITS.turnGenerations, "canceled"), silent)).toEqual({ kind: "end_lost_turn", turn: turnId });
    expect(nextJobStep(running(2), read(1, "canceled"), silent), "a read of an earlier generation's run says nothing about this one").toEqual({ kind: "check_run", runId: "trn-2" });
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
    expect(nextJobStep(progress({ attempt: { turns: [turn({ pr: "failed", prDispatchSeq: 40 })] }, intents: retries }), { ...fresh, triedRetries: new Set(["r1"]) }, after(1_000))).toEqual(settled);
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
    const start: JobStep = { kind: "request_turn", kindOf: "start", cause: { kind: "start" }, prompt: "Create hello.txt", move: null };
    expect(nextJobStep(progress({ ...queued, capacity: { ahead: 2, max: 3 } }), fresh, after(1_000))).toEqual(start);
    expect(nextJobStep(progress({ ...queued, capacity: { ahead: 3, max: 3 } }), fresh, after(1_000))).toEqual({ kind: "wait", until: after(1_000 + JOB_LIMITS.slotPollMs), on: "slot" });
    expect(nextJobStep(progress({ job: { stage: "queued", stageCause: null }, attempt: { turns: [turn({ state: "running" })] } }), fresh, after(1_000)), "a queued job with a turn is not waiting for a slot").toEqual({
      kind: "wait",
      until: after(JOB_LIMITS.silentTurnMs),
      on: "turn",
    });
  });

  describe("decideQuestion", () => {
    const asked: Question = { id: agentQuestionId(turnId, 14), source: "agent", text: "Which name?", options: ["max_items", "limit"], turn: turnId, askedAt: stageAt };
    const waiting = { job: { stage: "waiting", stageCause: "report" }, attempt: { turns: [turn({ pr: "none" })] }, question: asked } as const;
    const answered = { answers: new Map([[asked.id, { questionId: asked.id, option: 1, text: "", by: "owner" }]]) };
    const checked: RunMemory = { ...fresh, checkedPrDispatch: new Set([turnId]) };

    test("an answer gives one request_turn with the move resume:<question_id>", () => {
      const step = nextJobStep(progress({ ...waiting, intents: answered }), checked, after(1_000));
      expect(step).toMatchObject({ kind: "request_turn", kindOf: "answer", cause: { kind: "answer", question: asked.id }, move: { stage: "queued", eventId: `resume:${asked.id}` } });
      const prompt = step.kind === "request_turn" ? step.prompt : "";
      expect(prompt).toContain("> Which name?");
      expect(prompt).toContain("Options you offered: 1. max_items  2. limit");
      expect(prompt).toContain("Answer: option 2 (limit).");
      expect(prompt).toContain("factory/d-j1");
      expect(prompt).toContain("> Create hello.txt");
    });

    test("an unanswered question waits on the answer, and an answer at capacity polls for a slot", () => {
      expect(nextJobStep(progress(waiting), checked, after(1_000))).toEqual({ kind: "wait", until: null, on: "answer" });
      expect(nextJobStep(progress({ ...waiting, intents: answered, capacity: { ahead: 3, max: 3 } }), checked, after(1_000))).toEqual({
        kind: "wait",
        until: after(1_000 + JOB_LIMITS.slotPollMs),
        on: "slot",
      });
    });

    test("an answer to a question that is not the open one, or a job no longer waiting, requests nothing", () => {
      const other = { answers: new Map([[factoryQuestionId(turnId), { questionId: factoryQuestionId(turnId), option: null, text: "go", by: "owner" }]]) };
      expect(nextJobStep(progress({ ...waiting, intents: other }), checked, after(1_000))).toEqual({ kind: "wait", until: null, on: "answer" });
      expect(nextJobStep(progress({ ...waiting, job: { stage: "queued", stageCause: "resume" }, intents: answered }), checked, after(1_000))).toEqual({ kind: "wait", until: null, on: "settled" });
    });

    test("a factory question's answer carries the refusal and the owner's text into the prompt", () => {
      const refusal: Question = { id: factoryQuestionId(turnId), source: "factory", text: "No PR: the turn changed no files", options: [], turn: turnId, askedAt: stageAt };
      const answers = new Map([[refusal.id, { questionId: refusal.id, option: null, text: "Edit README.md", by: "owner" }]]);
      const step = nextJobStep(progress({ ...waiting, question: refusal, intents: { answers } }), checked, after(1_000));
      const prompt = step.kind === "request_turn" ? step.prompt : "";
      expect(prompt).toContain("The factory could not open your pull request:\n> No PR: the turn changed no files");
      expect(prompt).toContain("The owner's answer:\n> Edit README.md");
    });
  });

  test("many retry_pr intents give one revive_pr for the newest, and none once this run tried it", () => {
    const retries = { prRetries: Array.from({ length: 21 }, (_, i) => ({ requestId: `r${i}`, turn: turnId, seq: 50 + i })) };
    const failed = progress({ job: { stage: "waiting" }, attempt: { turns: [turn({ pr: "failed", prDispatchSeq: 40 })] }, intents: retries });
    expect(nextJobStep(failed, fresh, after(1_000))).toEqual({ kind: "revive_pr", turn: turnId, requestId: "r20" });
    expect(nextJobStep(failed, { ...fresh, triedRetries: new Set(["r20"]) }, after(1_000))).toEqual({ kind: "wait", until: null, on: "settled" });
  });
});
