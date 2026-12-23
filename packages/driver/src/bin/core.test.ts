import { controlIdOf, HARNESS_IDS, type HarnessId, outcomeOf, steerPrompt, TurnId } from "@factory/core";
import { type AgentEvent, parseLine, TEXT_MAX } from "@factory/events";
import { readAcpFixture } from "@factory/testing";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { DRIVER_PROTOCOL, type TurnInput } from "../protocol";
import { classify, readLines } from "./acp";
import { HARNESS_PROFILES, type HarnessProfile, SESSION_META } from "./harness";
import { ASK_QUESTION_SKIP, type DriverFinished, type DriverInput, type DriverOutput, type DriverState, driverStep, initialDriverState, lineDelta, MODEL_RETRIES_MAX, type McpServer } from "./core";
import { TURN_LIMITS } from "./limits";
import { fileURLToPath } from "node:url";

const CLAUDE = HARNESS_PROFILES.claude;
const FIXTURES = fileURLToPath(new URL("../../../testing/fixtures/acp/", import.meta.url));
const MCP: McpServer = { name: "factory", command: "node", args: ["/opt/factory/driver/x/report-mcp.mjs"], env: [] };
const turn = TurnId.parse("turn_test");
const INPUT: TurnInput = { protocol: DRIVER_PROTOCOL, turn_id: turn, input_id: turn, prompt: "do it", resume: null, cwd: "/workspace/demo", model: null, harness: "claude", auth: { kind: "proxy", base_url: "https://factory.test/api/llm", token: `sft1.dHVybg.${"A".repeat(43)}` } };

class Harness {
  state: DriverState = initialDriverState;
  readonly out: DriverOutput[] = [];
  feed(...inputs: DriverInput[]): DriverOutput[] {
    const batch: DriverOutput[] = [];
    for (const input of inputs) {
      const step = driverStep(this.state, input);
      this.state = step.state;
      batch.push(...step.out);
    }
    this.out.push(...batch);
    return batch;
  }
  get events(): AgentEvent[] {
    return this.out.flatMap((o) => (o.kind === "emit" || o.kind === "end" ? [o.event] : []));
  }
  requests(method: string) {
    return this.out.flatMap((o) => (o.kind === "acp.request" && o.method === method ? [o] : []));
  }
  prompting(input: TurnInput = INPUT) {
    this.feed({ kind: "boot", input, profile: CLAUDE, mcp: MCP, now: 0 });
    this.feed({ kind: "acp.response", request: 0, result: { agentInfo: { version: "0.110.1" }, agentCapabilities: { loadSession: true } } });
    this.feed({ kind: "acp.response", request: 1, result: { sessionId: "s1", modes: { currentModeId: "auto" } } });
    this.feed({ kind: "acp.response", request: 2, result: {} });
    return this;
  }
}

const acpError = (message: string, code: number | null = null, data: unknown = null) => ({ code, message, data });
const update = (u: object, now = 0): DriverInput => ({ kind: "acp.update", update: u, now });
const chunk = (text: string, now = 0, sessionUpdate = "agent_message_chunk") => update({ sessionUpdate, content: { type: "text", text } }, now);

function replay(name: string) {
  const records = readAcpFixture(`${FIXTURES}${name}.acp.jsonl`);
  const live = readFileSync(`${FIXTURES}${name}.events.jsonl`, "utf8").trim().split("\n").map(parseLine);
  const first = live[1];
  if (first?.kind !== "event" || first.event.type !== "prompt.sent") throw new Error("fixture's line 2 is not prompt.sent");
  const sent = records.filter((r) => r.dir === "out").map((r) => r.frame);
  const promptFrame = sent.find((f) => f.method === "session/prompt") as { params: { prompt: { text: string }[] } };
  const newFrame = sent.find((f) => f.method === "session/new") as { params: { cwd: string; mcpServers: McpServer[] } };
  const input: TurnInput = {
    ...INPUT,
    turn_id: TurnId.parse(first.event.payload.input_id),
    input_id: first.event.payload.input_id,
    prompt: promptFrame.params.prompt[0]?.text ?? "",
    cwd: newFrame.params.cwd,
  };
  const h = new Harness();
  h.feed({ kind: "boot", input, profile: CLAUDE, mcp: newFrame.params.mcpServers[0] as McpServer, now: 0 });
  let ticked = 0;
  let replyTo = 0;
  for (const record of records) {
    for (; ticked + 250 <= record.t; ticked += 250) h.feed({ kind: "tick", now: ticked + 250 });
    if (record.dir === "report") h.feed({ kind: "report", request: record.frame as never, replyTo: replyTo++ });
    if (record.dir !== "in") continue;
    const message = classify(record.frame);
    if (message?.kind === "response") h.feed({ kind: "acp.response", request: message.id, result: message.result });
    if (message?.kind === "error") h.feed({ kind: "acp.error", request: message.id, error: message.error });
    if (message?.kind === "update") h.feed({ kind: "acp.update", update: message.update, now: record.t });
    if (message?.kind === "permission") h.feed({ kind: "acp.permission", request: message.id, toolCall: message.toolCall, options: message.options });
  }
  return { h, live: live.flatMap((l) => (l.kind === "event" ? [l.event] : [])), sent };
}

/** Independent of where a 1 s flush fell. */
const merged = (events: AgentEvent[]) =>
  events.reduce<AgentEvent[]>((acc, e) => {
    const prev = acc.at(-1);
    if (e.type === "agent.message" && prev?.type === "agent.message" && prev.payload.message_id === e.payload.message_id) {
      return [...acc.slice(0, -1), { ...prev, payload: { ...prev.payload, text: prev.payload.text + e.payload.text } }];
    }
    return [...acc, e.type === "agent.message" ? { ...e, payload: { ...e.payload, part: 0 } } : e];
  }, []);

describe("driverStep over the live recording (claude-agent-acp 0.110.1)", () => {
  const { h, live, sent } = replay("claude-0.110.1-turn");

  test("replaying the recorded frames reproduces the live log, event for event", () => {
    expect(merged(h.events)).toEqual(merged(live));
  });

  test("the log holds the full turn: session, prompt, tool pairs, both reports, the PR request, cost, and the terminal line", () => {
    const types = h.events.map((e) => e.type);
    expect(types.slice(0, 2)).toEqual(["session.ready", "prompt.sent"]);
    expect(types.at(-1)).toBe("driver.finished");
    expect(types.filter((t) => t === "tool.started").length).toBe(types.filter((t) => t === "tool.finished").length);
    expect(h.events.filter((e) => e.type === "stage.reported").map((e) => e.payload.stage)).toEqual(["implementing", "verifying"]);
    expect(types.filter((t) => t === "pr.requested")).toHaveLength(1);
    expect(types.filter((t) => t === "agent.usage")).toHaveLength(1);
    expect(h.events.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "end_turn", stopped_by: null } });
  });

  test("every tool.started precedes its tool.finished", () => {
    const started = new Set<string>();
    for (const e of h.events) {
      if (e.type === "tool.started") started.add(e.payload.call_id);
      if (e.type === "tool.finished") expect(started.has(e.payload.call_id)).toBe(true);
    }
  });

  test("a tool's title and input come from the update that filled them in, not Claude's placeholders", () => {
    const bash = h.events.find((e) => e.type === "tool.started" && e.payload.kind === "execute");
    expect(bash?.type === "tool.started" && bash.payload.title).not.toBe("Terminal");
    expect(bash?.type === "tool.started" && JSON.parse(bash.payload.input)).toHaveProperty("command");
  });

  test("the message parts concatenate to exactly the streamed chunks", () => {
    const chunks = readAcpFixture(`${FIXTURES}claude-0.110.1-turn.acp.jsonl`)
      .flatMap((r) => {
        const m = r.dir === "in" ? classify(r.frame) : null;
        const u = m?.kind === "update" ? (m.update as { sessionUpdate: string; content?: { text?: string } }) : null;
        return u?.sessionUpdate === "agent_message_chunk" ? [u.content?.text ?? ""] : [];
      })
      .join("");
    const text = h.events.flatMap((e) => (e.type === "agent.message" ? [e.payload.text] : [])).join("");
    expect(text).toBe(chunks);
  });

  test("the reducer asked for the same ACP requests, in order, as the live driver sent", () => {
    expect(h.out.flatMap((o): string[] => (o.kind === "acp.request" ? [o.method] : []))).toEqual(sent.flatMap((f) => (typeof f.method === "string" ? [f.method] : [])));
  });
});

describe("driverStep lifecycle", () => {
  test("a session/load replay emits nothing until the load answers, then the turn reports resumed", () => {
    const h = new Harness();
    h.feed({ kind: "boot", input: { ...INPUT, resume: { session_id: "old" } }, profile: CLAUDE, mcp: MCP, now: 0 });
    h.feed({ kind: "acp.response", request: 0, result: { agentInfo: { version: "1" }, agentCapabilities: { loadSession: true } } });
    expect(h.requests("session/load")).toHaveLength(1);
    h.feed(
      update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "earlier prompt" } }),
      chunk("earlier answer"),
      update({ sessionUpdate: "tool_call", toolCallId: "old1", title: "Write", kind: "edit", status: "completed", rawInput: { path: "x" } }),
    );
    expect(h.events).toEqual([]);
    h.feed({ kind: "acp.response", request: 1, result: { modes: { currentModeId: "bypassPermissions" } } });
    expect(h.events.map((e) => e.type)).toEqual(["session.ready", "prompt.sent"]);
    expect(h.events[0]).toMatchObject({ payload: { session_id: "old", resumed: true, mode: "bypassPermissions" } });
    expect(h.requests("session/new")).toEqual([]);
  });

  test("a failed load falls back to a new session with a warning", () => {
    const h = new Harness();
    h.feed({ kind: "boot", input: { ...INPUT, resume: { session_id: "old" } }, profile: CLAUDE, mcp: MCP, now: 0 });
    h.feed({ kind: "acp.response", request: 0, result: { agentCapabilities: { loadSession: true } } });
    h.feed({ kind: "acp.error", request: 1, error: acpError("no such session") });
    expect(h.events).toMatchObject([{ type: "driver.notice", payload: { level: "warn", code: "load_failed" } }]);
    expect(h.requests("session/new")).toHaveLength(1);
  });

  test("a cancelled prompt's tokens come from _meta.quota.model_usage, not the zeros in usage", () => {
    const h = new Harness().prompting();
    h.feed({
      kind: "acp.response",
      request: 3,
      result: {
        stopReason: "cancelled",
        usage: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 },
        _meta: { quota: { model_usage: [{ model: "claude-haiku-5-5", token_count: { inputTokens: 2, cachedInputTokens: 18741, cachedWriteTokens: 82, outputTokens: 200 } }] } },
      },
    });
    expect(h.events.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "cancelled", tokens: { input: 2, output: 200, cache_read: 18741, cache_write: 82 } } });
  });

  test("stop sends session/cancel; a tick past the kill deadline kills the agent and ends the turn stopped", () => {
    const h = new Harness().prompting();
    const stop = h.feed({ kind: "control", message: { type: "stop", control_id: "deadline", reason: "deadline" }, now: 1_000 });
    expect(stop).toContainEqual({ kind: "acp.notify", method: "session/cancel", params: { sessionId: "s1" } });
    expect(h.feed({ kind: "tick", now: 1_000 + CLAUDE.cancelGraceMs - 1 })).toEqual([]);
    const late = h.feed({ kind: "tick", now: 1_000 + CLAUDE.cancelGraceMs });
    expect(late.map((o) => o.kind)).toEqual(["killAgent", "end"]);
    expect(h.events.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "stopped", stopped_by: "deadline" } });
    expect(h.events.filter((e) => e.type === "prompt.sent")).toHaveLength(1);
    expect(h.feed(chunk("too late"), { kind: "acp.response", request: 3, result: { stopReason: "cancelled" } })).toEqual([]);
  });

  test.each([
    ["deadline", "stopped_deadline"],
    ["job-stop-1", "cancelled"],
  ] as const)("an agent that exits after stop %s ends the turn stopped by that control, not as a crash", (controlId, outcome) => {
    const h = new Harness().prompting();
    h.feed({ kind: "control", message: { type: "stop", control_id: controlId, reason: controlId === "deadline" ? "deadline" : "job_stopped" }, now: 0 });
    h.feed({ kind: "agent.exit", code: null, signal: "SIGKILL" });
    const finished = h.events.at(-1);
    expect(finished).toMatchObject({ type: "driver.finished", payload: { stop: "stopped", stopped_by: controlId, error: null } });
    if (finished?.type !== "driver.finished") throw new Error("no driver.finished");
    expect(outcomeOf({ stop: finished.payload.stop, stoppedBy: finished.payload.stopped_by })).toBe(outcome);
  });

  test("an agent that exits mid-prompt without a stop ends the turn agent_exited", () => {
    const h = new Harness().prompting();
    h.feed({ kind: "agent.exit", code: 1, signal: null });
    expect(h.events.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "agent_exited", stopped_by: null, error: "agent exited (code 1)" } });
  });

  test("a prompt that resolves cancelled after a stop ends stopped by that control", () => {
    const h = new Harness().prompting();
    h.feed({ kind: "control", message: { type: "stop", control_id: "job-stop-1", reason: "job_stopped" }, now: 0 });
    h.feed({ kind: "acp.response", request: 3, result: { stopReason: "cancelled" } });
    expect(h.events.map((e) => e.type)).toEqual(["session.ready", "prompt.sent", "control.received", "driver.finished"]);
    expect(h.events.at(-1)).toMatchObject({ payload: { stop: "stopped", stopped_by: "job-stop-1" } });
  });

  test("a set_mode error is fatal: an error notice, driver.finished error, and no prompt", () => {
    const h = new Harness();
    h.feed({ kind: "boot", input: INPUT, profile: CLAUDE, mcp: MCP, now: 0 });
    h.feed({ kind: "acp.response", request: 0, result: {} });
    h.feed({ kind: "acp.response", request: 1, result: { sessionId: "s1" } });
    h.feed({ kind: "acp.error", request: 2, error: acpError("Mode bypassPermissions is not available in this session") });
    expect(h.events.map((e) => [e.type, "level" in e.payload ? e.payload.level : null])).toEqual([
      ["driver.notice", "error"],
      ["driver.finished", null],
    ]);
    expect(h.events.at(-1)).toMatchObject({ payload: { stop: "error" } });
    expect(h.requests("session/prompt")).toEqual([]);
    expect(h.out.at(-1)).toMatchObject({ kind: "end", event: { type: "driver.finished" } });
  });

  test("the agent exiting mid-turn ends it agent_exited, after flushing the open message", () => {
    const h = new Harness().prompting();
    h.feed(chunk("half a thought"), { kind: "agent.exit", code: 1, signal: null });
    expect(h.events.slice(-2)).toMatchObject([
      { type: "agent.message", payload: { text: "half a thought" } },
      { type: "driver.finished", payload: { stop: "agent_exited", error: "agent exited (code 1)" } },
    ]);
  });

  test("an unknown update kind twice gives one notice", () => {
    const h = new Harness().prompting();
    h.feed(update({ sessionUpdate: "hologram" }), update({ sessionUpdate: "hologram" }));
    expect(h.events.filter((e) => e.type === "driver.notice")).toEqual([
      { type: "driver.notice", payload: { level: "warn", code: "unknown_update", message: "session/update hologram" } },
    ]);
  });

  test("a report is emitted for its connection; after the end it gets an error instead", () => {
    const h = new Harness().prompting();
    const reported = h.feed({ kind: "report", request: { tool: "report_stage", args: { stage: "implementing", summary: "s" } }, replyTo: 7 });
    expect(reported).toEqual([{ kind: "emit", event: { type: "stage.reported", payload: { stage: "implementing", summary: "s" } }, replyTo: 7 }]);
    h.feed({ kind: "acp.response", request: 3, result: { stopReason: "end_turn" } });
    expect(h.feed({ kind: "report", request: { tool: "request_pr", args: { title: "t", body: "" } }, replyTo: 8 })).toEqual([
      { kind: "reportError", replyTo: 8, error: "The turn has ended." },
    ]);
  });

  test("a permission request takes the first allow option and is logged", () => {
    const h = new Harness().prompting();
    const out = h.feed({
      kind: "acp.permission",
      request: "p1",
      toolCall: { toolCallId: "t9", title: "rm -rf build" },
      options: [
        { optionId: "no", kind: "reject_once" },
        { optionId: "always", kind: "allow_always" },
        { optionId: "once", kind: "allow_once" },
      ],
    });
    expect(out.at(-1)).toEqual({ kind: "acp.permissionReply", request: "p1", optionId: "always" });
    expect(h.events.at(-1)).toMatchObject({ type: "permission.decided", payload: { call_id: "t9", decision: "allow" } });
  });
});

const CODEX_INPUT: TurnInput = { ...INPUT, harness: "codex", auth: { kind: "api_key", value: "sk-proj-not-a-real-key-0000" } };

function started(profile: HarnessProfile, input: TurnInput, session: object = { sessionId: "s1" }) {
  const h = new Harness();
  h.feed({ kind: "boot", input, profile, mcp: MCP, now: 0 });
  h.feed({ kind: "acp.response", request: 0, result: { agentInfo: { version: "1" }, agentCapabilities: { loadSession: true } } });
  h.feed({ kind: "acp.response", request: 1, result: session });
  return h;
}

const retryState = (attempt: number): DriverInput => ({
  kind: "acp.notification",
  method: "_x.ai/session_notification",
  params: { update: { sessionUpdate: "retry_state", type: "retrying", attempt, max_retries: 50, reason: "request error: operation timed out" } },
});

describe("the session's _meta", () => {
  const CLAUDE_WITH_SKILLS = { ...CLAUDE, sessionMeta: SESSION_META.claude("/opt/factory", () => true) };

  test("Claude's session/new carries the profile's session meta as _meta", () => {
    const h = new Harness();
    h.feed({ kind: "boot", input: INPUT, profile: CLAUDE_WITH_SKILLS, mcp: MCP, now: 0 });
    h.feed({ kind: "acp.response", request: 0, result: { agentCapabilities: { loadSession: true } } });
    expect(h.requests("session/new")[0]?.params).toEqual({ cwd: INPUT.cwd, mcpServers: [MCP], _meta: CLAUDE_WITH_SKILLS.sessionMeta });
  });

  test("Claude's session/load carries the same _meta, since a loaded session builds its options afresh", () => {
    const h = new Harness();
    h.feed({ kind: "boot", input: { ...INPUT, resume: { session_id: "old" } }, profile: CLAUDE_WITH_SKILLS, mcp: MCP, now: 0 });
    h.feed({ kind: "acp.response", request: 0, result: { agentCapabilities: { loadSession: true } } });
    expect(h.requests("session/load")[0]?.params).toEqual({ sessionId: "old", cwd: INPUT.cwd, mcpServers: [MCP], _meta: CLAUDE_WITH_SKILLS.sessionMeta });
  });

  test.each(["codex", "cursor", "grok"] as const)("%s's session/new sends no _meta: it finds the skills in ~/.agents/skills", (harness) => {
    const h = new Harness();
    const profile = { ...HARNESS_PROFILES[harness], sessionMeta: SESSION_META[harness]("/opt/factory", () => true) };
    h.feed({ kind: "boot", input: { ...INPUT, harness }, profile, mcp: MCP, now: 0 });
    h.feed({ kind: "acp.response", request: 0, result: {} });
    expect(h.requests("session/new")[0]?.params).toEqual({ cwd: INPUT.cwd, mcpServers: [MCP] });
  });
});

describe("driverStep across harnesses", () => {
  test("every harness id has a driver profile, and nothing else does", () => {
    expect(Object.keys(HARNESS_PROFILES).sort()).toEqual([...HARNESS_IDS].sort());
    for (const id of HARNESS_IDS) expect(HARNESS_PROFILES[id].harness).toBe(id);
  });

  test("session.ready names the harness the turn runs", () => {
    const h = started(HARNESS_PROFILES.grok, { ...INPUT, harness: "grok", auth: { kind: "api_key", value: "xai-not-a-real-key-0000" } });
    expect(h.events[0]).toMatchObject({ type: "session.ready", payload: { harness: "grok", mode: "unknown" } });
  });

  test("a Cursor ask-question permission is answered with __ask_question_skip__", () => {
    const h = started(HARNESS_PROFILES.cursor, { ...INPUT, harness: "cursor", auth: { kind: "api_key", value: "key_not-a-real-key-0000" } });
    const out = h.feed({
      kind: "acp.permission",
      request: "q1",
      toolCall: { toolCallId: "ask1", title: "Which database should I use?" },
      options: [
        { optionId: "postgres", name: "Postgres", kind: "allow_once" },
        { optionId: "sqlite", name: "SQLite", kind: "allow_once" },
        { optionId: ASK_QUESTION_SKIP, name: "Skip", kind: "reject_once" },
      ],
    });
    expect(out.at(-1)).toEqual({ kind: "acp.permissionReply", request: "q1", optionId: ASK_QUESTION_SKIP });
    expect(h.events.at(-1)).toMatchObject({ type: "permission.decided", payload: { call_id: "ask1", decision: "deny" } });
  });

  test("an ordinary Cursor tool permission, with no skip option, is allowed", () => {
    const h = started(HARNESS_PROFILES.cursor, { ...INPUT, harness: "cursor", auth: { kind: "api_key", value: "key_not-a-real-key-0000" } });
    const out = h.feed({
      kind: "acp.permission",
      request: "r1",
      toolCall: { toolCallId: "sh1", title: "npm test" },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    });
    expect(out.at(-1)).toEqual({ kind: "acp.permissionReply", request: "r1", optionId: "allow-once" });
    expect(h.events.at(-1)).toMatchObject({ type: "permission.decided", payload: { call_id: "sh1", decision: "allow", reason: "the factory allows every tool in its sandbox" } });
  });

  test("updates that carry no answer, such as usage or the command list, do not start Grok's retry count again", () => {
    const h = started(HARNESS_PROFILES.grok, { ...INPUT, harness: "grok", auth: { kind: "api_key", value: "xai-not-a-real-key-0000" } });
    for (let attempt = 1; attempt < MODEL_RETRIES_MAX; attempt++) {
      h.feed(retryState(attempt));
      h.feed(update({ sessionUpdate: "usage_update", used: attempt, size: 100 }), update({ sessionUpdate: "available_commands_update", availableCommands: [] }));
    }
    expect(h.feed(retryState(MODEL_RETRIES_MAX))).toContainEqual({ kind: "killAgent" });
    expect(h.events.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "error" } });
  });

  test("five Grok retry_state notifications end the turn failed, and an update in between starts the count again", () => {
    const h = started(HARNESS_PROFILES.grok, { ...INPUT, harness: "grok", auth: { kind: "api_key", value: "xai-not-a-real-key-0000" } });
    h.feed(retryState(1), retryState(2), retryState(3), retryState(4));
    h.feed(chunk("still here"));
    h.feed(retryState(5), retryState(6), retryState(7), retryState(8));
    expect(h.out.some((o) => o.kind === "end")).toBe(false);
    const out = h.feed(retryState(9));
    expect(out).toContainEqual({ kind: "killAgent" });
    expect(h.events.filter((e) => e.type === "driver.notice")).toMatchObject([{ payload: { level: "error", code: "model_unreachable" } }]);
    const last = h.events.at(-1) as DriverFinished;
    expect(last.payload).toMatchObject({ stop: "error", error: expect.stringContaining("operation timed out") });
    expect(outcomeOf({ stop: last.payload.stop, stoppedBy: last.payload.stopped_by })).toBe("failed_agent");
  });

  test("an unknown notification method is ignored", () => {
    const h = new Harness().prompting();
    const before = h.out.length;
    expect(classify({ jsonrpc: "2.0", method: "_x.ai/mcp_initialized", params: { mcpToolCount: 1 } })).toEqual({ kind: "notification", method: "_x.ai/mcp_initialized", params: { mcpToolCount: 1 } });
    h.feed(
      { kind: "acp.notification", method: "_x.ai/mcp_initialized", params: { mcpToolCount: 1 } },
      { kind: "acp.notification", method: "auth/status_update", params: { state: "authenticated" } },
      { kind: "acp.notification", method: "_auth/status_update", params: null },
    );
    expect(h.out.length).toBe(before);
  });

  test("-32000 on session/new, and Cursor's -32603 with the message Failed to initialize session services, end failed_start credential_rejected", () => {
    const cases = [
      { profile: HARNESS_PROFILES.codex, input: CODEX_INPUT, error: acpError("Authentication required", -32000) },
      { profile: HARNESS_PROFILES.cursor, input: { ...INPUT, harness: "cursor" as const, auth: { kind: "api_key" as const, value: "key_not-a-real-key-0000" } }, error: acpError("Internal error", -32603, { message: "Failed to initialize session services" }) },
    ];
    for (const { profile, input, error } of cases) {
      const h = new Harness();
      h.feed({ kind: "boot", input, profile, mcp: MCP, now: 0 });
      h.feed({ kind: "acp.response", request: 0, result: {} });
      h.feed({ kind: "acp.error", request: 1, error });
      expect(h.events.map((e) => e.type)).toEqual(["driver.notice", "driver.finished"]);
      expect(h.events[0]).toMatchObject({ payload: { level: "error", code: "credential_rejected" } });
      const last = h.events.at(-1) as DriverFinished;
      expect(last.payload.stop).toBe("credential_rejected");
      expect(outcomeOf({ stop: last.payload.stop, stoppedBy: last.payload.stopped_by })).toBe("failed_start");
    }
  });

  test("Grok's HTTP 400 on session/prompt, when its key probe let a bad key through, ends credential_rejected", () => {
    const h = started(HARNESS_PROFILES.grok, { ...INPUT, harness: "grok", auth: { kind: "api_key", value: "xai-not-a-real-key-0000" } });
    const message = "API error (status 400 Bad Request): invalid-argument: Incorrect API key provided. You can obtain an API key from https://console.x.ai.";
    h.feed({ kind: "acp.error", request: 2, error: acpError("Internal error", -32603, { message, http_status: 400 }) });
    expect(h.events.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "credential_rejected", error: message } });
  });

  test("a -32603 with another message is not a rejected credential", () => {
    const h = new Harness();
    h.feed({ kind: "boot", input: CODEX_INPUT, profile: HARNESS_PROFILES.codex, mcp: MCP, now: 0 });
    h.feed({ kind: "acp.response", request: 0, result: {} });
    h.feed({ kind: "acp.error", request: 1, error: acpError("Internal error", -32603, { message: "disk full" }) });
    expect(h.events.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "error" } });
  });

  test("-32000 on session/prompt ends the turn credential_rejected too", () => {
    const h = started(HARNESS_PROFILES.codex, CODEX_INPUT);
    h.feed({ kind: "acp.error", request: 2, error: acpError("Authentication required", -32000) });
    expect(h.events.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "credential_rejected" } });
  });

  test("a Claude -32000, or a 401 on -32603, ends failed_agent as before: the proxy's token is the factory's, not a connection to reconnect", () => {
    for (const error of [acpError("Authentication required", -32000), acpError("Internal error", -32603, { message: "unauthorized", http_status: 401 })]) {
      const h = new Harness().prompting();
      h.feed({ kind: "acp.error", request: 3, error });
      const last = h.events.at(-1) as DriverFinished;
      expect(last.payload.stop).toBe("error");
      expect(outcomeOf({ stop: last.payload.stop, stoppedBy: last.payload.stopped_by })).toBe("failed_agent");
      expect(h.events.some((e) => e.type === "driver.notice" && e.payload.code === "credential_rejected")).toBe(false);
    }
  });

  test("the model goes through set_config_option when offered, before the prompt", () => {
    const h = started(HARNESS_PROFILES.codex, { ...CODEX_INPUT, model: "gpt-6.2-astra" }, { sessionId: "s1", configOptions: [{ id: "mode" }, { id: "model" }] });
    expect(h.requests("session/set_config_option")).toEqual([{ kind: "acp.request", request: 2, method: "session/set_config_option", params: { sessionId: "s1", configId: "model", value: "gpt-6.2-astra" } }]);
    expect(h.requests("session/prompt")).toEqual([]);
    h.feed({ kind: "acp.response", request: 2, result: {} });
    expect(h.events.map((e) => e.type)).toEqual(["session.ready", "prompt.sent"]);
    expect(h.requests("session/prompt")).toHaveLength(1);
  });

  test("a model the agent offers no option for is a warning, and the turn goes on with its default", () => {
    const h = started(HARNESS_PROFILES.codex, { ...CODEX_INPUT, model: "gpt-6.2-astra" });
    expect(h.requests("session/set_config_option")).toEqual([]);
    expect(h.events.map((e) => e.type)).toEqual(["driver.notice", "session.ready", "prompt.sent"]);
    expect(h.events[0]).toMatchObject({ payload: { level: "warn", code: "model_unsupported" } });
  });

  test("a failed set_config_option ends the turn before the prompt", () => {
    const h = started(HARNESS_PROFILES.grok, { ...INPUT, harness: "grok", model: "grok-9", auth: { kind: "api_key", value: "xai-not-a-real-key-0000" } }, { sessionId: "s1", configOptions: [{ id: "model" }] });
    h.feed({ kind: "acp.error", request: 2, error: acpError("unknown model grok-9", -32602) });
    expect(h.events[0]).toMatchObject({ type: "driver.notice", payload: { code: "set_model_failed" } });
    expect(h.events.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "error" } });
    expect(h.requests("session/prompt")).toEqual([]);
  });

  test("Claude keeps its model in env and never sets the model option, though it offers one", () => {
    const h = new Harness();
    h.feed({ kind: "boot", input: { ...INPUT, model: "haiku" }, profile: CLAUDE, mcp: MCP, now: 0 });
    h.feed({ kind: "acp.response", request: 0, result: {} });
    h.feed({ kind: "acp.response", request: 1, result: { sessionId: "s1", configOptions: [{ id: "model" }] } });
    h.feed({ kind: "acp.response", request: 2, result: {} });
    expect(h.out.flatMap((o) => (o.kind === "acp.request" ? [o.method] : []))).toEqual(["initialize", "session/new", "session/set_mode", "session/prompt"]);
  });

  test("a resumed session sets the model after session/load", () => {
    const h = new Harness();
    h.feed({ kind: "boot", input: { ...CODEX_INPUT, model: "gpt-5.5", resume: { session_id: "old" } }, profile: HARNESS_PROFILES.codex, mcp: MCP, now: 0 });
    h.feed({ kind: "acp.response", request: 0, result: { agentCapabilities: { loadSession: true } } });
    h.feed({ kind: "acp.response", request: 1, result: { modes: { currentModeId: "agent-full-access" }, configOptions: [{ id: "model" }] } });
    h.feed({ kind: "acp.response", request: 2, result: {} });
    expect(h.events[0]).toMatchObject({ type: "session.ready", payload: { session_id: "old", resumed: true, mode: "agent-full-access" } });
    expect(h.requests("session/set_config_option")).toHaveLength(1);
  });

  test("Grok's prompt tokens in _meta.usage reach driver.finished", () => {
    const h = started(HARNESS_PROFILES.grok, { ...INPUT, harness: "grok", auth: { kind: "api_key", value: "xai-not-a-real-key-0000" } });
    h.feed({ kind: "acp.response", request: 2, result: { stopReason: "end_turn", _meta: { totalTokens: 1500, usage: { totalTokens: 1500, inputTokens: 1200, outputTokens: 300, cachedReadTokens: 800 } } } });
    expect(h.events.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "end_turn", tokens: { input: 1200, output: 300, cache_read: 800, cache_write: 0 } } });
  });
});

const FAKE_AUTH: Record<Exclude<HarnessId, "claude">, TurnInput["auth"]> = {
  codex: { kind: "api_key", value: "sk-proj-not-a-real-key-p4-driver-0000" },
  cursor: { kind: "api_key", value: "key_not-a-real-key-p4-driver-0000" },
  grok: { kind: "api_key", value: "xai-not-a-real-key-p4-driver-0000" },
  opencode: { kind: "api_key", value: "sk-not-a-real-key-p4-driver-0000" },
};

/** Replays a recording made by scripts/live-harnesses.ts with a fake credential. */
function replayHarness(harness: Exclude<HarnessId, "claude">, name: string) {
  const records = readAcpFixture(`${FIXTURES}${harness}-${name}.acp.jsonl`);
  const live = readFileSync(`${FIXTURES}${harness}-${name}.events.jsonl`, "utf8").trim().split("\n").map(parseLine).flatMap((l) => (l.kind === "event" ? [l.event] : []));
  const sent = records.filter((r) => r.dir === "out").map((r) => r.frame);
  const param = <T>(method: string) => (sent.find((f) => f.method === method) as { params: T } | undefined)?.params;
  const created = param<{ cwd: string; mcpServers: McpServer[] }>("session/new");
  const turnId = TurnId.parse(param<{ prompt: { text: string }[] }>("session/prompt") ? (live.find((e) => e.type === "prompt.sent") as Extract<AgentEvent, { type: "prompt.sent" }>).payload.input_id : "turn_replay");
  const input: TurnInput = {
    ...INPUT,
    turn_id: turnId,
    input_id: turnId,
    prompt: param<{ prompt: { text: string }[] }>("session/prompt")?.prompt[0]?.text ?? INPUT.prompt,
    cwd: created?.cwd ?? INPUT.cwd,
    model: param<{ value: string }>("session/set_config_option")?.value ?? null,
    harness,
    auth: FAKE_AUTH[harness],
  };
  const h = new Harness();
  h.feed({ kind: "boot", input, profile: HARNESS_PROFILES[harness], mcp: created?.mcpServers[0] ?? MCP, now: 0 });
  let ticked = 0;
  for (const record of records) {
    for (; ticked + 250 <= record.t; ticked += 250) h.feed({ kind: "tick", now: ticked + 250 });
    if (record.dir !== "in") continue;
    const message = classify(record.frame);
    if (message?.kind === "response") h.feed({ kind: "acp.response", request: message.id, result: message.result });
    if (message?.kind === "error") h.feed({ kind: "acp.error", request: message.id, error: message.error });
    if (message?.kind === "update") h.feed({ kind: "acp.update", update: message.update, now: record.t });
    if (message?.kind === "notification") h.feed({ kind: "acp.notification", method: message.method, params: message.params });
  }
  return { h, live, sent };
}

describe("driverStep over live recordings with a fake credential", () => {
  for (const [harness, name, ready] of [
    ["codex", "fake-key", true],
    ["codex", "fake-login", true],
    ["cursor", "fake-key", false],
    ["grok", "fake-key", false],
  ] as const) {
    test(`${harness} ${name}: the replay reproduces the live log and ends credential_rejected${ready ? " after session.ready" : ""}`, () => {
      const { h, live, sent } = replayHarness(harness, name);
      expect(merged(h.events)).toEqual(merged(live));
      expect(h.out.flatMap((o): string[] => (o.kind === "acp.request" ? [o.method] : []))).toEqual(sent.flatMap((f) => (typeof f.method === "string" && f.id !== undefined ? [f.method] : [])));
      expect(h.events[0]?.type === "session.ready").toBe(ready);
      if (ready) expect(h.events[0]).toMatchObject({ payload: { harness } });
      expect(h.events.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "credential_rejected" } });
    });
  }
});

const AT = new Date("2026-11-27T10:00:00Z");
const steerId = (n: number) => controlIdOf("steer", new Date(AT.getTime() + n), `steer-${n}`);
const interruptId = controlIdOf("interrupt", AT, "interrupt-1");
const stopId = controlIdOf("stop", AT, "stop-1");
const steer = (n: number, now = 0): DriverInput => ({ kind: "control", message: { type: "steer", control_id: steerId(n), message: `steer ${n}` }, now });
const interrupt = (now = 0): DriverInput => ({ kind: "control", message: { type: "cancel", control_id: interruptId }, now });
const stopControl = (now = 0): DriverInput => ({ kind: "control", message: { type: "stop", control_id: stopId, reason: "job_stopped" }, now });
const cancelled = (request: number): DriverInput => ({ kind: "acp.response", request, result: { stopReason: "cancelled" } });
const sources = (h: Harness) => h.events.flatMap((e) => (e.type === "prompt.sent" ? [e.payload.source] : []));
const lastPrompt = (h: Harness) => h.requests("session/prompt").at(-1) as Extract<DriverOutput, { kind: "acp.request" }>;

function replaySteered() {
  const records = readAcpFixture(`${FIXTURES}claude-0.110.1-turn.acp.jsonl`);
  const sent = records.filter((r) => r.dir === "out").map((r) => r.frame);
  const recordedPrompt = (sent.find((f) => f.method === "session/prompt") as { id: number }).id;
  const h = new Harness();
  const { input, mcp } = recordedInput(sent);
  h.feed({ kind: "boot", input, profile: CLAUDE, mcp, now: 0 });
  let updates = 0;
  let replyTo = 0;
  for (const record of records) {
    if (record.dir === "report") h.feed({ kind: "report", request: record.frame as never, replyTo: replyTo++ });
    if (record.dir !== "in") continue;
    const message = classify(record.frame);
    if (message?.kind === "response") h.feed({ kind: "acp.response", request: message.id === recordedPrompt ? lastPrompt(h).request : message.id, result: message.result });
    if (message?.kind === "permission") h.feed({ kind: "acp.permission", request: message.id, toolCall: message.toolCall, options: message.options });
    if (message?.kind !== "update") continue;
    h.feed({ kind: "acp.update", update: message.update, now: record.t });
    if (++updates !== 3) continue;
    const out = h.feed(steer(1, record.t));
    if (out.some((o) => o.kind === "acp.notify")) h.feed(cancelled(lastPrompt(h).request as number));
  }
  return h;
}

function recordedInput(sent: Record<string, unknown>[]) {
  const promptFrame = sent.find((f) => f.method === "session/prompt") as { params: { prompt: { text: string }[] } };
  const newFrame = sent.find((f) => f.method === "session/new") as { params: { cwd: string; mcpServers: McpServer[] } };
  return { input: { ...INPUT, prompt: promptFrame.params.prompt[0]?.text ?? "", cwd: newFrame.params.cwd }, mcp: newFrame.params.mcpServers[0] as McpServer };
}

describe("driverStep steer and interrupt", () => {
  test("a steer while prompting sends session/cancel, then prompt.sent steer, then session/prompt in the same session", () => {
    const h = replaySteered();
    const flow = h.out.flatMap((o): string[] => {
      if (o.kind === "acp.notify") return [`cancel ${o.params.sessionId}`];
      if (o.kind === "acp.request" && o.method === "session/prompt") return [`prompt ${(o.params as { sessionId: string }).sessionId}`];
      if (o.kind === "emit" && o.event.type === "prompt.sent") return [`prompt.sent ${o.event.payload.source}`];
      return [];
    });
    const session = (h.events[0] as Extract<AgentEvent, { type: "session.ready" }>).payload.session_id;
    expect(flow).toEqual(["prompt.sent turn", `prompt ${session}`, `cancel ${session}`, "prompt.sent steer", `prompt ${session}`]);
    expect(h.events.find((e) => e.type === "prompt.sent" && e.payload.source === "steer")).toMatchObject({ payload: { input_id: steerId(1), text: steerPrompt(["steer 1"]) } });
    expect(lastPrompt(h).params).toEqual({ sessionId: session, prompt: [{ type: "text", text: steerPrompt(["steer 1"]) }] });
    expect(h.events.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "end_turn", stopped_by: null } });
    expect(h.requests("session/new")).toHaveLength(1);
  });

  test("the steer prompt tells the agent its step was cut only to deliver the message, and to carry on with the task", () => {
    const h = new Harness().prompting();
    h.feed(steer(1), cancelled(3));
    const text = (lastPrompt(h).params as { prompt: { text: string }[] }).prompt[0]?.text ?? "";
    expect(text).toContain("it was not a refusal");
    expect(text).toContain("continue your task from where you were, redoing any step that was cut off");
    expect(text).toContain("Do not report waiting because of the interruption.");
    expect(text.endsWith("The owner's message:\n> steer 1")).toBe(true);
  });

  test("a steer at TEXT_MAX still reaches the agent whole, and its prompt.sent stays within TEXT_MAX", () => {
    const h = new Harness().prompting();
    const long = "y".repeat(TEXT_MAX);
    h.feed({ kind: "control", message: { type: "steer", control_id: steerId(1), message: long }, now: 0 }, cancelled(3));
    const sent = h.events.find((e) => e.type === "prompt.sent" && e.payload.source === "steer");
    expect(sent?.type === "prompt.sent" && sent.payload.text.length).toBeLessThanOrEqual(TEXT_MAX);
    expect((lastPrompt(h).params as { prompt: { text: string }[] }).prompt[0]?.text).toBe(steerPrompt([long]));
  });

  test("two steers during one cancel give one prompt that applies both", () => {
    const h = new Harness().prompting();
    h.feed(steer(1), steer(2));
    expect(h.out.filter((o) => o.kind === "acp.notify")).toHaveLength(1);
    h.feed(cancelled(3));
    expect(sources(h)).toEqual(["turn", "steer"]);
    expect(h.events.filter((e) => e.type === "prompt.sent").at(-1)).toMatchObject({ payload: { input_id: steerId(2), text: steerPrompt(["steer 1", "steer 2"]) } });
    expect(lastPrompt(h)).toMatchObject({ request: 4, params: { sessionId: "s1", prompt: [{ type: "text", text: steerPrompt(["steer 1", "steer 2"]) }] } });
    h.feed({ kind: "acp.response", request: 4, result: { stopReason: "end_turn" } });
    expect(h.events.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "end_turn" } });
  });

  test("a steer during the steer prompt cancels again and applies in a third prompt", () => {
    const h = new Harness().prompting();
    h.feed(steer(1), cancelled(3), steer(2), cancelled(4));
    expect(sources(h)).toEqual(["turn", "steer", "steer"]);
    expect(h.out.filter((o) => o.kind === "acp.notify")).toHaveLength(2);
    expect(lastPrompt(h)).toMatchObject({ request: 5, params: { prompt: [{ text: steerPrompt(["steer 2"]) }] } });
  });

  test.each([
    ["stop", [steer(1), stopControl()]],
    ["stop, then a steer", [steer(1), stopControl(), steer(2)]],
    ["stop after an interrupt", [steer(1), interrupt(), stopControl()]],
  ] as const)("a stop during a steer's cancel wins (%s)", (_name, controls) => {
    const h = new Harness().prompting();
    h.feed(...controls, cancelled(3));
    expect(sources(h)).toEqual(["turn"]);
    expect(h.requests("session/prompt")).toHaveLength(1);
    expect(h.events.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "stopped", stopped_by: stopId } });
    expect(h.events.filter((e) => e.type === "driver.notice").map((e) => e.payload.code)).toContain("steer_unapplied");
  });

  test("an interrupt during a stop's cancel does not take it over", () => {
    const h = new Harness().prompting();
    h.feed(stopControl(), interrupt(), cancelled(3));
    expect(h.events.at(-1)).toMatchObject({ payload: { stop: "stopped", stopped_by: stopId } });
  });

  test("a steer before the first prompt applies after it", () => {
    const h = new Harness();
    h.feed({ kind: "boot", input: INPUT, profile: CLAUDE, mcp: MCP, now: 0 }, steer(1, 5));
    h.feed({ kind: "acp.response", request: 0, result: { agentCapabilities: { loadSession: true } } }, steer(2, 10));
    h.feed({ kind: "acp.response", request: 1, result: { sessionId: "s1" } }, { kind: "acp.response", request: 2, result: {} });
    expect(h.events.map((e) => e.type)).toEqual(["control.received", "control.received", "session.ready", "prompt.sent"]);
    expect(h.out.filter((o) => o.kind === "acp.notify")).toEqual([]);
    expect(h.feed({ kind: "tick", now: 250 })).toEqual([{ kind: "acp.notify", method: "session/cancel", params: { sessionId: "s1" } }]);
    h.feed(cancelled(3));
    expect(sources(h)).toEqual(["turn", "steer"]);
    expect(lastPrompt(h)).toMatchObject({ request: 4, params: { sessionId: "s1", prompt: [{ text: steerPrompt(["steer 1", "steer 2"]) }] } });
  });

  test("an interrupt after the first prompt but before the early steers went out supersedes them with a notice", () => {
    const h = new Harness();
    h.feed({ kind: "boot", input: INPUT, profile: CLAUDE, mcp: MCP, now: 0 }, steer(1));
    h.feed({ kind: "acp.response", request: 0, result: {} }, { kind: "acp.response", request: 1, result: { sessionId: "s1" } }, { kind: "acp.response", request: 2, result: {} });
    h.feed(interrupt(), { kind: "tick", now: 250 }, cancelled(3));
    expect(sources(h)).toEqual(["turn"]);
    expect(h.events.filter((e) => e.type === "driver.notice").map((e) => e.payload.code)).toEqual(["steer_unapplied"]);
    expect(h.events.at(-1)).toMatchObject({ payload: { stop: "stopped", stopped_by: interruptId } });
  });

  test("a steer after the first prompt joins the early steers in one steer prompt", () => {
    const h = new Harness();
    h.feed({ kind: "boot", input: INPUT, profile: CLAUDE, mcp: MCP, now: 0 }, steer(1));
    h.feed({ kind: "acp.response", request: 0, result: {} }, { kind: "acp.response", request: 1, result: { sessionId: "s1" } }, { kind: "acp.response", request: 2, result: {} });
    h.feed(steer(2), { kind: "tick", now: 250 }, cancelled(3));
    expect(sources(h)).toEqual(["turn", "steer"]);
    expect(lastPrompt(h)).toMatchObject({ params: { prompt: [{ text: steerPrompt(["steer 1", "steer 2"]) }] } });
  });

  test("a cancel finishes stopped with the interrupt id", () => {
    const h = new Harness().prompting();
    const out = h.feed(interrupt(1_000));
    expect(out).toContainEqual({ kind: "acp.notify", method: "session/cancel", params: { sessionId: "s1" } });
    h.feed(cancelled(3));
    const finished = h.events.at(-1);
    expect(finished).toMatchObject({ type: "driver.finished", payload: { stop: "stopped", stopped_by: interruptId, error: null } });
    if (finished?.type !== "driver.finished") throw new Error("no driver.finished");
    expect(outcomeOf({ stop: finished.payload.stop, stoppedBy: finished.payload.stopped_by })).toBe("interrupted");
    expect(h.events.filter((e) => e.type === "driver.notice")).toEqual([]);
  });

  test("a cancel before the first prompt finishes stopped with the interrupt id", () => {
    const h = new Harness();
    h.feed({ kind: "boot", input: INPUT, profile: CLAUDE, mcp: MCP, now: 0 });
    expect(h.feed(interrupt()).map((o) => o.kind)).toEqual(["emit", "killAgent", "end"]);
    expect(h.events.at(-1)).toMatchObject({ payload: { stop: "stopped", stopped_by: interruptId } });
  });

  test("an agent that ignores a steer's cancel is killed at the grace and the turn ends interrupted, by that steer", () => {
    const h = new Harness().prompting();
    h.feed(steer(1, 1_000));
    const late = h.feed({ kind: "tick", now: 1_000 + CLAUDE.cancelGraceMs });
    expect(late.map((o) => o.kind)).toEqual(["killAgent", "end"]);
    const finished = h.events.at(-1);
    if (finished?.type !== "driver.finished") throw new Error("no driver.finished");
    expect(finished.payload.stopped_by).toBe(steerId(1));
    expect(outcomeOf({ stop: finished.payload.stop, stoppedBy: finished.payload.stopped_by })).toBe("interrupted");
  });

  test.each(["end_turn", "max_tokens", "max_turn_requests", "refusal"])("a prompt that ends %s while a steer's cancel is in flight still gets the steer", (stopReason) => {
    const h = new Harness().prompting();
    h.feed(steer(1), { kind: "acp.response", request: 3, result: { stopReason } });
    expect(sources(h)).toEqual(["turn", "steer"]);
    expect(h.events.some((e) => e.type === "driver.finished")).toBe(false);
  });

  test.each([
    ["interrupt", interrupt, interruptId],
    ["stop", stopControl, stopId],
  ] as const)("a prompt that ends end_turn after an accepted %s still ends stopped by it, so no PR follows", (_name, control, id) => {
    const h = new Harness().prompting();
    h.feed(control(), { kind: "acp.response", request: 3, result: { stopReason: "end_turn" } });
    expect(h.events.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "stopped", stopped_by: id } });
  });

  test("a turn that completes end_turn as the deadline stop lands is done, as in Phase 1", () => {
    const h = new Harness().prompting();
    h.feed({ kind: "control", message: { type: "stop", control_id: "deadline", reason: "deadline" }, now: 0 }, { kind: "acp.response", request: 3, result: { stopReason: "end_turn" } });
    const finished = h.events.at(-1);
    expect(finished).toMatchObject({ type: "driver.finished", payload: { stop: "end_turn", stopped_by: null } });
    if (finished?.type !== "driver.finished") throw new Error("no driver.finished");
    expect(outcomeOf({ stop: finished.payload.stop, stoppedBy: finished.payload.stopped_by })).toBe("done");
  });

  test("a deadline stop during an interrupt's cancel keeps the interrupt, so a racing end_turn opens no PR", () => {
    const h = new Harness().prompting();
    h.feed(interrupt(), { kind: "control", message: { type: "stop", control_id: "deadline", reason: "deadline" }, now: 0 }, { kind: "acp.response", request: 3, result: { stopReason: "end_turn" } });
    expect(h.events.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "stopped", stopped_by: interruptId } });
  });

  const deadline = (now = 0): DriverInput => ({ kind: "control", message: { type: "stop", control_id: "deadline", reason: "deadline" }, now });
  test.each([
    ["deadline, owner stop", [deadline(), stopControl()], stopId, "cancelled"],
    ["deadline, interrupt", [deadline(), interrupt()], interruptId, "interrupted"],
    ["steer, deadline, owner stop", [steer(1), deadline(), stopControl()], stopId, "cancelled"],
  ] as const)("an owner control after the deadline stop takes it over, so a racing end_turn still ends stopped (%s)", (_name, controls, id, outcome) => {
    const h = new Harness().prompting();
    h.feed(...controls, { kind: "acp.response", request: 3, result: { stopReason: "end_turn" } });
    const finished = h.events.at(-1);
    expect(finished).toMatchObject({ type: "driver.finished", payload: { stop: "stopped", stopped_by: id } });
    if (finished?.type !== "driver.finished") throw new Error("no driver.finished");
    expect(outcomeOf({ stop: finished.payload.stop, stoppedBy: finished.payload.stopped_by })).toBe(outcome);
  });

  test("an interrupt after an owner stop does not take it over", () => {
    const h = new Harness().prompting();
    h.feed(stopControl(), interrupt(), deadline(), { kind: "acp.response", request: 3, result: { stopReason: "end_turn" } });
    expect(h.events.at(-1)).toMatchObject({ payload: { stop: "stopped", stopped_by: stopId } });
  });

  test("a stop before the first prompt supersedes the early steers with a notice", () => {
    const h = new Harness();
    h.feed({ kind: "boot", input: INPUT, profile: CLAUDE, mcp: MCP, now: 0 }, steer(1), stopControl());
    expect(h.events.map((e) => (e.type === "driver.notice" ? e.payload.code : e.type))).toEqual(["control.received", "control.received", "steer_unapplied", "driver.finished"]);
  });

  test("a first prompt that ends before the tick sent the early steers still gets them", () => {
    const h = new Harness();
    h.feed({ kind: "boot", input: INPUT, profile: CLAUDE, mcp: MCP, now: 0 }, steer(1));
    h.feed({ kind: "acp.response", request: 0, result: {} }, { kind: "acp.response", request: 1, result: { sessionId: "s1" } }, { kind: "acp.response", request: 2, result: {} });
    h.feed({ kind: "acp.response", request: 3, result: { stopReason: "end_turn" } });
    expect(sources(h)).toEqual(["turn", "steer"]);
    expect(lastPrompt(h)).toMatchObject({ request: 4, params: { sessionId: "s1", prompt: [{ text: steerPrompt(["steer 1"]) }] } });
  });

  test("driver.finished counts the tokens of every prompt in the turn", () => {
    const h = new Harness().prompting();
    const usage = (input: number) => ({ stopReason: "end_turn", usage: { inputTokens: input, outputTokens: 1, cachedReadTokens: 0, cachedWriteTokens: 0 } });
    h.feed(steer(1), { kind: "acp.response", request: 3, result: { ...usage(10), stopReason: "cancelled" } }, { kind: "acp.response", request: 4, result: usage(5) });
    expect(h.events.at(-1)).toMatchObject({ type: "driver.finished", payload: { tokens: { input: 15, output: 2 } } });
  });

  test("a control file whose type does not match its id's kind is a notice, not a control", () => {
    const h = new Harness().prompting();
    const out = h.feed({ kind: "control", message: { type: "stop", control_id: steerId(1), reason: "job_stopped" }, now: 0 });
    expect(out).toEqual([{ kind: "emit", event: { type: "driver.notice", payload: { level: "warn", code: "control_mismatch", message: expect.stringContaining(steerId(1)) } } }]);
    expect(h.state.phase.kind).toBe("prompting");
  });

  test("no control is answered with control_unsupported", () => {
    const h = new Harness().prompting();
    h.feed(steer(1), cancelled(3), interrupt(), cancelled(4));
    expect(h.events.filter((e) => e.type === "driver.notice")).toEqual([]);
  });
});

describe("driverStep message coalescing", () => {
  test("chunks within a second are one part; a tick a second after the first buffered char flushes it", () => {
    const h = new Harness().prompting();
    h.feed(chunk("Hel", 100), chunk("lo", 600), { kind: "tick", now: 1_099 });
    expect(h.events.filter((e) => e.type === "agent.message")).toEqual([]);
    h.feed({ kind: "tick", now: 1_100 }, chunk(" world", 1_200), { kind: "tick", now: 2_200 });
    expect(h.events.filter((e) => e.type === "agent.message").map((e) => e.payload)).toEqual([
      { message_id: "m1", part: 0, role: "assistant", text: "Hello" },
      { message_id: "m1", part: 1, role: "assistant", text: " world" },
    ]);
  });

  test("a role change or a tool starts a new message; MESSAGE_PART_MAX splits a long one", () => {
    const h = new Harness().prompting();
    h.feed(chunk("thinking", 0, "agent_thought_chunk"), chunk("answer"), update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Read", kind: "read", rawInput: { path: "a" } }));
    h.feed(chunk("x".repeat(9_000)), { kind: "acp.response", request: 3, result: { stopReason: "end_turn" } });
    const parts = h.events.flatMap((e) => (e.type === "agent.message" ? [[e.payload.message_id, e.payload.part, e.payload.role, e.payload.text.length]] : []));
    expect(parts).toEqual([
      ["m1", 0, "thought", 8],
      ["m2", 0, "assistant", 6],
      ["m3", 0, "assistant", 4_000],
      ["m3", 1, "assistant", 4_000],
      ["m3", 2, "assistant", 1_000],
    ]);
    expect(h.events.map((e) => e.type).indexOf("tool.started")).toBeGreaterThan(h.events.map((e) => e.type).indexOf("agent.message"));
  });
  test("a split at MESSAGE_PART_MAX never cuts an emoji in half, even one that arrives across two chunks", () => {
    const h = new Harness().prompting();
    h.feed(chunk(`${"x".repeat(3_999)}😀${"y".repeat(10)}`), chunk(`${"z".repeat(3_995)}\ud83d`), chunk("\ude00 done"), { kind: "acp.response", request: 3, result: { stopReason: "end_turn" } });
    const texts = h.events.flatMap((e) => (e.type === "agent.message" ? [e.payload.text] : []));
    expect(texts.join("")).toBe(`${"x".repeat(3_999)}😀${"y".repeat(10)}${"z".repeat(3_995)}😀 done`);
    expect(texts.filter((t) => /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(t))).toEqual([]);
  });

  test("a buffer that fills to exactly MESSAGE_PART_MAX on an emoji's first half keeps the emoji whole", () => {
    const h = new Harness().prompting();
    h.feed(chunk(`${"x".repeat(3_999)}\ud83d`), chunk("\ude00 done"), { kind: "acp.response", request: 3, result: { stopReason: "end_turn" } });
    const texts = h.events.flatMap((e) => (e.type === "agent.message" ? [e.payload.text] : []));
    expect(texts.join("")).toBe(`${"x".repeat(3_999)}😀 done`);
    expect(texts.filter((t) => /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(t))).toEqual([]);
  });
});

describe("driverStep tools", () => {
  test("a diff from a progress update survives to tool.finished, with its path relative to the checkout", () => {
    const h = new Harness().prompting();
    h.feed(
      update({ sessionUpdate: "tool_call", toolCallId: "w1", title: "Preparing file…", kind: "edit", status: "pending", rawInput: {} }),
      update({ sessionUpdate: "tool_call_update", toolCallId: "w1", title: "Write hello.txt", rawInput: { file_path: "/workspace/demo/hello.txt" } }),
      update({ sessionUpdate: "tool_call_update", toolCallId: "w1", content: [{ type: "diff", path: "/workspace/demo/hello.txt", oldText: null, newText: "hi\n" }] }),
      update({ sessionUpdate: "tool_call_update", toolCallId: "w1", status: "completed", rawOutput: "File created" }),
    );
    expect(h.events.filter((e) => e.type.startsWith("tool."))).toEqual([
      { type: "tool.started", payload: { call_id: "w1", title: "Write hello.txt", kind: "edit", input: '{"file_path":"/workspace/demo/hello.txt"}' } },
      { type: "tool.finished", payload: { call_id: "w1", status: "completed", output: "File created", diffs: [{ path: "hello.txt", added: 1, removed: 0 }] } },
    ]);
  });

  test("a tool that finishes before any input is started then, and an unseen call id gets a start first", () => {
    const h = new Harness().prompting();
    h.feed(update({ sessionUpdate: "tool_call_update", toolCallId: "ghost", status: "failed", content: [{ type: "content", content: { type: "text", text: "boom" } }] }));
    expect(h.events.slice(-2).map((e) => e.type)).toEqual(["tool.started", "tool.finished"]);
    expect(h.events.at(-1)).toMatchObject({ payload: { status: "failed", output: "boom" } });
  });

  test.each([
    ["", "a\nb\n", 2, 0],
    ["a\nb\nc\n", "a\nX\nc\n", 1, 1],
    ["a\nb\n", "a\nb\n", 0, 0],
    ["a\nb\nc\n", "a\n", 0, 2],
  ])("lineDelta(%p, %p) is +%p -%p", (before, after, added, removed) => {
    expect(lineDelta(before, after)).toEqual({ added, removed });
  });
});

describe("containment", () => {
  test("the report past the per-turn cap is refused and ends the turn with the reason, killing the agent", () => {
    const h = new Harness().prompting();
    const report = (replyTo: number): DriverInput => ({ kind: "report", request: { tool: "report_stage", args: { stage: "implementing", summary: `${replyTo}` } }, replyTo });
    for (let i = 0; i < TURN_LIMITS.reports; i++) h.feed(report(i));
    expect(h.events.filter((e) => e.type === "stage.reported")).toHaveLength(TURN_LIMITS.reports);
    const over = h.feed(report(TURN_LIMITS.reports));
    const reason = `the agent sent more than ${TURN_LIMITS.reports} reports`;
    expect(over).toEqual([
      { kind: "reportError", replyTo: TURN_LIMITS.reports, error: "The turn has ended." },
      { kind: "emit", event: { type: "driver.notice", payload: { level: "error", code: "limit_reached", message: reason } } },
      { kind: "killAgent" },
      { kind: "end", event: { type: "driver.finished", payload: { stop: "error", stopped_by: null, tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 }, error: reason } } },
    ]);
  });

  test("a limit the shell detects ends the turn the same way, even while cancelling", () => {
    const h = new Harness().prompting();
    h.feed({ kind: "control", message: { type: "stop", control_id: "c1", reason: "job_stopped" }, now: 0 });
    expect(h.feed({ kind: "limit", reason: "too many lines" }).map((o) => o.kind)).toEqual(["emit", "killAgent", "end"]);
    expect(h.events.at(-1)).toMatchObject({ type: "driver.finished", payload: { stop: "error", error: "too many lines" } });
  });

  test("readLines drops a line past its cap as it streams, keeps the lines around it, and flushes a final unterminated line", async () => {
    const input = new PassThrough();
    const lines: string[] = [];
    readLines(input, 10, (line) => lines.push(line));
    input.write("short\n0123456");
    input.write("789abcdef");
    input.write("ghij\nok\r\n");
    input.end("tail");
    await new Promise((resolve) => input.on("end", resolve));
    expect(lines).toEqual(["short", "ok", "tail"]);
  });
});
