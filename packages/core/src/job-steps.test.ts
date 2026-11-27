import { describe, expect, test } from "bun:test";
import { type ControlId, controlIdOf } from "./controls";
import { AttemptNumber, JobId, RepoFullName, SandboxId, TurnId } from "./ids";
import { fingerprintOf, type PrObservation } from "./pr-view";
import type { RunStatus } from "./dispatch";
import { agentQuestionId, factoryQuestionId, type Question } from "./questions";
import { type ControlState, freshRunMemory, JOB_LIMITS, type JobProgress, type JobStep, GITHUB_READS, MERGEABILITY_POLL, type PrView, type RunMemory, nextJobStep, snapshotOf, type TurnView } from "./job-steps";
import { steerPrompt } from "./prompts";

const sandboxId = SandboxId.parse("sbx-job");
const turnId = TurnId.parse("turn_1");
const stageAt = new Date("2026-11-26T10:00:00Z");
const fresh: RunMemory = freshRunMemory();

function turn(over: Partial<TurnView> = {}): TurnView {
  return { id: turnId, n: 1, state: "done", dispatch: { generation: 1, runId: "trn-1" }, requestedAt: stageAt, lastFactAt: stageAt, pr: "opened", prDispatchSeq: null, prRunId: null, cause: { kind: "start" }, controls: [], lastSteerPromptSeq: null, ...over };
}

type Over = {
  job?: Partial<JobProgress["job"]>;
  attempt?: Partial<JobProgress["attempt"]>;
  question?: JobProgress["question"];
  intents?: Partial<JobProgress["intents"]>;
  capacity?: JobProgress["capacity"];
  spend?: JobProgress["spend"];
  pr?: PrView | null;
  merge?: JobProgress["merge"];
};

function progress(over: Over = {}): JobProgress {
  const turns = over.attempt?.turns ?? [turn()];
  return {
    job: { id: JobId.parse("dashboard:j1"), repo: RepoFullName.parse("ski043/marshal-factory-demo"), task: "Create hello.txt", branch: "factory/d-j1", stage: "implementing", stageAt, stageCause: "report", version: 4, ...over.job },
    wake: { version: 2, hintedAt: null },
    attempt: { n: AttemptNumber.parse(1), version: 9, sandbox: { state: "attached", name: "fx-a", sandboxId }, released: false, ...over.attempt, turns },
    live: turns.find((t) => t.state === "pending" || t.state === "running") ?? null,
    question: over.question ?? null,
    intents: { prRetries: [], answers: new Map(), controls: [], stop: null, ...over.intents },
    capacity: over.capacity ?? { ahead: 0, max: 3 },
    spend: over.spend ?? { usd: 0, capUsd: JOB_LIMITS.jobSpendUsd },
    pr: over.pr ?? null,
    merge: over.merge ?? null,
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
    const stop: ControlState = { id: controlIdOf("stop", after(900), "s1"), kind: "stop", text: null, reason: "owner", requestedAt: after(900), delivered: null, settled: null };
    const pushing = progress({ job: { stage: "verifying" }, attempt: { turns: [turn({ pr: "dispatched", prDispatchSeq: 40, prRunId: "trn-pr" })] }, intents: { prRetries: [{ requestId: "r1", turn: turnId, seq: 50 }], stop } });
    expect(nextJobStep(pushing, { ...fresh, runs: new Map([["trn-pr", "running"]]) }, after(1_000)), "while a stop waits on a PR, a retry starts no new openPr").toEqual({
      kind: "wait",
      until: after(1_000 + JOB_LIMITS.pendingTurnPollMs),
      on: "turn",
    });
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

  describe("controls", () => {
    const requestedAt = after(10_000);
    const control = (kind: ControlState["kind"], over: Partial<ControlState> = {}): ControlState => ({
      id: controlIdOf(kind, requestedAt, `${kind}-request`),
      kind,
      text: kind === "steer" ? "Use two spaces." : null,
      reason: "owner",
      requestedAt,
      delivered: null,
      settled: null,
      ...over,
    });
    const steer = control("steer");
    const interrupt = control("interrupt");
    const stop = control("stop");
    const running = turn({ state: "running", pr: "none" });
    const pendingTurn = turn({ state: "pending", pr: "none" });
    const interrupted = turn({ state: "cancelled", pr: "none" });
    const now = after(20_000);
    const record = (fact: Extract<JobStep, { kind: "record" }>["fact"]): JobStep => ({ kind: "record", fact });

    test("the message routing table of §3.1", () => {
      const steering = (over: Over) => nextJobStep(progress({ ...over, intents: { controls: [steer], ...over.intents } }), fresh, now);

      expect(steering({ attempt: { turns: [running] } }), "a running turn gets the steer file").toEqual({ kind: "deliver_control", control: steer, turn: turnId, sandboxId });
      expect(steering({ attempt: { turns: [pendingTurn] } }), "a pending turn's steer waits for its driver, polling in the run").toEqual({
        kind: "wait",
        until: new Date(now.getTime() + JOB_LIMITS.pendingTurnPollMs),
        on: "turn",
      });

      const turnStep = steering({ job: { stage: "implementing" }, attempt: { turns: [interrupted] } });
      expect(turnStep, "no live turn after an interrupt: a steer turn in the same session, no move").toMatchObject({ kind: "request_turn", kindOf: "steer", cause: { kind: "steer", control: steer.id }, move: null });
      const prompt = turnStep.kind === "request_turn" ? turnStep.prompt : "";
      expect(prompt.startsWith(steerPrompt(["Use two spaces."])), "a steer turn reads the same as a steer prompt inside a turn").toBe(true);
      expect(prompt).toContain("factory/d-j1");

      expect(steering({ job: { stage: "pr" }, attempt: { turns: [turn()] } }), "no live turn at pr: a changes turn moves the job back to implementing").toMatchObject({
        kind: "request_turn",
        kindOf: "changes",
        cause: { kind: "changes", from: "owner", control: steer.id },
        move: { stage: "implementing", eventId: `changes:owner:${steer.id}` },
      });

      const unapplied = control("steer", { delivered: { turn: turnId, at: after(11_000) } });
      const endedWithout = turn({ state: "cancelled", pr: "none", controls: [{ id: unapplied.id, receivedSeq: 30 }], lastSteerPromptSeq: null });
      expect(nextJobStep(progress({ attempt: { turns: [endedWithout] }, intents: { controls: [unapplied] } }), fresh, now), "delivered, but the turn ended without applying it: never dropped").toMatchObject({
        kind: "request_turn",
        cause: { kind: "steer", control: unapplied.id },
      });
      const applied = turn({ state: "running", pr: "none", controls: [{ id: unapplied.id, receivedSeq: 30 }], lastSteerPromptSeq: 31 });
      expect(nextJobStep(progress({ attempt: { turns: [applied] }, intents: { controls: [unapplied] } }), fresh, now), "a steer prompt after control.received applies it").toEqual({
        kind: "wait",
        until: after(JOB_LIMITS.silentTurnMs),
        on: "turn",
      });
      const ownTurn = turn({ id: TurnId.parse("turn_2"), n: 2, state: "running", pr: "none", cause: { kind: "steer", control: unapplied.id }, dispatch: { generation: 1, runId: "trn-2" } });
      expect(nextJobStep(progress({ attempt: { turns: [endedWithout, ownTurn] }, intents: { controls: [unapplied] } }), fresh, now), "a steer that has its own turn is applied").toMatchObject({ kind: "wait", on: "turn" });

      for (const stage of ["merged", "failed"] as const) {
        const settled = { stage, stageCause: stage === "failed" ? "report" : "merged", stageAt: now } as const;
        for (const latest of [interrupted, turn({ state: "done", pr: "none" })]) {
          expect(nextJobStep(progress({ job: settled, attempt: { released: true, turns: [latest] }, intents: { controls: [steer] } }), fresh, now), `${stage}: nothing to steer`).toEqual(
            record({ kind: "control_settled", control: steer.id, result: "no_turn" }),
          );
        }
      }
      const asked = { stage: "waiting", stageCause: "report" } as const;
      expect(nextJobStep(progress({ job: asked, attempt: { turns: [turn({ pr: "none" })] }, intents: { controls: [steer] } }), { ...fresh, checkedPrDispatch: new Set([turnId]) }, now), "a steer the agent's question overtook waits for the answer turn").toEqual({
        kind: "wait",
        until: null,
        on: "settled",
      });
      const prPending = turn({ state: "done", pr: "dispatched" });
      expect(steering({ job: { stage: "verifying" }, attempt: { turns: [prPending] } }), "a steer after a done turn waits for its PR, then goes back as changes").toMatchObject({ kind: "wait" });
      expect(steering({ job: { stage: "queued", stageCause: null }, attempt: { turns: [] } }), "no turn yet: the steer waits for the start turn").toMatchObject({ kind: "request_turn", cause: { kind: "start" } });
      expect(steering({ attempt: { turns: [interrupted] }, capacity: { ahead: 3, max: 3 } }), "a steer turn at capacity polls for a slot").toEqual({ kind: "wait", until: new Date(now.getTime() + JOB_LIMITS.slotPollMs), on: "slot" });

      expect(nextJobStep(progress({ attempt: { turns: [running] }, intents: { controls: [interrupt] } }), fresh, now), "an interrupt sends a running turn a cancel").toEqual({ kind: "deliver_control", control: interrupt, turn: turnId, sandboxId });
      expect(nextJobStep(progress({ attempt: { turns: [interrupted] }, intents: { controls: [interrupt] } }), fresh, now), "an interrupt with no turn running settles no_turn").toEqual(
        record({ kind: "control_settled", control: interrupt.id, result: "no_turn" }),
      );
      const deliveredInterrupt = control("interrupt", { delivered: { turn: turnId, at: now } });
      const steerFirst = control("steer", { delivered: { turn: turnId, at: now } });
      expect(nextJobStep(progress({ attempt: { turns: [turn({ state: "cancelled", pr: "none", controls: [{ id: steerFirst.id, receivedSeq: 5 }] })] }, intents: { controls: [steerFirst, deliveredInterrupt] } }), fresh, now), "an interrupt pressed after a steer wins: no steer turn restarts the agent").toEqual(
        record({ kind: "control_settled", control: steerFirst.id, result: "superseded_by_interrupt" }),
      );
      const later = turn({ id: TurnId.parse("turn_2"), n: 2, state: "running", pr: "none", requestedAt: after(15_000), cause: { kind: "changes", from: "owner", control: steer.id } });
      expect(nextJobStep(progress({ job: { stage: "implementing" }, attempt: { turns: [turn({ state: "cancelled", pr: "none" }), later] }, intents: { controls: [steer, interrupt] } }), fresh, now), "an interrupt recorded for an earlier turn never reaches a later one").toEqual(
        record({ kind: "control_settled", control: interrupt.id, result: "no_turn" }),
      );
      const blocked = control("steer", { requestedAt: after(9_000) });
      expect(nextJobStep(progress({ job: { stage: "verifying" }, attempt: { turns: [turn({ state: "done", pr: "dispatched" })] }, intents: { controls: [blocked, interrupt] } }), fresh, now), "a steer waiting for a PR does not hold back the interrupt").toEqual(
        record({ kind: "control_settled", control: interrupt.id, result: "no_turn" }),
      );
      const deliveredSteer = control("steer", { delivered: { turn: turnId, at: now } });
      expect(nextJobStep(progress({ attempt: { turns: [running] }, intents: { controls: [deliveredSteer, interrupt] } }), fresh, now), "a delivered steer does not hold back a later interrupt").toEqual({
        kind: "deliver_control",
        control: interrupt,
        turn: turnId,
        sandboxId,
      });
    });

    describe("the stop ladder", () => {
      const ladder = (over: Over, reads: RunMemory = fresh, at: Date = now) => nextJobStep(progress({ ...over, intents: { stop: stopOf(over), ...over.intents } }), reads, at);
      const stopOf = (over: Over) => over.intents?.stop ?? stop;
      const cancelled: RunMemory = { ...fresh, cancelledRuns: new Set(["trn-1"]) };

      test("every row of the stop ladder", () => {
        expect(ladder({ attempt: { turns: [running] } }), "a running turn: its run is cancelled first, so runTurn cannot end the turn").toEqual({ kind: "cancel_run", turn: turnId, runId: "trn-1" });
        expect(ladder({ attempt: { turns: [running] } }, cancelled), "then the stop file goes up").toEqual({ kind: "deliver_control", control: stop, turn: turnId, sandboxId });
        const delivered = control("stop", { delivered: { turn: turnId, at: now } });
        expect(ladder({ attempt: { turns: [running] }, intents: { stop: delivered } }, cancelled), "then this run follows the driver to the turn's end, at most until the abandon time").toEqual({
          kind: "follow_turn",
          turn: turnId,
          until: new Date(now.getTime() + JOB_LIMITS.stoppedTurnAbandonMs),
        });
        expect(ladder({ attempt: { turns: [running] }, intents: { stop: delivered } }, { ...cancelled, followedTurns: new Set([turnId]) }), "a follow that did not end it leaves the turn to turn health until the abandon time").toEqual({
          kind: "wait",
          until: after(JOB_LIMITS.silentTurnMs),
          on: "turn",
        });
        expect(ladder({ attempt: { turns: [running] }, intents: { stop: delivered } }, cancelled, new Date(now.getTime() + JOB_LIMITS.stoppedTurnAbandonMs)), "5 min after delivery the sandbox goes and the turn ends").toEqual({
          kind: "abandon_turn",
          turn: turnId,
          outcome: "cancelled",
        });

        expect(ladder({ attempt: { turns: [pendingTurn] } }), "a dispatched pending turn: its run is cancelled first").toEqual({ kind: "cancel_run", turn: turnId, runId: "trn-1" });
        expect(ladder({ attempt: { turns: [pendingTurn] } }, cancelled), "then the pending turn ends cancelled").toEqual({ kind: "end_pending_turn", turn: turnId, outcome: "cancelled" });
        expect(ladder({ attempt: { turns: [{ ...pendingTurn, dispatch: null }] } }), "an undispatched turn has no run to cancel").toEqual({ kind: "end_pending_turn", turn: turnId, outcome: "cancelled" });

        expect(ladder({ job: { stage: "implementing" }, attempt: { turns: [interrupted] } }), "no live turn, stage not terminal: the job fails with stop").toEqual(record({ kind: "job_settled", cause: "stop" }));
        const prDispatched = { job: { stage: "verifying" }, attempt: { turns: [turn({ state: "done", pr: "dispatched", prRunId: "trn-pr" })] } } as const;
        expect(ladder(prDispatched), "a dispatched openPr: is its run still going?").toEqual({ kind: "check_run", runId: "trn-pr" });
        expect(ladder(prDispatched, { ...fresh, runs: new Map([["trn-pr", "running"]]) }), "an openPr in flight finishes before the stop moves the stage").toEqual({
          kind: "wait",
          until: new Date(now.getTime() + JOB_LIMITS.pendingTurnPollMs),
          on: "turn",
        });
        expect(ladder(prDispatched, { ...fresh, runs: new Map([["trn-pr", "failed"]]) }), "a lost openPr run holds the stop up no longer").toEqual(record({ kind: "job_settled", cause: "stop" }));
        const pushing = { job: { stage: "verifying" }, attempt: { turns: [turn({ state: "done", pr: "dispatched", prRunId: null })] } } as const;
        expect(ladder(pushing), "pr.pushing before pr.dispatched names the run: the push is polled").toEqual({ kind: "wait", until: new Date(now.getTime() + JOB_LIMITS.pendingTurnPollMs), on: "turn" });
        expect(ladder(pushing, fresh, new Date(requestedAt.getTime() + JOB_LIMITS.stoppedTurnAbandonMs)), "for the abandon window only").toEqual(record({ kind: "job_settled", cause: "stop" }));
        const doneNoPr = { job: { stage: "verifying" }, attempt: { turns: [turn({ state: "done", pr: "none" })] } } as const;
        expect(ladder(doneNoPr), "a done turn with no PR yet: is its runTurn run still going to dispatch one?").toEqual({ kind: "check_run", runId: "trn-1" });
        expect(ladder(doneNoPr, { ...fresh, runs: new Map([["trn-1", "running"]]) }), "the run is alive: poll it, the reactor starts no PR itself").toEqual({
          kind: "wait",
          until: new Date(now.getTime() + JOB_LIMITS.pendingTurnPollMs),
          on: "turn",
        });
        expect(ladder(doneNoPr, { ...fresh, runs: new Map([["trn-1", "succeeded"]]) }), "the run is over and dispatched nothing: no new PR after a stop").toEqual(record({ kind: "job_settled", cause: "stop" }));
        expect(ladder({ job: { stage: "pr" }, attempt: { turns: [turn({ state: "done", pr: "opened" })] } }), "once the PR result is in, the job fails with stop and the PR stays open").toEqual(record({ kind: "job_settled", cause: "stop" }));
        expect(ladder({ job: { stage: "queued", stageCause: null }, attempt: { sandbox: { state: "none", name: "fx-a" }, turns: [] } }), "a queued job with no turn fails with stop and starts nothing").toEqual(
          record({ kind: "job_settled", cause: "stop" }),
        );
        const stopped = { stage: "failed", stageCause: "stop", stageAt: now } as const;
        expect(ladder({ job: stopped, intents: { controls: [steer] }, attempt: { turns: [interrupted] } }), "a queued steer settles superseded_by_stop").toEqual(record({ kind: "control_settled", control: steer.id, result: "superseded_by_stop" }));
        expect(ladder({ job: stopped, attempt: { turns: [interrupted] } }), "a stopped job's sandbox is released at once").toEqual({ kind: "release", sandboxId });
        expect(ladder({ job: { ...stopped, stageCause: "turn_failed" }, attempt: { turns: [turn({ state: "failed" })] } }), "a stop keeps no sandbox, even after a failed turn").toEqual({ kind: "release", sandboxId });
        expect(ladder({ job: stopped, attempt: { released: true, turns: [interrupted] } })).toEqual({ kind: "wait", until: null, on: "settled" });
        expect(ladder({ attempt: { turns: [running] }, intents: { controls: [steer] } }, cancelled), "the stop goes ahead of a queued steer").toEqual({ kind: "deliver_control", control: stop, turn: turnId, sandboxId });
      });

      test("the PR-closed ladder ends a live turn interrupted and settles closed", () => {
        const closed = control("stop", { id: controlIdOf("interrupt", requestedAt, "control-stop:dashboard:j1") as ControlId, reason: "pr_closed" });
        const onPr = { job: { stage: "pr", stageCause: "pr_result" } } as const;
        expect(ladder({ ...onPr, attempt: { turns: [running] }, intents: { stop: closed } }, cancelled)).toEqual({ kind: "deliver_control", control: closed, turn: turnId, sandboxId });
        expect(ladder({ ...onPr, attempt: { turns: [pendingTurn] }, intents: { stop: closed } }, cancelled)).toEqual({ kind: "end_pending_turn", turn: turnId, outcome: "interrupted" });
        const delivered = { ...closed, delivered: { turn: turnId, at: now } };
        expect(ladder({ ...onPr, attempt: { turns: [running] }, intents: { stop: delivered } }, cancelled, new Date(now.getTime() + JOB_LIMITS.stoppedTurnAbandonMs))).toMatchObject({ kind: "abandon_turn", outcome: "interrupted" });
        expect(ladder({ ...onPr, attempt: { turns: [interrupted] }, intents: { stop: delivered } }), "the interrupted turn moved nothing, so the one move is closed").toEqual(record({ kind: "job_settled", cause: "closed" }));
      });
    });
  });
});

const HEAD = "a".repeat(40);
const prView = (over: Partial<PrView> = {}): PrView => ({ number: 7, ownedHeads: new Set([HEAD]), headSeenAt: new Map([[HEAD, stageAt]]), observed: null, ...over });

function observation(over: Partial<PrObservation> = {}): PrObservation {
  return {
    at: stageAt,
    number: 7,
    state: "open",
    draft: false,
    headSha: HEAD,
    baseRef: "main",
    author: "marshal-factory[bot]",
    mergedSha: null,
    mergedBy: null,
    mergeable: "mergeable",
    checks: { kind: "read", value: { kind: "pending", names: ["test"] } },
    bugbot: { state: "pending" },
    reviews: [],
    files: [],
    filesTruncated: false,
    ...over,
  };
}

const recorded = (o: PrObservation): Pick<PrView, "observed"> => ({ observed: { fingerprint: fingerprintOf(snapshotOf(o)), state: o.state } });
const read = (o: PrObservation, over: Partial<RunMemory> = {}): RunMemory => ({ ...fresh, pr: o, ...over });

describe("settling from the PR", () => {
  test("a PR merged during a loop turn settles merged from implementing once the turn ends, and a PR closed then raises the pr_closed stop", () => {
    const loop = turn({ id: TurnId.parse("turn_2"), n: 2, state: "running", cause: { kind: "steer", control: controlIdOf("steer", stageAt, "r1") } });
    const during = progress({ job: { stage: "implementing", stageCause: "changes" }, attempt: { turns: [turn(), loop] }, pr: prView() });
    expect(nextJobStep(during, fresh, after(1_000)), "never under a live turn").toEqual({ kind: "wait", until: after(JOB_LIMITS.silentTurnMs), on: "turn" });

    const ended = progress({ job: { stage: "implementing", stageCause: "changes" }, attempt: { turns: [turn(), { ...loop, state: "done", pr: "failed" }] }, pr: prView() });
    expect(nextJobStep(ended, fresh, after(1_000))).toEqual({ kind: "observe_pr", number: 7, only: null });
    const merged = observation({ state: "merged", mergedSha: "b".repeat(40), mergedBy: "jan" });
    expect(nextJobStep(ended, read(merged), after(1_000))).toMatchObject({ kind: "record", fact: { kind: "pr_observed", observation: merged, headOwned: true } });
    expect(nextJobStep({ ...ended, pr: prView(recorded(merged)) }, read(merged), after(1_000))).toEqual({ kind: "record", fact: { kind: "human_merge", observation: merged } });

    const closed = observation({ state: "closed" });
    expect(nextJobStep({ ...ended, pr: prView(recorded(closed)) }, read(closed), after(1_000))).toEqual({ kind: "request_stop", reason: "pr_closed" });
  });

  test("a stopped job at failed moves to merged after a human merge, and wakes every 10 minutes while its PR is open", () => {
    const open = observation();
    const stopped = progress({ job: { stage: "failed", stageCause: "stop" }, attempt: { released: true, turns: [turn({ state: "cancelled" })] }, pr: prView(recorded(open)) });
    const now = after(3_600_000);
    expect(nextJobStep(stopped, fresh, now)).toEqual({ kind: "observe_pr", number: 7, only: null });
    expect(nextJobStep(stopped, read(open), now)).toEqual({ kind: "wait", until: new Date(now.getTime() + JOB_LIMITS.quietPrPollMs), on: "pr" });
    const lastDay = after(JOB_LIMITS.failedPrWatchMs - 60_000);
    expect(nextJobStep(stopped, read(open), lastDay), "the poll ends 30 days after the stop").toEqual({ kind: "wait", until: after(JOB_LIMITS.failedPrWatchMs), on: "pr" });
    expect(nextJobStep(stopped, read(open), after(JOB_LIMITS.failedPrWatchMs))).toEqual({ kind: "wait", until: null, on: "settled" });
    expect(nextJobStep(stopped, fresh, after(JOB_LIMITS.failedPrWatchMs)), "the wake at the window's end still reads once").toEqual({ kind: "observe_pr", number: 7, only: null });

    const merged = observation({ state: "merged", mergedSha: "b".repeat(40), mergedBy: "jan" });
    expect(nextJobStep({ ...stopped, pr: prView(recorded(merged)) }, read(merged), now)).toEqual({ kind: "record", fact: { kind: "human_merge", observation: merged } });
    expect(nextJobStep({ ...stopped, pr: prView(recorded(merged)), merge: { via: "human" } }, read(merged), now)).toEqual({ kind: "wait", until: null, on: "settled" });
    const closed = observation({ state: "closed" });
    expect(nextJobStep({ ...stopped, pr: prView(recorded(closed)) }, read(closed), now), "a close at failed changes nothing, and the poll stops").toEqual({ kind: "wait", until: null, on: "settled" });
  });

  test("a read whose mergeability is unknown is re-read 5 s later, three times in one run, then the job waits 60 s", () => {
    const unknown = observation({ mergeable: "unknown", at: after(0) });
    const atPr = progress({ job: { stage: "pr", stageCause: "pr_result" }, pr: prView(recorded(unknown)) });
    expect(nextJobStep(atPr, read(unknown), after(1_000))).toEqual({ kind: "wait", until: after(MERGEABILITY_POLL.everyMs), on: "mergeability" });
    for (const rereads of [0, 1, 2]) {
      const taken = observation({ mergeable: "unknown", at: after(rereads * MERGEABILITY_POLL.everyMs) });
      expect(nextJobStep(atPr, read(taken, { unknownRereads: rereads }), after((rereads + 1) * MERGEABILITY_POLL.everyMs))).toEqual({ kind: "observe_pr", number: 7, only: "mergeability" });
    }
    const third = observation({ mergeable: "unknown", at: after(3 * MERGEABILITY_POLL.everyMs) });
    const later = after(4 * MERGEABILITY_POLL.everyMs);
    expect(nextJobStep(atPr, read(third, { unknownRereads: 3 }), later)).toEqual({ kind: "wait", until: new Date(later.getTime() + MERGEABILITY_POLL.thenMs), on: "mergeability" });
  });

  test("an open PR at pr polls every minute while CI runs, every 10 minutes once it settled, and a missing grant or foreign head is a handover", () => {
    const now = after(JOB_LIMITS.freshHeadMs + 60_000);
    const atPr = (o: PrObservation, pr: Partial<PrView> = {}) => progress({ job: { stage: "pr", stageCause: "pr_result" }, pr: prView({ ...recorded(o), ...pr }) });
    const running = observation();
    expect(nextJobStep(atPr(running), read(running), now)).toEqual({ kind: "wait", until: new Date(now.getTime() + JOB_LIMITS.busyPrPollMs), on: "ci" });
    const passed = observation({ checks: { kind: "read", value: { kind: "success", names: ["test"] } } });
    expect(nextJobStep(atPr(passed), read(passed), now)).toEqual({ kind: "wait", until: new Date(now.getTime() + JOB_LIMITS.quietPrPollMs), on: "owner" });
    const missing = observation({ checks: { kind: "missing_permission", grant: "checksRead", needs: ["statuses"], detail: "422" } });
    expect(nextJobStep(atPr(missing), read(missing), now)).toEqual({ kind: "wait", until: new Date(now.getTime() + JOB_LIMITS.quietPrPollMs), on: "owner" });
    const foreign = observation({ headSha: "c".repeat(40) });
    expect(nextJobStep(atPr(foreign), read(foreign), now)).toEqual({ kind: "wait", until: new Date(now.getTime() + JOB_LIMITS.quietPrPollMs), on: "owner" });
  });

  test("an identical read records nothing, and a PR at a working stage with no turn live is polled every 10 minutes", () => {
    const open = observation();
    const interrupted = progress({ job: { stage: "implementing", stageCause: "changes" }, attempt: { turns: [turn({ state: "done", pr: "failed" })] }, pr: prView(recorded(open)) });
    expect(nextJobStep(interrupted, read(open), after(1_000))).toEqual({ kind: "wait", until: after(1_000 + JOB_LIMITS.quietPrPollMs), on: "pr" });
  });

  test("a failed job whose PR cannot be read is polled only until its 30 days end", () => {
    const stopped = progress({ job: { stage: "failed", stageCause: "stop" }, attempt: { released: true, turns: [turn({ state: "cancelled" })] }, pr: prView() });
    const unreadable = { ...fresh, prUnreadable: { reason: "GitHub answered 404", retryMs: JOB_LIMITS.quietPrPollMs } };
    const now = after(3_600_000);
    expect(nextJobStep(stopped, unreadable, now)).toEqual({ kind: "wait", until: new Date(now.getTime() + JOB_LIMITS.quietPrPollMs), on: "pr" });
    expect(nextJobStep(stopped, unreadable, after(JOB_LIMITS.failedPrWatchMs - 60_000))).toEqual({ kind: "wait", until: after(JOB_LIMITS.failedPrWatchMs), on: "pr" });
    expect(nextJobStep(stopped, unreadable, after(JOB_LIMITS.failedPrWatchMs))).toEqual({ kind: "wait", until: null, on: "settled" });
  });

  test("a webhook hint after the run's read makes it stale: the run reads again if its budget allows, else polls in a minute", () => {
    const passed = observation({ checks: { kind: "read", value: { kind: "success", names: ["test"] } }, at: after(0) });
    const atPr = progress({ job: { stage: "pr", stageCause: "pr_result" }, pr: prView(recorded(passed)) });
    const now = after(JOB_LIMITS.freshHeadMs + 60_000);
    const hinted = (at: Date) => ({ ...atPr, wake: { ...atPr.wake, hintedAt: at } });
    expect(nextJobStep(hinted(after(-1)), read(passed), now), "a hint the read already saw changes nothing").toEqual({ kind: "wait", until: new Date(now.getTime() + JOB_LIMITS.quietPrPollMs), on: "owner" });
    expect(nextJobStep(hinted(after(1)), read(passed, { githubGets: 1 }), now)).toEqual({ kind: "observe_pr", number: 7, only: null });
    expect(nextJobStep(hinted(after(1)), read(passed, { githubGets: GITHUB_READS.fullObserve }), now), "the quiet 10 minutes become one").toEqual({ kind: "wait", until: new Date(now.getTime() + JOB_LIMITS.busyPrPollMs), on: "pr" });
  });

  test("mergeability re-reads stop at the run's GitHub budget, and a head that moved under one waits for the next run's full read", () => {
    const unknown = observation({ mergeable: "unknown", at: after(0) });
    const atPr = progress({ job: { stage: "pr", stageCause: "pr_result" }, pr: prView(recorded(unknown)) });
    const due = after(MERGEABILITY_POLL.everyMs);
    expect(nextJobStep(atPr, read(unknown, { githubGets: GITHUB_READS.perRun - 1 }), due)).toEqual({ kind: "observe_pr", number: 7, only: "mergeability" });
    expect(nextJobStep(atPr, read(unknown, { githubGets: GITHUB_READS.perRun }), due)).toEqual({ kind: "wait", until: new Date(due.getTime() + MERGEABILITY_POLL.thenMs), on: "mergeability" });
    expect(nextJobStep(atPr, { ...fresh, githubGets: 2 }, due)).toEqual({ kind: "wait", until: new Date(due.getTime() + JOB_LIMITS.busyPrPollMs), on: "pr" });
  });
});
