import { describe, expect, test } from "bun:test";
import { ANSWER_TEXT_MAX, AttemptNumber, briefOf, composeTurnPrompt, NOTE_MAX, ORIGIN_TASK_MAX, REPORTED_STAGES, PROMPT_MAX } from "@factory/core";
import * as agent from "./agent";
import type { EventSpec } from "./define";
import * as factory from "./factory";
import { ID_MAX, MESSAGE_PART_MAX, PATH_MAX, PREVIEW_MAX, SUMMARY_MAX, TEXT_MAX, TITLE_MAX } from "./limits";
import { encodeLine, MAX_LINE_BYTES } from "./line";
import { type AgentEvent, ATTEMPT_SCOPE, EVENT_SPECS, FACTORY_SPECS, LINE_SPECS, specFor, TURN_SPECS } from "./registry";

const isSpec = (value: unknown): value is EventSpec =>
  typeof value === "object" && value !== null && "type" in value && "stream" in value && "payload" in value && "version" in value;
const exported = [...Object.values(agent), ...Object.values(factory)].filter(isSpec);

describe("event registry", () => {
  test("every exported spec is registered, once", () => {
    expect(exported.length).toBeGreaterThan(0);
    for (const spec of exported) expect(EVENT_SPECS.filter((s) => s === spec)).toHaveLength(1);
    expect(EVENT_SPECS).toHaveLength(exported.length);
  });

  test("types are unique and specFor finds each", () => {
    const types = EVENT_SPECS.map((spec) => spec.type);
    expect(new Set(types).size).toBe(types.length);
    for (const spec of EVENT_SPECS) expect(specFor(spec.type)).toBe(spec);
  });

  test("lines carry turn events only, and never line.rejected", () => {
    for (const spec of TURN_SPECS) expect(spec.stream).toBe("turn");
    expect(LINE_SPECS.map((spec) => spec.type)).not.toContain("line.rejected");
    for (const spec of FACTORY_SPECS) expect(spec.stream).not.toBe("turn");
  });
});

describe("the attempt rule", () => {
  test("a stored attempt.started {}, a control.requested with no attempt and an effect.started with no job_attempt still parse, as attempt 1", () => {
    expect(factory.attemptStarted.payload.parse({})).toEqual({});
    const control = { control_id: "1795000000000-stop-abcdefgh", kind: "stop", text: null, reason: "owner", by: "jan", request_id: "3f1c2a8e-0000-4000-8000-000000000001" };
    expect(factory.attemptOf(factory.controlRequested.payload.parse(control).attempt)).toBe(1 as never);
    const effect = { op: "pr_comment", id: "comment:linear:FAC-1:12:decided", number: 12, event: "decided", cause: "c" };
    const started = factory.effectStarted.payload.parse({ effect_id: effect.id, args: effect, attempt: 3, run_id: "trn-1", lease_until: "2026-11-29T10:00:00.000Z" });
    expect(factory.attemptOf(started.job_attempt), "effect.started's attempt is the try number, not the job attempt").toBe(1 as never);
    expect(factory.controlRequested.payload.parse({ ...control, attempt: 2 }).attempt).toBe(2 as never);
  });

  test("every job-stream type has an ATTEMPT_SCOPE row, and no other type has one", () => {
    const jobTypes = FACTORY_SPECS.filter((spec) => spec.stream === "job").map((spec) => spec.type);
    expect(Object.keys(ATTEMPT_SCOPE).sort()).toEqual([...jobTypes].sort());
  });

  test("a sandbox.reserved stored before recipes still parses, with no pinned recipe", () => {
    expect(factory.sandboxReserved.payload.parse({ name: "fx-old" }).recipe_hash ?? null).toBeNull();
    expect(factory.sandboxReserved.payload.parse({ name: "fx-new", recipe_hash: "a".repeat(64) }).recipe_hash).toBe("a".repeat(64) as never);
    expect(() => factory.sandboxReserved.payload.parse({ name: "fx-bad", recipe_hash: "nope" })).toThrow();
  });

  test("a pr.observed with a pending Bugbot parses, and a Bugbot state an older build cannot read is refused", () => {
    const observation = {
      number: 7, state: "open", draft: false, headSha: "a".repeat(40), baseRef: "main", author: "marshal-factory[bot]", mergedSha: null, mergedBy: null, mergeable: "mergeable",
      checks: { kind: "read", value: { kind: "success", names: ["test"] } }, bugbot: { state: "pending" }, reviews: [], files: [], filesTruncated: false,
    };
    const old = factory.prObserved.payload.parse({ attempt: 1, fingerprint: "0".repeat(16), head_owned: true, observation });
    expect(old.observation.bugbot).toEqual({ state: "pending" });
    expect(() => factory.prObserved.payload.parse({ attempt: 1, fingerprint: "0".repeat(16), head_owned: true, observation: { ...observation, bugbot: { state: "absent" } } })).toThrow();
  });

  test("a repo.policy_changed stored before the Bugbot requirement still parses, and a change of only the requirement is one change", () => {
    const by = "user:owner1";
    const request_id = "6f1c7a52-3c1b-4c8e-9a43-0f3e8a2b5d10";
    const old = factory.repoPolicyChanged.payload.parse({ by, request_id, changes: { autonomy: { from: "auto", to: "trial" } } });
    expect(old.changes.require_bugbot).toBeUndefined();
    expect(factory.repoPolicyChanged.payload.parse({ by, request_id, changes: { require_bugbot: { from: false, to: true } } }).changes).toEqual({ require_bugbot: { from: false, to: true } });
    expect(() => factory.repoPolicyChanged.payload.parse({ by, request_id, changes: { require_bugbot: { from: "off", to: "on" } } })).toThrow();
  });

  test("a sandbox.attached and a turn.started stored before credentials were recorded still parse, with none", () => {
    expect(factory.sandboxAttached.payload.parse({ name: "fx-old", sandbox_id: "sbx-1", snapshot_id: "snp-1" }).credential ?? null).toBeNull();
    expect(factory.sandboxAttached.payload.parse({ name: "fx-new", sandbox_id: "sbx-1", snapshot_id: "snp-1", credential: "subscription" }).credential).toBe("subscription");
    const started = { turn_id: "turn_1", run_id: "trn-1", sandbox_id: "sbx-1", deadline: "2026-11-29T10:00:00.000Z" };
    expect(factory.turnStarted.payload.parse(started).credential ?? null).toBeNull();
    expect(factory.turnStarted.payload.parse({ ...started, credential: "proxy" }).credential).toBe("proxy");
    expect(() => factory.turnStarted.payload.parse({ ...started, credential: "borrowed" })).toThrow();
  });

  test("a writer stamps no attempt on attempt 1, so its rows parse on a build older than the attempt rule", () => {
    expect(factory.attemptIfLater(1 as never)).toBeUndefined();
    expect(factory.attemptIfLater(2 as never)).toBe(2 as never);
  });
});

const wide = (n: number) => "ü".repeat(n);
const id = wide(ID_MAX);
const largest: AgentEvent[] = [
  { type: "session.ready", payload: { harness: "claude", harness_version: id, session_id: id, resumed: true, mode: id } },
  { type: "prompt.sent", payload: { input_id: id, source: "steer", text: wide(TEXT_MAX) } },
  { type: "agent.message", payload: { message_id: id, part: Number.MAX_SAFE_INTEGER, role: "thought", text: wide(MESSAGE_PART_MAX) } },
  { type: "agent.plan", payload: { entries: Array.from({ length: 50 }, () => ({ content: wide(TITLE_MAX), status: "in_progress" as const })) } },
  { type: "tool.started", payload: { call_id: id, title: wide(TITLE_MAX), kind: id, input: wide(PREVIEW_MAX) } },
  {
    type: "tool.finished",
    payload: {
      call_id: id,
      status: "completed",
      output: wide(PREVIEW_MAX),
      diffs: Array.from({ length: 50 }, () => ({ path: wide(PATH_MAX), added: Number.MAX_SAFE_INTEGER, removed: Number.MAX_SAFE_INTEGER })),
    },
  },
  { type: "permission.decided", payload: { call_id: id, title: wide(TITLE_MAX), decision: "allow", reason: wide(TITLE_MAX) } },
  {
    type: "stage.reported",
    payload: { stage: "waiting", summary: wide(SUMMARY_MAX), question: { text: wide(SUMMARY_MAX), options: [wide(TITLE_MAX), wide(TITLE_MAX), wide(TITLE_MAX)] } },
  },
  { type: "pr.requested", payload: { title: wide(200), body: wide(TEXT_MAX) } },
  { type: "agent.usage", payload: { session_cost_usd: Number.MAX_VALUE, context_used: Number.MAX_SAFE_INTEGER, context_size: Number.MAX_SAFE_INTEGER } },
  { type: "control.received", payload: { control_id: id, control: "cancel" } },
  { type: "driver.notice", payload: { level: "error", code: id, message: wide(SUMMARY_MAX) } },
  {
    type: "driver.finished",
    payload: {
      stop: "max_turn_requests",
      stopped_by: id,
      tokens: { input: Number.MAX_SAFE_INTEGER, output: Number.MAX_SAFE_INTEGER, cache_read: Number.MAX_SAFE_INTEGER, cache_write: Number.MAX_SAFE_INTEGER },
      error: wide(SUMMARY_MAX),
    },
  },
];

describe("line size", () => {
  test("the largest legal payload of every line spec, all escaped to 6 bytes a unit, encodes under MAX_LINE_BYTES", () => {
    expect(largest.map((event) => event.type).sort()).toEqual(LINE_SPECS.map((spec) => spec.type).sort());
    for (const event of largest) expect(encodeLine(Number.MAX_SAFE_INTEGER, new Date(), event).length).toBeLessThan(MAX_LINE_BYTES);
  });

  test("every reported stage but waiting is a plain report", () => {
    for (const stage of REPORTED_STAGES.filter((s) => s !== "waiting")) expect(agent.StageReport.safeParse({ stage, summary: "s" }).success).toBe(true);
  });
});

describe("pr.opened", () => {
  const opened = (url: string) => factory.prOpened.payload.safeParse({ turn_id: "dashboard_0f0f.1.1", number: 7, url, head_sha: "a".repeat(40) });

  test("keeps an https link to the pull request", () => {
    expect(opened("https://github.com/o/r/pull/7").success).toBe(true);
  });

  test.each(["javascript:alert(1)", "data:text/html,hi", "http://github.com/o/r/pull/7", "vbscript:x"])("refuses %p, which the dashboard would render as a link", (url) => {
    expect(opened(url).success).toBe(false);
  });
});

test("TASK_MAX does not move when TURN_KINDS loses nudge and handback: conflict's opener is the longest", () => {
  expect(factory.TASK_MAX).toBe(15_426);
});

test("a retried attempt's start prompt fits a start turn: PROMPT_MAX is at most TASK_MAX", () => {
  expect(PROMPT_MAX).toBeLessThanOrEqual(factory.TASK_MAX);
});

describe("an answer prompt at the schema maxima fits a turn", () => {
  const lines = (n: number) => "a\n".repeat(n / 2);
  const two = AttemptNumber.parse(2);
  const record = {
    of: AttemptNumber.parse(1),
    by: "user:u1",
    request_id: "11111111-1111-4111-8111-111111111111",
    note: lines(NOTE_MAX),
    failure: { cause: "stop", outcome: "cancelled", at: "2026-11-26T10:00:00.000Z" },
    pr: { number: 12, url: `https://github.com/acme/web/pull/${"9".repeat(250)}`, closedBy: "factory" },
    spendUsd: 3.5,
    keepSandboxUntil: "2026-11-29T10:00:00.000Z",
  } as const;
  const first = { n: AttemptNumber.parse(1), branch: "factory/d-abc", retry: null };
  const retried = { n: two, branch: "factory/d-abc-a2", retry: briefOf(record, two, "d-abc") };
  const agentAsked = { source: "agent", text: lines(SUMMARY_MAX), options: [lines(TITLE_MAX), lines(TITLE_MAX), lines(TITLE_MAX)] } as const;
  const factoryAsked = { source: "factory", text: lines(SUMMARY_MAX), options: [] } as const;

  test.each([
    ["attempt 1", "agent", first, agentAsked],
    ["attempt 1", "factory", first, factoryAsked],
    ["a retried attempt", "agent", retried, agentAsked],
    ["a retried attempt", "factory", retried, factoryAsked],
  ] as const)("%s, %s question", (_, __, attempt, question) => {
    const job = { task: lines(ORIGIN_TASK_MAX * 2), branch: attempt.branch, attempt };
    const prompt = composeTurnPrompt({ kind: "answer", question, answer: { option: question.source === "agent" ? 2 : null, text: lines(ANSWER_TEXT_MAX) }, job });
    expect(prompt.length, "TASK_MAX is turn.requested's prompt limit less the answer wrapper").toBeLessThanOrEqual(factory.TASK_MAX);
    expect(prompt).toContain("git status and git log first");
    expect(prompt).toEndWith("report waiting with one more concrete question.");
  });
});
