import { describe, expect, test } from "bun:test";
import { ActorId } from "./actors";
import { CommandId, type CommandFact, commandsOf, type EndedCommand } from "./commands";
import { controlIdOf } from "./controls";
import { closeEffectId, commentEffectId, type Effect, type EffectId, type EffectView, mergeEffectId, noteEffectId, revertEffectId, revertMergeEffectId } from "./effects";
import { AttemptNumber, JobId, SandboxId, TurnId } from "./ids";
import * as steps from "./job-steps";
import { DECIDERS, type JobProgress, type JobStep, JOB_LIMITS, nextJobStep, type ReactorFact } from "./job-steps";
import { type PrObservation } from "./pr-view";
import { COMMANDS_PARAGRAPH } from "./prompts";
import { agentQuestionId } from "./questions";
import { RetryRecord } from "./retry";
import { after, decided, fresh, HEAD, observation, type Over, progress, prView, read, recorded, stageAt, turn } from "./progress-fixture";
import { type CauseClass, DRIVER_IDLE_MS, driverOf, type EffectClass, handBackSteer, type Origin, originOf } from "./takeover";
import type { TurnCause } from "./turns";

const ALICE = ActorId.parse("user:alice");
const now = after(JOB_LIMITS.freshHeadMs + 60_000);
const held = (p: JobProgress): JobProgress => ({ ...p, driver: { by: ALICE, since: stageAt, lastActiveAt: stageAt } });
const green = observation({ checks: { kind: "read", value: { kind: "success", names: ["test"] } } });
const red = observation({ checks: { kind: "read", value: { kind: "failure", failed: [{ name: "test", runId: 41 }] } } });
const atPr = (o: PrObservation, over: Over = {}) => progress({ job: { stage: "pr", stageCause: "pr_result" }, pr: prView(recorded(o)), ...over });
const control = controlIdOf("steer", stageAt, "r1");
const job = "dashboard:j1";
const sandboxId = SandboxId.parse("sbx-job");

describe("whom a step is for", () => {
  test("originOf answers for a fixture of every JobStep kind, every turn cause, every effect op and every reactor fact", () => {
    const CAUSES: { readonly [C in CauseClass]: { cause: TurnCause; origin: Origin } } = {
      start: { cause: { kind: "start" }, origin: "factory" },
      follow_up: { cause: { kind: "follow_up", after: TurnId.parse("turn_1") }, origin: "factory" },
      ci_fix: { cause: { kind: "ci_fix", head: HEAD, round: 1 }, origin: "factory" },
      conflict: { cause: { kind: "conflict", head: HEAD, round: 1 }, origin: "factory" },
      "changes:review": { cause: { kind: "changes", from: "review", review: 9 }, origin: "factory" },
      answer: { cause: { kind: "answer", question: agentQuestionId(TurnId.parse("turn_1"), 2) }, origin: "human" },
      steer: { cause: { kind: "steer", control }, origin: "human" },
      "changes:owner": { cause: { kind: "changes", from: "owner", control }, origin: "human" },
    };
    const merge = { op: "merge_pr", number: 7, headSha: HEAD, method: "squash" } as const;
    const EFFECTS: { readonly [E in EffectClass]: { effect: Effect; origin: Origin } } = {
      "merge_pr:auto": { effect: { ...merge, id: mergeEffectId(job, HEAD, "auto"), via: "auto", approval: null }, origin: "factory" },
      "merge_pr:owner": { effect: { ...merge, id: mergeEffectId(job, HEAD, { approval: "r1" }), via: "owner", approval: "r1" }, origin: "human" },
      pr_comment: { effect: { op: "pr_comment", id: commentEffectId(job, 7, "stopped"), number: 7, event: "stopped", cause: "stopped" }, origin: "factory" },
      revert_pr: { effect: { op: "revert_pr", id: revertEffectId(`${job}#1`, false), mergeId: `${job}#1`, retry: false, number: 7, redSha: HEAD, comparedSha: null, failed: [] }, origin: "factory" },
      merge_revert: {
        effect: { op: "merge_revert", id: revertMergeEffectId(`${job}#1`, false), mergeId: `${job}#1`, number: 7, revertNumber: 8, revertHead: HEAD, method: "squash", redSha: HEAD, comparedSha: null, failed: [] },
        origin: "factory",
      },
      close_pr: { effect: { op: "close_pr", id: closeEffectId(job, 7, "r1"), number: 7, headSha: HEAD, reason: "superseded", byAttempt: AttemptNumber.parse(2) }, origin: "human" },
      source_note: { effect: { op: "source_note", id: noteEffectId(JobId.parse("github:acme/web#7"), { kind: "claimed" }), note: { kind: "claimed" } }, origin: "world" },
    };
    const record = RetryRecord.parse({ of: 1, request_id: "11111111-1111-4111-8111-111111111111", by: "user:u1", note: null, failure: { cause: "stop", outcome: null, at: stageAt.toISOString() }, pr: null, spendUsd: 0, keepSandboxUntil: stageAt.toISOString() });
    const FACTS: { readonly [K in ReactorFact["kind"]]: { fact: Extract<ReactorFact, { kind: K }>; origin: Origin } } = {
      control_settled: { fact: { kind: "control_settled", control, result: "no_turn" }, origin: "world" },
      job_settled: { fact: { kind: "job_settled", cause: "stop" }, origin: "world" },
      pr_observed: { fact: { kind: "pr_observed", observation: green, fingerprint: "f", headOwned: true }, origin: "world" },
      human_merge: { fact: { kind: "human_merge", observation: green }, origin: "world" },
      merge_decided: { fact: { kind: "merge_decided", headSha: HEAD, verdict: { outcome: "handover", blockers: [], reasons: [], waitingOn: [] }, fingerprint: "f" }, origin: "world" },
      watch_ended: { fact: { kind: "watch_ended", mergeId: `${job}#1`, state: "green", retry: false, compared: null, detail: "", revertNumber: null }, origin: "world" },
      attempt_opened: { fact: { kind: "attempt_opened", record }, origin: "human" },
      retry_refused: { fact: { kind: "retry_refused", requestId: "r1", reason: "pr_not_owned", detail: "" }, origin: "human" },
      command_ended: { fact: { kind: "command_ended", command: CommandId.parse(`cmd_${"a".repeat(24)}`), outcome: "refused" }, origin: "human" },
      checks_lost: { fact: { kind: "checks_lost", sha: HEAD, status: "failed" }, origin: "world" },
    };
    const turnId = TurnId.parse("turn_1");
    const STEPS: { readonly [K in JobStep["kind"]]: { steps: Extract<JobStep, { kind: K }>[]; origins: Origin[] } } = {
      request_turn: { steps: Object.values(CAUSES).map(({ cause }) => ({ kind: "request_turn", kindOf: "start", cause, prompt: "", move: null })), origins: Object.values(CAUSES).map((c) => c.origin) },
      perform_effect: { steps: Object.values(EFFECTS).map(({ effect }) => ({ kind: "perform_effect", effect, attempt: 1, fresh: true, gate: null })), origins: Object.values(EFFECTS).map((e) => e.origin) },
      record: { steps: Object.values(FACTS).map(({ fact }) => ({ kind: "record", fact })), origins: Object.values(FACTS).map((f) => f.origin) },
      collect_evidence: { steps: [{ kind: "collect_evidence", need: { kind: "ci", key: "k", number: 7, head: HEAD, failed: [] } }], origins: ["factory"] },
      deliver_control: { steps: [{ kind: "deliver_control", control: { id: control, kind: "steer", text: "go", reason: "owner", requestedAt: stageAt, delivered: null, settled: null }, turn: turnId, sandboxId }], origins: ["human"] },
      dispatch_turn: { steps: [{ kind: "dispatch_turn", turn: turnId }], origins: ["world"] },
      dispatch_command: { steps: [{ kind: "dispatch_command", command: CommandId.parse(`cmd_${"a".repeat(24)}`), sandboxId }], origins: ["human"] },
      end_lost_command: { steps: [{ kind: "end_lost_command", command: CommandId.parse(`cmd_${"a".repeat(24)}`), sandboxId }], origins: ["human"] },
      check_run: { steps: [{ kind: "check_run", runId: "trn-1" }], origins: ["world"] },
      revive_turn: { steps: [{ kind: "revive_turn", turn: turnId, runId: "trn-1" }], origins: ["world"] },
      end_lost_turn: { steps: [{ kind: "end_lost_turn", turn: turnId }], origins: ["world"] },
      dispatch_pr: { steps: [{ kind: "dispatch_pr", turn: turnId }], origins: ["world"] },
      revive_pr: { steps: [{ kind: "revive_pr", turn: turnId, requestId: "r1" }], origins: ["world"] },
      release: { steps: [{ kind: "release", sandboxId }], origins: ["world"] },
      cancel_run: { steps: [{ kind: "cancel_run", turn: turnId, runId: "trn-1" }], origins: ["world"] },
      follow_turn: { steps: [{ kind: "follow_turn", turn: turnId, until: now }], origins: ["world"] },
      end_pending_turn: { steps: [{ kind: "end_pending_turn", turn: turnId, outcome: "cancelled" }], origins: ["world"] },
      abandon_turn: { steps: [{ kind: "abandon_turn", turn: turnId, outcome: "cancelled" }], origins: ["world"] },
      observe_pr: { steps: [{ kind: "observe_pr", number: 7, only: null }], origins: ["world"] },
      find_pr: { steps: [{ kind: "find_pr", branch: "factory/d-j1" }], origins: ["world"] },
      observe_main: { steps: [{ kind: "observe_main", mergeId: `${job}#1`, sha: HEAD, compare: { kind: "parent" } }], origins: ["world"] },
      request_stop: { steps: [{ kind: "request_stop", reason: "pr_closed" }], origins: ["world"] },
      cancel_effect: { steps: [{ kind: "cancel_effect", effect: EFFECTS["merge_pr:auto"].effect, attempt: 1, reason: "stopped" }], origins: ["world"] },
      start_checks: { steps: [{ kind: "start_checks", sha: HEAD }], origins: ["world"] },
      wait: { steps: [{ kind: "wait", until: null, on: "driver" }], origins: ["world"] },
    };
    for (const [kind, { steps: fixtures, origins }] of Object.entries(STEPS)) {
      expect((fixtures as JobStep[]).map(originOf), kind).toEqual(origins);
    }
  });

  test("DECIDERS names every exported decide function exactly once, in the contract's order, with decidePr and decideEffects held", () => {
    const exported = Object.entries(steps).filter(([name, value]) => name.startsWith("decide") && typeof value === "function");
    const named = DECIDERS.flatMap((d) => (d.held ? [d.decide, d.held] : [d.decide]));
    expect(new Set(named).size, "no function is named twice").toBe(named.length);
    expect(new Set<unknown>(named)).toEqual(new Set<unknown>(exported.map(([, value]) => value)));
    expect(DECIDERS.map((d) => d.name)).toEqual([
      "decideStop",
      "decideRelease",
      "decideControl",
      "decideTurnHealth",
      "decidePrDispatch",
      "decidePrRetry",
      "decideSettle",
      "decideChecks",
      "decideRetry",
      "decideQuestion",
      "decideStart",
      "decideCommand",
      "decidePr",
      "decideEffects",
      "decideSourceNotes",
      "decideWatchStep",
    ]);
    expect(DECIDERS.filter((d) => d.held).map((d) => [d.name, d.held])).toEqual([
      ["decidePr", steps.decideVerdict],
      ["decideEffects", steps.decideHumanEffects],
    ]);
  });
});

describe("a held job", () => {
  test("driverOf is the driver while the attempt works, and null once the job is failed or merged", () => {
    const p = held(progress());
    expect(driverOf(p)).toEqual({ by: ALICE, since: stageAt, lastActiveAt: stageAt });
    expect(driverOf({ ...p, job: { ...p.job, stage: "failed" } })).toBeNull();
    expect(driverOf({ ...p, job: { ...p.job, stage: "merged" } })).toBeNull();
    expect(driverOf(progress())).toBeNull();
    expect(DRIVER_IDLE_MS).toBe(4 * 3_600_000);
  });

  test("under every held fixture nextJobStep returns no factory step, the decision is still recorded at a red head, and an owner's approved merge is returned behind an open comment effect", () => {
    const conflicting = observation({ mergeable: "conflicting" });
    const review = observation({ reviews: [{ id: 9, by: "jan", human: true, state: "changes_requested", at: after(1_000).toISOString(), body: "Rename it." }] });
    const fixtures: [string, JobProgress, ReturnType<typeof read>][] = [
      ["queued with no turn", progress({ job: { stage: "queued" }, attempt: { turns: [] } }), fresh],
      ["a red head", atPr(red), read(red)],
      ["a conflicting head", atPr(conflicting), read(conflicting)],
      ["a review asking for changes", atPr(review), read(review)],
      ["a confident green PR at auto", atPr(green, { autonomy: "auto" }), read(green)],
    ];
    for (const [name, p, reads] of fixtures) {
      const step = decided(held(p), reads, now);
      expect(originOf(step), name).not.toBe("factory");
      expect(step.kind === "perform_effect" || step.kind === "request_turn" || step.kind === "collect_evidence", name).toBe(false);
    }
    expect(nextJobStep(held(progress({ job: { stage: "queued" }, attempt: { turns: [] } })), fresh, now)).toEqual({ kind: "wait", until: null, on: "driver" });

    expect(nextJobStep(progress({ job: { stage: "queued" }, attempt: { turns: [] } }), fresh, now), "not held: the start turn").toMatchObject({ kind: "request_turn", cause: { kind: "start" } });
    expect(nextJobStep(atPr(red), read(red), now), "not held: the CI fix loop reads its evidence").toMatchObject({ kind: "collect_evidence" });
    expect(nextJobStep(held(atPr(red)), read(red), now), "held: the decision at the red head is recorded").toMatchObject({ kind: "record", fact: { kind: "merge_decided", headSha: HEAD } });

    const comment: Effect = { op: "pr_comment", id: commentEffectId(job, 7, "decided-5"), number: 7, event: "decided", cause: "f" };
    const retrying: [EffectId, EffectView] = [comment.id, { effect: comment, startedAt: stageAt, state: { state: "retry", attempt: 1, nextAt: stageAt, error: "GitHub answered 502" } }];
    const approved = atPr(green, { approvals: [{ requestId: "r1", headSha: HEAD, by: ALICE }], effects: new Map([retrying]) });
    expect(steps.decideEffects(approved, read(green), now), "not held: the open comment comes first").toMatchObject({ kind: "perform_effect", effect: { op: "pr_comment" } });
    expect(steps.decideHumanEffects(approved, read(green), now), "held: the driver's merge").toMatchObject({ kind: "perform_effect", effect: { op: "merge_pr", via: "owner" } });
    expect(decided(held(approved), read(green), now), "held: the driver's merge is not hidden behind the comment").toMatchObject({ kind: "perform_effect", effect: { op: "merge_pr", via: "owner", approval: "r1" } });

    const steered = progress({ intents: { prRetries: [], answers: new Map(), controls: [{ id: control, kind: "steer", text: "Use the v2 API.", reason: "owner", requestedAt: after(1_000), delivered: null, settled: null }], stop: null } });
    expect(nextJobStep(held(steered), fresh, now), "the driver's own message starts its turn").toMatchObject({ kind: "request_turn", cause: { kind: "steer", control } });
  });

  test("held, an automatic merge in retry at an older head does not block the driver's approved merge at the current head; not held, the old merge runs first", () => {
    const older = "c".repeat(40);
    const auto: Effect = { op: "merge_pr", id: mergeEffectId(job, older, "auto"), number: 7, headSha: older, method: "squash", via: "auto", approval: null };
    const retrying: [EffectId, EffectView] = [auto.id, { effect: auto, startedAt: stageAt, state: { state: "retry", attempt: 1, nextAt: stageAt, error: "GitHub answered 502" } }];
    const approved = atPr(green, { approvals: [{ requestId: "r1", headSha: HEAD, by: ALICE }], effects: new Map([retrying]) });
    expect(decided(held(approved), read(green), now), "held: the driver's merge at the current head").toMatchObject({ kind: "perform_effect", effect: { op: "merge_pr", via: "owner", headSha: HEAD, approval: "r1" } });
    expect(decided(approved, read(green), now), "not held: the open automatic merge at the older head, which answers head_moved").toMatchObject({ kind: "perform_effect", effect: { op: "merge_pr", via: "auto", headSha: older } });
  });

  test("a PR merged by hand settles as human_merge while held, though an automatic merge at an older head is open in retry; not held, the old merge runs first", () => {
    const older = "c".repeat(40);
    const auto: Effect = { op: "merge_pr", id: mergeEffectId(job, older, "auto"), number: 7, headSha: older, method: "squash", via: "auto", approval: null };
    const retrying: [EffectId, EffectView] = [auto.id, { effect: auto, startedAt: stageAt, state: { state: "retry", attempt: 1, nextAt: stageAt, error: "GitHub answered 502" } }];
    const merged = observation({ state: "merged", mergedSha: "b".repeat(40), mergedBy: "jan" });
    const p = atPr(merged, { effects: new Map([retrying]) });
    expect(nextJobStep(held(p), read(merged), now), "held").toMatchObject({ kind: "record", fact: { kind: "human_merge" } });
    expect(nextJobStep(p, read(merged), now), "not held").toMatchObject({ kind: "perform_effect", effect: { op: "merge_pr", via: "auto", headSha: older } });
    const settled = { ...p, job: { ...p.job, stage: "merged" as const } };
    expect(steps.decideEffects(settled, read(merged), now), "once merged, the old merge ends as merged on GitHub, not as stopped").toEqual({ kind: "cancel_effect", effect: auto, attempt: 1, reason: steps.MERGED_ON_GITHUB });
  });

  test("world steps run while held: a dead run is revived, a merged PR settles, a stop ends the job, a done turn's PR is dispatched", () => {
    const running = turn({ state: "running", pr: "none", lastFactAt: stageAt });
    const dead = progress({ attempt: { turns: [running] } });
    expect(nextJobStep(held(dead), { ...fresh, runs: new Map([["trn-1", "failed"]]) }, now)).toEqual({ kind: "revive_turn", turn: running.id, runId: "trn-1" });

    const merged = observation({ state: "merged", mergedSha: "b".repeat(40), mergedBy: "jan" });
    expect(nextJobStep(held(atPr(merged)), read(merged), now)).toMatchObject({ kind: "record", fact: { kind: "human_merge" } });

    const stop = { id: controlIdOf("stop", stageAt, "s0"), kind: "stop" as const, text: null, reason: "owner" as const, requestedAt: stageAt, delivered: null, settled: null };
    expect(nextJobStep(held(progress({ intents: { prRetries: [], answers: new Map(), controls: [], stop } })), fresh, now)).toEqual({ kind: "record", fact: { kind: "job_settled", cause: "stop" } });

    const done = progress({ attempt: { turns: [turn({ pr: "none" })] } });
    expect(nextJobStep(held(done), fresh, now)).toEqual({ kind: "dispatch_pr", turn: done.attempt.turns[0]!.id });
  });
});

describe("hand back", () => {
  const ran: EndedCommand[] = [{ id: CommandId.parse(`cmd_${"a".repeat(24)}`), text: "npm test -- --update", by: ALICE, outcome: "exit_nonzero", exitCode: 1 }];

  test("a note becomes the steer, and commands since the turn add the fixed paragraph and their lines", () => {
    expect(handBackSteer("pr", null, [])).toEqual({ steer: null });
    expect(handBackSteer("pr", "  ", [])).toEqual({ steer: null });
    expect(handBackSteer("pr", "Use the v2 API.", [])).toEqual({ steer: "Use the v2 API." });
    const both = handBackSteer("implementing", "Use the v2 API.", ran);
    expect("steer" in both && both.steer).toStartWith(`Use the v2 API.\n\n${COMMANDS_PARAGRAPH}`);
    expect("steer" in both && both.steer).toContain("npm test -- --update");
    expect("steer" in both && both.steer).toContain("exit 1");
    const only = handBackSteer("pr", null, ran);
    expect("steer" in only && only.steer).toStartWith(COMMANDS_PARAGRAPH);
    const many = Array.from({ length: 40 }, (_, i) => ({ ...ran[0]!, text: `${"x".repeat(1_900)} ${i}` }));
    const clipped = handBackSteer("pr", "n".repeat(3_000), many);
    expect("steer" in clipped && (clipped.steer ?? "").length, "the steer fits a control message").toBeLessThanOrEqual(4_000);
  });

  test("a command still running is named in the steer, so the turn after it keeps its edits", () => {
    const running = { id: CommandId.parse(`cmd_${"b".repeat(24)}`), text: "bun run codegen", by: ALICE, runId: null };
    const steer = handBackSteer("implementing", null, [...ran, running]);
    expect("steer" in steer && steer.steer).toStartWith(COMMANDS_PARAGRAPH);
    expect("steer" in steer && steer.steer).toContain("bun run codegen");
    expect("steer" in steer && steer.steer).toContain("still running");
  });

  test("a hand back at waiting after commands writes no steer and commits; the answer prompt carries the command lines", () => {
    expect(handBackSteer("waiting", "Use the v2 API.", ran), "a note at waiting is refused, as a steer is").toEqual({ refused: "no_control" });
    expect(handBackSteer("waiting", null, ran), "no note at waiting commits with no steer").toEqual({ steer: null });

    const question = { id: agentQuestionId(TurnId.parse("turn_1"), 2), source: "agent" as const, text: "Which name?", options: ["max_items", "limit"], turn: TurnId.parse("turn_1"), askedAt: stageAt };
    const waiting = (unpushed: EndedCommand[]) =>
      progress({ job: { stage: "waiting" }, question, intents: { prRetries: [], answers: new Map([[question.id, { questionId: question.id, option: 1, text: "", by: ALICE }]]), controls: [], stop: null }, commands: { open: null, unpushed } });
    const step = nextJobStep(waiting(ran), fresh, now);
    expect(step).toMatchObject({ kind: "request_turn", cause: { kind: "answer" } });
    const prompt = step.kind === "request_turn" ? step.prompt : "";
    expect(prompt).toContain(COMMANDS_PARAGRAPH);
    expect(prompt).toContain("npm test -- --update");
    expect(prompt).toContain("exit 1");
    const plain = nextJobStep(waiting([]), fresh, now);
    expect(plain.kind === "request_turn" && plain.prompt, "no command, no paragraph").not.toContain(COMMANDS_PARAGRAPH);
  });

  test("the answer prompt at waiting carries the commands no turn has pushed, though a later turn was requested", () => {
    const T1 = TurnId.parse("turn_1");
    const T2 = TurnId.parse("turn_2");
    const C1 = CommandId.parse(`cmd_${"a".repeat(24)}`);
    const facts: CommandFact[] = [
      { kind: "turn_requested", turn: T1 },
      { kind: "pr_settled", turn: T1, failure: null },
      { kind: "command_requested", id: C1, text: "npm run fix", by: ALICE },
      { kind: "command_ended", id: C1, outcome: "ok", exitCode: 0 },
      { kind: "turn_requested", turn: T2 },
    ];
    const question = { id: agentQuestionId(T2, 2), source: "agent" as const, text: "Which name?", options: ["max_items", "limit"], turn: T2, askedAt: stageAt };
    const asked = turn({ id: T2, n: 2, cause: { kind: "steer", control } });
    const p = progress({
      job: { stage: "waiting" },
      question,
      attempt: { turns: [turn(), asked] },
      intents: { prRetries: [], answers: new Map([[question.id, { questionId: question.id, option: 1, text: "", by: ALICE }]]), controls: [], stop: null },
      commands: commandsOf(facts),
    });
    const step = nextJobStep(p, { ...fresh, checkedPrDispatch: new Set([T2]) }, now);
    expect(step).toMatchObject({ kind: "request_turn", cause: { kind: "answer" } });
    const prompt = step.kind === "request_turn" ? step.prompt : "";
    expect(prompt).toContain(COMMANDS_PARAGRAPH);
    expect(prompt).toContain("npm run fix");
  });

  test("wantedMerge starts no automatic merge from a hand back at waiting until the answer turn's openPr settles, though the turn was requested and reported pr", () => {
    const T1 = TurnId.parse("turn_1");
    const T2 = TurnId.parse("turn_2");
    const C1 = CommandId.parse(`cmd_${"a".repeat(24)}`);
    const facts: CommandFact[] = [
      { kind: "turn_requested", turn: T1 },
      { kind: "pr_settled", turn: T1, failure: null },
      { kind: "command_requested", id: C1, text: "npm run fix", by: ALICE },
      { kind: "command_ended", id: C1, outcome: "ok", exitCode: 0 },
      { kind: "turn_requested", turn: T2 },
    ];
    const answerTurn = turn({ id: T2, n: 2, state: "done", pr: "dispatched", prRunId: "trn-pr-2", cause: { kind: "answer", question: agentQuestionId(T1, 2) } });
    const at = (commands: CommandFact[]) => atPr(green, { autonomy: "auto", attempt: { turns: [turn(), answerTurn] }, commands: commandsOf(commands) });
    const pushing = { ...read(green), runs: new Map([["trn-pr-2", "running" as const]]) };
    const step = decided(at(facts), pushing, now);
    expect(step.kind === "perform_effect" && step.effect.op === "merge_pr", "the old head does not merge while the answer turn pushes the command's edits").toBe(false);
    expect(decided(at([...facts, { kind: "pr_settled", turn: T2, failure: null }]), pushing, now), "once that PR settles the merge may start").toMatchObject({ kind: "perform_effect", effect: { op: "merge_pr", via: "auto" } });
  });
});
