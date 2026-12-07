import { CONTROL_FILE_TYPE, controlKindOf, DEADLINE_CONTROL_ID, steerPrompt, StopReason } from "@factory/core";
import { type AgentEvent, clip, codePointCut, ID_MAX, MESSAGE_PART_MAX, PATH_MAX, PREVIEW_MAX, SUMMARY_MAX, TEXT_MAX, TITLE_MAX } from "@factory/events";
import { z } from "zod";
import type { ControlMessage, ReportRequest, TurnInput } from "../protocol";
import type { AcpError } from "./acp";
import type { HarnessProfile } from "./harness";
import { TURN_LIMITS } from "./limits";

export type RequestId = number | string;
export type ReportConnectionId = number;
export type Tokens = { input: number; output: number; cache_read: number; cache_write: number };
export interface McpServer {
  name: string;
  command: string;
  args: readonly string[];
  env: readonly { name: string; value: string }[];
}

export const FLUSH_AFTER_MS = 1_000;

type Phase =
  | { kind: "booting" }
  | { kind: "initializing"; request: RequestId }
  | { kind: "loading"; sessionId: string; request: RequestId }
  | { kind: "creating"; request: RequestId }
  | { kind: "configuring"; sessionId: string; resumed: boolean; mode: string; request: RequestId; step: Setup; rest: readonly Setup[] }
  | { kind: "prompting"; sessionId: string; request: RequestId }
  | { kind: "cancelling"; sessionId: string; request: RequestId; after: AfterCancel; killAt: number }
  | { kind: "ended" };

type Steer = { controlId: string; text: string };

type Setup = { method: "session/set_mode" | "session/set_config_option"; params: unknown; code: string; what: string };

type AfterCancel = { kind: "end"; control: "stop" | "cancel"; controlId: string } | { kind: "prompt"; steers: readonly Steer[] };

type Diff = { path: string; added: number; removed: number };
type Tool = { title: string; kind: string; input: unknown; started: boolean; finished: boolean; diffs: readonly Diff[] };

type OpenMessage = { id: string; role: "assistant" | "thought"; part: number; unflushed: string; since: number };

export type DriverState = {
  phase: Phase;
  turn: { input: TurnInput; profile: HarnessProfile; mcp: McpServer } | null;
  harnessVersion: string;
  nextRequest: number;
  open: OpenMessage | null;
  messages: number;
  tools: ReadonlyMap<string, Tool>;
  lastPlan: string | null;
  lastCost: number | null;
  unknownKinds: ReadonlySet<string>;
  reports: number;
  earlySteers: readonly Steer[];
  earlierPromptTokens: Tokens;
  retriesSinceAnswer: number;
};

export const initialDriverState: DriverState = {
  phase: { kind: "booting" },
  turn: null,
  harnessVersion: "unknown",
  nextRequest: 0,
  open: null,
  messages: 0,
  tools: new Map(),
  lastPlan: null,
  lastCost: null,
  unknownKinds: new Set(),
  reports: 0,
  earlySteers: [],
  earlierPromptTokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  retriesSinceAnswer: 0,
};

export type DriverInput =
  | { kind: "boot"; input: TurnInput; profile: HarnessProfile; mcp: McpServer; now: number }
  | { kind: "acp.response"; request: RequestId; result: unknown }
  | { kind: "acp.error"; request: RequestId; error: AcpError }
  | { kind: "acp.update"; update: unknown; now: number }
  | { kind: "acp.notification"; method: string; params: unknown }
  | { kind: "acp.permission"; request: RequestId; toolCall: unknown; options: unknown }
  | { kind: "report"; request: ReportRequest; replyTo: ReportConnectionId }
  | { kind: "control"; message: ControlMessage; now: number }
  | { kind: "control.rejected"; name: string; error: string }
  | { kind: "agent.exit"; code: number | null; signal: string | null }
  | { kind: "limit"; reason: string }
  | { kind: "tick"; now: number };

export type AcpMethod = "initialize" | "session/new" | "session/load" | "session/set_mode" | "session/set_config_option" | "session/prompt";

export type DriverFinished = Extract<AgentEvent, { type: "driver.finished" }>;

export type DriverOutput =
  | { kind: "emit"; event: Exclude<AgentEvent, DriverFinished>; replyTo?: ReportConnectionId }
  | { kind: "reportError"; replyTo: ReportConnectionId; error: string }
  | { kind: "acp.request"; request: RequestId; method: AcpMethod; params: unknown }
  | { kind: "acp.notify"; method: "session/cancel"; params: { sessionId: string } }
  | { kind: "acp.permissionReply"; request: RequestId; optionId: string | null }
  | { kind: "killAgent" }
  | { kind: "end"; event: DriverFinished };

const NO_TOKENS: Tokens = { input: 0, output: 0, cache_read: 0, cache_write: 0 };

/** Grok retries an unreachable model host up to 50 times and never fails the prompt itself. */
export const MODEL_RETRIES_MAX = 5;

/** Cursor's ask-question tool arrives as a permission request with one allow option per answer. */
export const ASK_QUESTION_SKIP = "__ask_question_skip__";

const ANSWER_KINDS = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);

const UNSHOWN_UPDATE_KINDS = new Set(["user_message_chunk", "available_commands_update", "config_option_update", "session_info_update", "current_mode_update"]);

export function driverStep(state: DriverState, input: DriverInput): { state: DriverState; out: readonly DriverOutput[] } {
  const step = new Step(state);
  step.apply(input);
  return { state: step.state, out: step.out };
}

class Step {
  readonly out: DriverOutput[] = [];
  constructor(public state: DriverState) {}

  private emit(event: Exclude<AgentEvent, DriverFinished>, replyTo?: ReportConnectionId) {
    this.out.push(replyTo === undefined ? { kind: "emit", event } : { kind: "emit", event, replyTo });
  }

  private notice(level: "info" | "warn" | "error", code: string, message: string) {
    this.emit({ type: "driver.notice", payload: { level, code, message: clip(message, SUMMARY_MAX) } });
  }

  private request(method: AcpMethod, params: unknown): RequestId {
    const request = this.state.nextRequest;
    this.state = { ...this.state, nextRequest: request + 1 };
    this.out.push({ kind: "acp.request", request, method, params });
    return request;
  }

  private setPhase(phase: Phase) {
    this.state = { ...this.state, phase };
  }

  apply(input: DriverInput): void {
    const { phase } = this.state;
    if (phase.kind === "ended") {
      if (input.kind === "report") this.out.push({ kind: "reportError", replyTo: input.replyTo, error: "The turn has ended." });
      return;
    }
    switch (input.kind) {
      case "boot":
        return this.boot(input);
      case "acp.response":
        return this.response(input.request, input.result);
      case "acp.error":
        return this.failure(input.request, input.error);
      case "acp.update":
        return this.update(input.update, input.now);
      case "acp.notification":
        return this.retryReport(input.params);
      case "acp.permission":
        return this.permission(input);
      case "report":
        return this.report(input.request, input.replyTo);
      case "control":
        return this.control(input.message, input.now);
      case "control.rejected":
        return this.notice("warn", "control_rejected", `control/${input.name}: ${input.error}`);
      case "agent.exit":
        return this.agentExit(input.code, input.signal);
      case "limit":
        return this.limit(input.reason);
      case "tick":
        return this.tick(input.now);
    }
  }

  private boot(input: Extract<DriverInput, { kind: "boot" }>) {
    if (this.state.phase.kind !== "booting") return;
    this.state = { ...this.state, turn: { input: input.input, profile: input.profile, mcp: input.mcp } };
    const request = this.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    this.setPhase({ kind: "initializing", request });
  }

  private get turn() {
    const { turn } = this.state;
    if (!turn) throw new Error("the driver has not booted");
    return turn;
  }

  private mcpServers() {
    const { mcp } = this.turn;
    return [{ name: mcp.name, command: mcp.command, args: [...mcp.args], env: [...mcp.env] }];
  }

  private newSession() {
    const request = this.request("session/new", { cwd: this.turn.input.cwd, mcpServers: this.mcpServers() });
    this.setPhase({ kind: "creating", request });
  }

  private response(request: RequestId, result: unknown) {
    const { phase } = this.state;
    if (!("request" in phase) || phase.request !== request) return;
    switch (phase.kind) {
      case "initializing": {
        const init = InitializeResult.safeParse(result);
        const version = init.success ? (init.data.agentInfo?.version ?? init.data._meta?.agentVersion ?? "unknown") : "unknown";
        this.state = { ...this.state, harnessVersion: clip(version, ID_MAX) };
        const resume = this.turn.input.resume;
        if (resume && init.success && init.data.agentCapabilities?.loadSession) {
          const load = this.request("session/load", { sessionId: resume.session_id, cwd: this.turn.input.cwd, mcpServers: this.mcpServers() });
          return this.setPhase({ kind: "loading", sessionId: resume.session_id, request: load });
        }
        if (resume) this.notice("warn", "load_unsupported", "the agent cannot load sessions; starting a new one");
        return this.newSession();
      }
      case "loading": {
        const mode = SessionResult.safeParse(result).data?.modes?.currentModeId ?? "unknown";
        return this.configure(phase.sessionId, true, mode, this.modelSetup(phase.sessionId, result));
      }
      case "creating": {
        const session = SessionResult.safeParse(result);
        if (!session.success || !session.data.sessionId) return this.fail("bad_session", "session/new answered without a session id");
        const { sessionId } = session.data;
        const mode = this.turn.profile.modeAfterNew;
        const setMode: Setup[] = mode === null ? [] : [{ method: "session/set_mode", params: { sessionId, modeId: mode }, code: "set_mode_failed", what: `session/set_mode ${mode}` }];
        return this.configure(sessionId, false, mode ?? session.data.modes?.currentModeId ?? "unknown", [...setMode, ...this.modelSetup(sessionId, result)]);
      }
      case "configuring":
        return this.configure(phase.sessionId, phase.resumed, phase.mode, phase.rest);
      case "prompting":
      case "cancelling": {
        const prompt = PromptResult.safeParse(result);
        const stop = StopReason.safeParse(prompt.data?.stopReason);
        const tokens = addTokens(this.state.earlierPromptTokens, prompt.success ? tokensOf(prompt.data) : NO_TOKENS);
        if (!stop.success || !ACP_STOPS.has(stop.data)) return this.finish("error", null, tokens, `unknown stop reason ${JSON.stringify(prompt.data?.stopReason ?? null)}`);
        const after = phase.kind === "cancelling" ? phase.after : this.state.earlySteers.length > 0 ? { kind: "prompt" as const, steers: this.takeEarlySteers() } : null;
        if (after?.kind === "prompt") {
          this.state = { ...this.state, earlierPromptTokens: tokens };
          return this.steerPrompt(phase.sessionId, after.steers);
        }
        if (after && !(stop.data === "end_turn" && after.controlId === DEADLINE_CONTROL_ID)) return this.finish("stopped", after.controlId, tokens, null);
        return this.finish(stop.data, null, tokens, null);
      }
    }
  }

  private configure(sessionId: string, resumed: boolean, mode: string, steps: readonly Setup[]) {
    const [step, ...rest] = steps;
    if (!step) return this.ready(sessionId, resumed, mode);
    const request = this.request(step.method, step.params);
    this.setPhase({ kind: "configuring", sessionId, resumed, mode, request, step, rest });
  }

  private modelSetup(sessionId: string, result: unknown): Setup[] {
    const { input, profile } = this.turn;
    if (input.model === null || profile.model.via !== "config_option") return [];
    const offered = SessionResult.safeParse(result).data?.configOptions?.some((option) => option.id === "model") ?? false;
    if (!offered) {
      this.notice("warn", "model_unsupported", `the agent offers no model option, so ${input.model} is not applied`);
      return [];
    }
    return [{ method: "session/set_config_option", params: { sessionId, configId: "model", value: input.model }, code: "set_model_failed", what: `session/set_config_option model ${input.model}` }];
  }

  private failure(request: RequestId, error: AcpError) {
    const { phase } = this.state;
    if (!("request" in phase) || phase.request !== request) return;
    const { message } = error;
    if (phase.kind !== "cancelling" && this.turn.profile.credentials.kind === "own" && credentialRejected(error)) return this.credentialRejected(InternalErrorData.safeParse(error.data).data?.message ?? message);
    switch (phase.kind) {
      case "loading":
        this.notice("warn", "load_failed", `session/load failed, starting a new session: ${message}`);
        return this.newSession();
      case "configuring":
        return this.fail(phase.step.code, `${phase.step.what} failed: ${message}`);
      case "initializing":
      case "creating":
        return this.fail(`${phase.kind === "initializing" ? "initialize" : "session_new"}_failed`, message);
      case "prompting":
      case "cancelling":
        return this.finish("error", null, this.state.earlierPromptTokens, message);
    }
  }

  private credentialRejected(message: string) {
    this.notice("error", "credential_rejected", `the provider refused the credential; reconnect it: ${message}`);
    this.finish("credential_rejected", null, this.state.earlierPromptTokens, message);
  }

  private fail(code: string, message: string) {
    this.notice("error", code, message);
    this.finish("error", null, NO_TOKENS, message);
  }

  private ready(sessionId: string, resumed: boolean, mode: string) {
    const { input, profile } = this.turn;
    this.emit({
      type: "session.ready",
      payload: { harness: profile.harness, harness_version: this.state.harnessVersion, session_id: clip(sessionId, ID_MAX), resumed, mode: clip(mode, ID_MAX) },
    });
    this.emit({ type: "prompt.sent", payload: { input_id: input.input_id, source: "turn", text: clip(input.prompt, TEXT_MAX) } });
    const request = this.request("session/prompt", { sessionId, prompt: [{ type: "text", text: input.prompt }] });
    this.setPhase({ kind: "prompting", sessionId, request });
  }

  private steerPrompt(sessionId: string, steers: readonly Steer[]) {
    const text = steerPrompt(steers.map((s) => s.text));
    const last = steers.at(-1) as Steer;
    this.endMessage();
    this.emit({ type: "prompt.sent", payload: { input_id: clip(last.controlId, ID_MAX), source: "steer", text: clip(text, TEXT_MAX) } });
    const request = this.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    this.setPhase({ kind: "prompting", sessionId, request });
  }

  private takeEarlySteers(): readonly Steer[] {
    const steers = this.state.earlySteers;
    if (steers.length > 0) this.state = { ...this.state, earlySteers: [] };
    return steers;
  }

  private cancel(after: AfterCancel, now: number) {
    const { phase } = this.state;
    if (phase.kind === "prompting") {
      this.out.push({ kind: "acp.notify", method: "session/cancel", params: { sessionId: phase.sessionId } });
      return this.setPhase({ kind: "cancelling", sessionId: phase.sessionId, request: phase.request, after, killAt: now + this.turn.profile.cancelGraceMs });
    }
    if (phase.kind === "cancelling") this.setPhase({ ...phase, after });
  }

  private finish(stop: StopReason, stoppedBy: string | null, tokens: Tokens, error: string | null) {
    this.endMessage();
    this.setPhase({ kind: "ended" });
    this.out.push({ kind: "end", event: { type: "driver.finished", payload: { stop, stopped_by: stoppedBy, tokens, error: error === null ? null : clip(error, SUMMARY_MAX) } } });
  }

  private endMessage() {
    this.flushPart();
    if (this.state.open) this.state = { ...this.state, open: null };
  }

  private flushPart() {
    const { open } = this.state;
    if (!open || open.unflushed === "") return;
    this.emit({ type: "agent.message", payload: { message_id: open.id, part: open.part, role: open.role, text: open.unflushed } });
    this.state = { ...this.state, open: { ...open, part: open.part + 1, unflushed: "" } };
  }

  private chunk(role: "assistant" | "thought", text: string, now: number) {
    if (text === "") return;
    if (this.state.open?.role !== role) {
      this.endMessage();
      const messages = this.state.messages + 1;
      this.state = { ...this.state, messages, open: { id: `m${messages}`, role, part: 0, unflushed: "", since: now } };
    }
    const open = this.state.open as OpenMessage;
    let { part, since } = open;
    if (open.unflushed === "") since = now;
    let buffered = open.unflushed + text;
    while (buffered.length >= MESSAGE_PART_MAX) {
      const cut = codePointCut(buffered, MESSAGE_PART_MAX);
      this.emit({ type: "agent.message", payload: { message_id: open.id, part, role, text: buffered.slice(0, cut) } });
      buffered = buffered.slice(cut);
      part++;
      since = now;
    }
    this.state = { ...this.state, open: { ...open, part, since, unflushed: buffered } };
  }

  private agentExit(code: number | null, signal: string | null) {
    const { phase } = this.state;
    if (phase.kind === "cancelling") return this.finish("stopped", stoppedBy(phase.after), this.state.earlierPromptTokens, null);
    this.finish("agent_exited", null, this.state.earlierPromptTokens, `agent exited (${signal ? `signal ${signal}` : `code ${code}`})`);
  }

  private tick(now: number) {
    const { open, phase } = this.state;
    if (open && open.unflushed !== "" && now - open.since >= FLUSH_AFTER_MS) this.flushPart();
    if (phase.kind === "prompting" && this.state.earlySteers.length > 0) return this.cancel({ kind: "prompt", steers: this.takeEarlySteers() }, now);
    if (phase.kind === "cancelling" && now >= phase.killAt) {
      this.out.push({ kind: "killAgent" });
      this.finish("stopped", stoppedBy(phase.after), this.state.earlierPromptTokens, `the agent did not stop within ${this.turn.profile.cancelGraceMs / 1000} s of session/cancel`);
    }
  }

  private update(raw: unknown, now: number) {
    const { phase } = this.state;
    if (phase.kind === "loading" || phase.kind === "booting") return;
    const kind = UpdateKind.safeParse(raw).data?.sessionUpdate;
    if (kind === undefined) return this.unknown("(missing)", "bad_update");
    if (this.state.retriesSinceAnswer > 0 && ANSWER_KINDS.has(kind)) this.state = { ...this.state, retriesSinceAnswer: 0 };
    switch (kind) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const chunk = Chunk.safeParse(raw);
        if (!chunk.success) return this.unknown(kind, "bad_update");
        const content = chunk.data.content;
        if (content.type === "text" && content.text) this.chunk(kind === "agent_message_chunk" ? "assistant" : "thought", content.text, now);
        return;
      }
      case "tool_call":
      case "tool_call_update":
        return this.tool(raw, kind);
      case "plan":
        return this.plan(raw);
      case "usage_update":
        return this.usage(raw);
      default:
        if (UNSHOWN_UPDATE_KINDS.has(kind)) return;
        return this.unknown(kind, "unknown_update");
    }
  }

  private retryReport(params: unknown) {
    if (this.state.phase.kind !== "prompting") return;
    const retry = RetryState.safeParse(params);
    if (!retry.success) return;
    const retriesSinceAnswer = this.state.retriesSinceAnswer + 1;
    this.state = { ...this.state, retriesSinceAnswer };
    if (retriesSinceAnswer < MODEL_RETRIES_MAX) return;
    const reason = `the agent retried its model call ${retriesSinceAnswer} times without an answer: ${retry.data.update.reason ?? "no reason given"}`;
    this.notice("error", "model_unreachable", reason);
    this.out.push({ kind: "killAgent" });
    this.finish("error", null, this.state.earlierPromptTokens, reason);
  }

  private unknown(kind: string, code: "unknown_update" | "bad_update") {
    const key = `${code}:${kind}`;
    if (this.state.unknownKinds.has(key)) return;
    this.state = { ...this.state, unknownKinds: new Set([...this.state.unknownKinds, key]) };
    this.endMessage();
    this.notice("warn", code, `session/update ${kind}`);
  }

  /**
   * Claude announces a tool with an empty input and a placeholder title ("Terminal") and streams the real
   * ones in later updates, so tool.started waits for the first non-empty input, or for the tool's end.
   */
  private tool(raw: unknown, update: "tool_call" | "tool_call_update") {
    const call = ToolCall.safeParse(raw);
    if (!call.success) return this.unknown(update, "bad_update");
    const { toolCallId, title, kind, status, rawInput, content } = call.data;
    const callId = clip(toolCallId, ID_MAX);
    const known = this.state.tools.get(callId);
    if (known?.finished) return;
    const diffs = (content ?? []).flatMap((c) => (c.type === "diff" && c.path ? [{ path: clip(this.relative(c.path), PATH_MAX), ...lineDelta(c.oldText ?? "", c.newText ?? "") }] : []));
    let tool: Tool = {
      title: title === undefined ? (known?.title ?? "tool") : clip(title, TITLE_MAX),
      kind: kind === undefined ? (known?.kind ?? "other") : clip(kind || "other", ID_MAX),
      input: hasInput(rawInput) ? rawInput : known?.input,
      started: known?.started ?? false,
      finished: false,
      diffs: diffs.length > 0 ? diffs.slice(0, 50) : (known?.diffs ?? []),
    };
    const terminal = status === "completed" || status === "failed";
    if (!tool.started && (terminal || hasInput(tool.input))) {
      this.endMessage();
      this.emit({ type: "tool.started", payload: { call_id: callId, title: tool.title, kind: tool.kind, input: hasInput(tool.input) ? preview(tool.input) : "" } });
      tool = { ...tool, started: true };
    }
    if (terminal) {
      this.endMessage();
      const text = (content ?? []).flatMap((c) => (c.type === "content" && c.content?.type === "text" ? [c.content.text ?? ""] : [])).join("\n");
      const output = text !== "" ? clip(text, PREVIEW_MAX) : call.data.rawOutput === undefined ? "" : preview(call.data.rawOutput);
      this.emit({ type: "tool.finished", payload: { call_id: callId, status, output, diffs: [...tool.diffs] } });
      tool = { ...tool, finished: true };
    }
    this.state = { ...this.state, tools: new Map([...this.state.tools, [callId, tool]]) };
  }

  private relative(path: string): string {
    const cwd = `${this.turn.input.cwd}/`;
    return path.startsWith(cwd) ? path.slice(cwd.length) : path;
  }

  private plan(raw: unknown) {
    const plan = Plan.safeParse(raw);
    if (!plan.success) return this.unknown("plan", "bad_update");
    const entries = plan.data.entries.slice(0, 50).map((e) => ({ content: clip(e.content, TITLE_MAX), status: PLAN_STATUS.has(e.status) ? (e.status as PlanStatus) : "pending" }));
    const key = JSON.stringify(entries);
    if (key === this.state.lastPlan) return;
    this.endMessage();
    this.state = { ...this.state, lastPlan: key };
    this.emit({ type: "agent.plan", payload: { entries } });
  }

  private usage(raw: unknown) {
    const usage = Usage.safeParse(raw);
    if (!usage.success) return this.unknown("usage_update", "bad_update");
    const { cost, used, size } = usage.data;
    if (!cost || cost.amount === this.state.lastCost) return;
    this.endMessage();
    this.state = { ...this.state, lastCost: cost.amount };
    this.emit({ type: "agent.usage", payload: { session_cost_usd: cost.amount, context_used: used ?? 0, context_size: size ?? 0 } });
  }

  private permission(input: Extract<DriverInput, { kind: "acp.permission" }>) {
    const call = ToolCall.partial().safeParse(input.toolCall).data;
    const options = PermissionOptions.safeParse(input.options).data ?? [];
    const skip = options.find((o) => o.optionId === ASK_QUESTION_SKIP);
    const allow = skip ? undefined : options.find((o) => o.kind === "allow_once" || o.kind === "allow_always");
    const callId = clip(call?.toolCallId || "unknown", ID_MAX);
    const title = clip(call?.title ?? this.state.tools.get(callId)?.title ?? "tool", TITLE_MAX);
    const reason = skip ? "the factory skips questions; the agent decides" : allow ? "the factory allows every tool in its sandbox" : "no allow option was offered";
    this.endMessage();
    this.emit({ type: "permission.decided", payload: { call_id: callId, title, decision: allow ? "allow" : "deny", reason } });
    this.out.push({ kind: "acp.permissionReply", request: input.request, optionId: (skip ?? allow)?.optionId ?? null });
  }

  private limit(reason: string) {
    this.notice("error", "limit_reached", reason);
    this.out.push({ kind: "killAgent" });
    this.finish("error", null, this.state.earlierPromptTokens, reason);
  }

  private report(request: ReportRequest, replyTo: ReportConnectionId) {
    if (this.state.reports >= TURN_LIMITS.reports) {
      this.out.push({ kind: "reportError", replyTo, error: "The turn has ended." });
      return this.limit(`the agent sent more than ${TURN_LIMITS.reports} reports`);
    }
    this.state = { ...this.state, reports: this.state.reports + 1 };
    if (request.tool === "report_stage") this.emit({ type: "stage.reported", payload: request.args }, replyTo);
    else this.emit({ type: "pr.requested", payload: request.args }, replyTo);
  }

  private control(message: ControlMessage, now: number) {
    const kind = controlKindOf(message.control_id);
    const expected = kind === "deadline" ? "stop" : CONTROL_FILE_TYPE[kind];
    if (message.type !== expected) return this.notice("warn", "control_mismatch", `control ${message.control_id} holds a ${message.type}, not a ${expected}; ignored`);
    this.emit({ type: "control.received", payload: { control_id: message.control_id, control: message.type } });
    const { phase } = this.state;
    const prompted = phase.kind === "prompting" || phase.kind === "cancelling";
    if (message.type === "steer") {
      const steer = { controlId: message.control_id, text: message.message };
      if (!prompted) return void (this.state = { ...this.state, earlySteers: [...this.state.earlySteers, steer] });
      if (phase.kind === "prompting") return this.cancel({ kind: "prompt", steers: [...this.takeEarlySteers(), steer] }, now);
      if (phase.after.kind === "prompt") return this.cancel({ kind: "prompt", steers: [...phase.after.steers, steer] }, now);
      return this.notice("info", "steer_unapplied", `steer ${message.control_id} arrived after ${phase.after.controlId}; the turn is ending`);
    }
    if (phase.kind === "cancelling" && phase.after.kind === "end") {
      const ownerStopQueued = phase.after.control === "stop" && phase.after.controlId !== DEADLINE_CONTROL_ID;
      if (ownerStopQueued || message.control_id === DEADLINE_CONTROL_ID) return;
    }
    const superseded = phase.kind === "cancelling" && phase.after.kind === "prompt" ? phase.after.steers : this.takeEarlySteers();
    if (superseded.length > 0) this.notice("info", "steer_unapplied", `${message.type} ${message.control_id} supersedes steer ${superseded.map((s) => s.controlId).join(", ")}`);
    if (!prompted) {
      this.out.push({ kind: "killAgent" });
      return this.finish("stopped", message.control_id, NO_TOKENS, null);
    }
    this.cancel({ kind: "end", control: message.type, controlId: message.control_id }, now);
  }
}

const stoppedBy = (after: AfterCancel) => (after.kind === "end" ? after.controlId : (after.steers.at(-1) as Steer).controlId);

const addTokens = (a: Tokens, b: Tokens): Tokens => ({ input: a.input + b.input, output: a.output + b.output, cache_read: a.cache_read + b.cache_read, cache_write: a.cache_write + b.cache_write });

const ACP_STOPS = new Set<StopReason>(["end_turn", "cancelled", "max_tokens", "max_turn_requests", "refusal"]);
const PLAN_STATUS = new Set(["pending", "in_progress", "completed"]);
type PlanStatus = "pending" | "in_progress" | "completed";

const hasInput = (value: unknown) => value !== undefined && value !== null && !(typeof value === "object" && Object.keys(value).length === 0);
const preview = (value: unknown) => clip(typeof value === "string" ? value : (JSON.stringify(value ?? null) ?? "null"), PREVIEW_MAX);

/** Exact only for a single contiguous edit. */
export function lineDelta(oldText: string, newText: string): { added: number; removed: number } {
  const lines = (text: string) => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));
  const a = lines(oldText);
  const b = lines(newText);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return { added: b.length - start - end, removed: a.length - start - end };
}

function tokensOf(result: z.infer<typeof PromptResult>): Tokens {
  const models = result._meta?.quota?.model_usage;
  if (models && models.length > 0) {
    return models.reduce<Tokens>(
      (sum, { token_count: t }) => ({
        input: sum.input + (t.inputTokens ?? 0),
        output: sum.output + (t.outputTokens ?? 0),
        cache_read: sum.cache_read + (t.cachedInputTokens ?? 0),
        cache_write: sum.cache_write + (t.cachedWriteTokens ?? 0),
      }),
      NO_TOKENS,
    );
  }
  const u = result.usage ?? result._meta?.usage;
  return u ? { input: u.inputTokens ?? 0, output: u.outputTokens ?? 0, cache_read: u.cachedReadTokens ?? 0, cache_write: u.cachedWriteTokens ?? 0 } : NO_TOKENS;
}

const n = z.number().int().nonnegative();
const InitializeResult = z.object({
  agentInfo: z.object({ version: z.string().min(1) }).nullish(),
  agentCapabilities: z.object({ loadSession: z.boolean().nullish() }).nullish(),
  _meta: z.object({ agentVersion: z.string().min(1).nullish() }).nullish(),
});
const SessionResult = z.object({
  sessionId: z.string().min(1).optional(),
  modes: z.object({ currentModeId: z.string().min(1) }).nullish(),
  configOptions: z.array(z.object({ id: z.string() })).nullish(),
});
const PromptUsage = z.object({ inputTokens: n.nullish(), outputTokens: n.nullish(), cachedReadTokens: n.nullish(), cachedWriteTokens: n.nullish() });
const PromptResult = z.object({
  stopReason: z.string(),
  usage: PromptUsage.nullish(),
  _meta: z
    .object({
      usage: PromptUsage.nullish(),
      quota: z
        .object({
          model_usage: z
            .array(z.object({ token_count: z.object({ inputTokens: n.nullish(), outputTokens: n.nullish(), cachedInputTokens: n.nullish(), cachedWriteTokens: n.nullish() }) }))
            .nullish(),
        })
        .nullish(),
    })
    .nullish(),
});
const UpdateKind = z.object({ sessionUpdate: z.string() });
const Chunk = z.object({ content: z.object({ type: z.string(), text: z.string().optional() }) });
const ToolCall = z.object({
  toolCallId: z.string().min(1),
  title: z.string().nullish().transform((v) => v ?? undefined),
  kind: z.string().nullish().transform((v) => v ?? undefined),
  status: z.string().nullish(),
  rawInput: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
  content: z
    .array(
      z.object({
        type: z.string(),
        content: z.object({ type: z.string(), text: z.string().optional() }).optional(),
        path: z.string().optional(),
        oldText: z.string().nullish(),
        newText: z.string().optional(),
      }),
    )
    .nullish(),
});
const Plan = z.object({ entries: z.array(z.object({ content: z.string(), status: z.string() })) });
const Usage = z.object({ used: n.optional(), size: n.optional(), cost: z.object({ amount: z.number().nonnegative() }).nullish() });
const RetryState = z.object({ update: z.object({ sessionUpdate: z.literal("retry_state"), type: z.literal("retrying"), reason: z.string().optional() }) });
const PermissionOptions = z.array(z.object({ optionId: z.string(), kind: z.string() }));

const InternalErrorData = z.object({ message: z.string().optional(), http_status: z.number().optional() });

/**
 * ACP's auth_required; Cursor's answer to a bad key on session/new; or Grok's on session/prompt when its key probe at
 * initialize timed out and let the key through (HTTP 400 "Incorrect API key provided", live 2026-11-30).
 */
function credentialRejected({ code, data }: AcpError): boolean {
  if (code === -32000) return true;
  if (code !== -32603) return false;
  const { message = "", http_status } = InternalErrorData.safeParse(data).data ?? {};
  return message === "Failed to initialize session services" || http_status === 401 || http_status === 403 || message.includes("Incorrect API key provided");
}
