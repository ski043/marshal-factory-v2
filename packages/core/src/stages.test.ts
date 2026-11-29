import { describe, expect, test } from "bun:test";
import { canTransition, CAUSES, causeOf, decideStage, FACTORY_CAUSES, factoryEventId, RETIRED_CAUSES, reportMoveId, retryMoveId, type Cause, type Stage, STAGES, STAGE_TRANSITIONS, StoredCause } from "./stages";

const WORKING: Stage[] = ["queued", "triage", "investigating", "implementing", "verifying"];
const NON_TERMINAL = STAGES.filter((stage) => stage !== "merged" && stage !== "failed");

const allowed: [Stage, Stage, Cause][] = [
  ["queued", "triage", "report"],
  ["triage", "investigating", "report"],
  ["triage", "implementing", "report"],
  ["triage", "waiting", "report"],
  ["triage", "failed", "report"],
  ["triage", "verifying", "report"],
  ["implementing", "implementing", "report"],
  ["investigating", "implementing", "report"],
  ["investigating", "waiting", "report"],
  ["implementing", "verifying", "report"],
  ["verifying", "implementing", "report"],
  ["verifying", "pr", "report"],
  ["pr", "pr", "report"],
  ["pr", "implementing", "conflict"],
  ["pr", "implementing", "changes"],
  ["pr", "implementing", "ci_failed"],
  ["pr", "merged", "merged"],
  ["pr", "failed", "stop"],
  ["waiting", "queued", "resume"],
  ["waiting", "failed", "closed"],
  ["triage", "failed", "closed"],
  ["implementing", "failed", "closed"],
  ["pr", "failed", "closed"],
  ["waiting", "failed", "stop"],
  ["waiting", "triage", "report"],
  ["failed", "merged", "merged"],
  ["failed", "queued", "retry"],
  ...WORKING.flatMap((from): [Stage, Stage, Cause][] => [
    [from, "failed", "turn_failed"],
    [from, "failed", "stop"],
    [from, "merged", "merged"],
  ]),
  ...NON_TERMINAL.flatMap((from): [Stage, Stage, Cause][] => [
    [from, "pr", "pr_result"],
    [from, "waiting", "pr_result"],
  ]),
];

const forbidden: [Stage, Stage, Cause][] = [
  ...STAGES.flatMap((to) => CAUSES.map((cause): [Stage, Stage, Cause] => ["merged", to, cause])),
  ...STAGES.flatMap((to) =>
    CAUSES.filter((c) => !(c === "merged" && to === "merged") && !(c === "retry" && to === "queued")).map((cause): [Stage, Stage, Cause] => ["failed", to, cause]),
  ),
  ...STAGES.flatMap((from): [Stage, Stage, Cause][] => [
    [from, "queued", "report"],
    [from, "merged", "report"],
  ]),
  ...STAGES.filter((s) => s !== "waiting").map((from): [Stage, Stage, Cause] => [from, "queued", "resume"]),
  ...STAGES.filter((s) => s !== "pr").map((from): [Stage, Stage, Cause] => [from, "implementing", "conflict"]),
  ...STAGES.filter((s) => s !== "pr").map((from): [Stage, Stage, Cause] => [from, "implementing", "changes"]),
  ...STAGES.filter((s) => s !== "pr").map((from): [Stage, Stage, Cause] => [from, "implementing", "ci_failed"]),
  ...STAGES.filter((s) => s !== "implementing").map((to): [Stage, Stage, Cause] => ["pr", to, "changes"]),
  ...STAGES.filter((s) => s !== "implementing").map((to): [Stage, Stage, Cause] => ["pr", to, "ci_failed"]),
  ["pr", "failed", "conflict"],
  ["waiting", "failed", "turn_failed"],
  ["pr", "failed", "turn_failed"],
  ...WORKING.flatMap((from) => STAGES.filter((to) => to !== "failed").map((to): [Stage, Stage, Cause] => [from, to, "turn_failed"])),
  ["failed", "failed", "closed"],
  ["merged", "failed", "closed"],
  ["pr", "verifying", "conflict"],
  ...NON_TERMINAL.flatMap((from) => STAGES.filter((to) => to !== "pr" && to !== "waiting").map((to): [Stage, Stage, Cause] => [from, to, "pr_result"])),
];

describe("STAGE_TRANSITIONS", () => {
  test.each(allowed)("%s -> %s (%s) is allowed", (from, to, cause) => {
    expect(canTransition(from, to, cause)).toBe(true);
  });

  test.each(forbidden)("%s -> %s (%s) is forbidden", (from, to, cause) => {
    expect(canTransition(from, to, cause)).toBe(false);
  });

  test("failed → queued is accepted only for cause retry, and retry moves nothing else", () => {
    expect(CAUSES.filter((cause) => canTransition("failed", "queued", cause))).toEqual(["retry"]);
    for (const from of STAGES) for (const to of STAGES) expect(canTransition(from, to, "retry"), `${from} -> ${to}`).toBe(from === "failed" && to === "queued");
    const failed = { key: "FAC-7", stage: "failed" as Stage, stageAt: new Date(1_000), attempt: 2, stageEventId: "turn_failed:turn_a" };
    expect(decideStage(failed, { stage: "queued", at: new Date(2_000), eventId: retryMoveId("linear:FAC-7", 2), branch: "factory/FAC-7-a2" })).toEqual({ outcome: "apply", cause: "retry" });
  });

  test("V1's budget cause is gone", () => {
    expect(CAUSES).not.toContain("budget" as Cause);
    expect(causeOf("budget:FAC-1:2")).toBe("report");
  });
});

describe("retired causes", () => {
  test("a stored watchdog move still parses, and no transition accepts it", () => {
    expect(StoredCause.parse("watchdog")).toBe("watchdog");
    expect(CAUSES).not.toContain("watchdog" as Cause);
    for (const cause of RETIRED_CAUSES) {
      expect(STAGES.filter((from) => cause in STAGE_TRANSITIONS[from])).toEqual([]);
      expect(causeOf(`${cause}:FAC-7:1`)).toBe(cause);
    }
    const row = { key: "FAC-7", stage: "implementing" as Stage, stageAt: new Date(1_000), attempt: 1, stageEventId: null };
    expect(decideStage(row, { stage: "failed", at: new Date(2_000), eventId: "watchdog:FAC-7:1" })).toEqual({
      outcome: "refuse",
      cause: "watchdog",
      reason: "implementing -> failed (watchdog) is not in STAGE_TRANSITIONS",
    });
    expect(decideStage({ ...row, stage: "failed" }, { stage: "queued", at: new Date(2_000), eventId: "reclaim:FAC-7:2" })).toMatchObject({ outcome: "refuse", cause: "reclaim" });
  });
});

describe("causeOf", () => {
  test.each([...FACTORY_CAUSES])("a %s event id names its cause", (cause) => {
    expect(causeOf(factoryEventId(cause, "abc", 2, "x"))).toBe(cause);
  });

  test("any other id is the agent's report", () => {
    expect(causeOf("6e4900b4c22c2f3554c3955c41923e5ebe07a3ff")).toBe("report");
    expect(causeOf("regress-1-7")).toBe("report");
  });
});

describe("decideStage", () => {
  const row = { key: "FAC-7", stage: "implementing" as Stage, stageAt: new Date(1_000), attempt: 2, stageEventId: "e-1" };
  const move = (over: Partial<Parameters<typeof decideStage>[1]>) => decideStage(row, { stage: "verifying", at: new Date(2_000), eventId: "e-2", ...over });

  test("a newer report on the current attempt applies", () => {
    expect(move({})).toEqual({ outcome: "apply", cause: "report" });
    expect(move({ branch: "factory/FAC-7-a2" })).toEqual({ outcome: "apply", cause: "report" });
    expect(move({ at: new Date(1_000) })).toEqual({ outcome: "apply", cause: "report" });
  });

  test("a duplicate, an older report and an earlier attempt's report are skipped", () => {
    expect(move({ eventId: "e-1" })).toEqual({ outcome: "skip", cause: "report", reason: "already applied" });
    expect(move({ at: new Date(500) })).toEqual({ outcome: "skip", cause: "report", reason: "stale" });
    expect(move({ branch: "factory/FAC-7" })).toEqual({ outcome: "skip", cause: "report", reason: "earlier attempt" });
  });

  test("reports of one turn are ordered by their line's seq, not by the time their transaction started", () => {
    const after20 = { ...row, stageEventId: reportMoveId("turn_a", 20), stageAt: new Date(2_000) };
    expect(decideStage(after20, { stage: "verifying", at: new Date(1_000), eventId: reportMoveId("turn_a", 21) })).toEqual({ outcome: "apply", cause: "report" });
    expect(decideStage(after20, { stage: "verifying", at: new Date(3_000), eventId: reportMoveId("turn_a", 19) })).toEqual({ outcome: "skip", cause: "report", reason: "stale" });
    expect(decideStage(after20, { stage: "verifying", at: new Date(1_000), eventId: reportMoveId("turn_b", 1) })).toEqual({ outcome: "skip", cause: "report", reason: "stale" });
  });

  test("only the factory marks a job merged", () => {
    expect(move({ stage: "merged" })).toEqual({ outcome: "refuse", cause: "report", reason: "implementing -> merged (report) is not in STAGE_TRANSITIONS" });
  });

  test("a report after failed is refused", () => {
    expect(decideStage({ ...row, stage: "failed" }, { stage: "pr", at: new Date(2_000), eventId: "e-3", branch: "factory/FAC-7-a2" })).toEqual({
      outcome: "refuse",
      cause: "report",
      reason: "failed -> pr (report) is not in STAGE_TRANSITIONS",
    });
  });

  const prResultFrom = (stage: Stage, to: Stage) =>
    decideStage({ ...row, stage, stageEventId: reportMoveId("turn_a", 9) }, { stage: to, at: new Date(2_000), eventId: factoryEventId("pr_result", to, "turn_a"), branch: "factory/FAC-7-a2" });

  test.each(NON_TERMINAL.flatMap((from) => (["pr", "waiting"] as const).map((to) => [from, to] as const)))("a PR result moves a job at %s to %s", (from, to) => {
    expect(prResultFrom(from, to)).toEqual({ outcome: "apply", cause: "pr_result" });
  });

  test.each(["merged", "failed"] as const)("a PR result leaves a %s job where it is", (from) => {
    expect(prResultFrom(from, "pr")).toMatchObject({ outcome: "refuse", cause: "pr_result" });
  });

  test("a failed check on the PR sends the agent back to implementing", () => {
    const pr = { ...row, stage: "pr" as Stage };
    expect(decideStage(pr, { stage: "implementing", at: new Date(2_000), eventId: factoryEventId("ci_failed", "FAC-7", "h1") })).toEqual({ outcome: "apply", cause: "ci_failed" });
    expect(decideStage(row, { stage: "implementing", at: new Date(2_000), eventId: factoryEventId("ci_failed", "FAC-7", "h1") })).toMatchObject({ outcome: "refuse" });
  });
});
