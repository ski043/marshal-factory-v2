import { describe, expect, test } from "bun:test";
import { REPORTED_STAGES } from "@factory/core";
import * as agent from "./agent";
import type { EventSpec } from "./define";
import * as factory from "./factory";
import { ID_MAX, MESSAGE_PART_MAX, PATH_MAX, PREVIEW_MAX, SUMMARY_MAX, TEXT_MAX, TITLE_MAX } from "./limits";
import { encodeLine, MAX_LINE_BYTES } from "./line";
import { type AgentEvent, EVENT_SPECS, FACTORY_SPECS, LINE_SPECS, specFor, TURN_SPECS } from "./registry";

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
