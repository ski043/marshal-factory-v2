import { type LlmModel, llmCostNanoUsd, llmModelOf, llmReserveNanoUsd, NO_LLM_USAGE, type TurnId } from "@factory/core";
import { admitLlmCall, type Db, type LlmCallEnd, type LlmRefusal, llmTurnRefusal, type SealingKeys, settleLlmCall, turnOfLlmToken } from "@factory/db";
import { type Metered, meteredMessage, NOTHING_METERED, StreamMeter } from "./meter";

export const LLM_MOUNT = "/api/llm";

export interface LlmLimits {
  maxBodyBytes: number;
  headersTimeoutMs: number;
  idleTimeoutMs: number;
  totalTimeoutMs: number;
  maxOpenCallsPerTurn: number;
  maxInFlightBodyBytes: number;
}

export const LLM_LIMITS: LlmLimits = {
  maxBodyBytes: 32 * 1024 * 1024,
  headersTimeoutMs: 120_000,
  idleTimeoutMs: 180_000,
  totalTimeoutMs: 60 * 60_000,
  maxOpenCallsPerTurn: 10,
  maxInFlightBodyBytes: 64 * 1024 * 1024,
};

/** What this process holds for calls not yet settled: open calls per turn, and the request body bytes they buffer. */
export interface OpenCalls {
  perTurn: Map<TurnId, number>;
  bodyBytes: number;
}

export const noOpenCalls = (): OpenCalls => ({ perTurn: new Map(), bodyBytes: 0 });

export interface LlmProxyDeps {
  db: Db;
  key: SealingKeys;
  anthropicKey: string;
  upstream: string;
  fetch: typeof fetch;
  capNanoUsd: number;
  limits: LlmLimits;
  clock: () => Date;
  newId: () => string;
  log: (msg: string, fields?: Record<string, unknown>) => void;
  openCalls: OpenCalls;
}

const ENDPOINTS = { "/v1/messages": "messages", "/v1/messages/count_tokens": "count_tokens" } as const;
type Endpoint = (typeof ENDPOINTS)[keyof typeof ENDPOINTS];

/** The betas claude-agent-acp 0.110.1 (Claude Code 2.1.330) sends, measured; its title call adds structured outputs. A CLI bump that adds one fails loudly. */
const BETAS: ReadonlySet<string> = new Set([
  "claude-code-20250219",
  "interleaved-thinking-2025-05-14",
  "context-management-2025-06-27",
  "per-turn-control-2026-07-01",
  "mid-conversation-tool-changes-2026-07-01",
  "thinking-token-count-2026-05-13",
  "advanced-tool-use-2025-11-20",
  "effort-2025-11-24",
  "thinking-display-updates-2026-08-18",
  "structured-outputs-2025-12-15",
]);

const ANTHROPIC_VERSION = "2023-06-01";

const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "anthropic-beta",
  "anthropic-version",
  "content-type",
  "user-agent",
  "x-app",
  "x-claude-code-session-id",
  "x-stainless-arch",
  "x-stainless-lang",
  "x-stainless-os",
  "x-stainless-package-version",
  "x-stainless-retry-count",
  "x-stainless-runtime",
  "x-stainless-runtime-version",
  "x-stainless-timeout",
];
const RETURNED_RESPONSE_HEADERS = ["content-type", "request-id", "retry-after", "retry-after-ms", "x-should-retry"];

const FIELDS_REACHING_PAST_EGRESS = ["mcp_servers", "container"];

/** Content sources Anthropic reads from the request itself. A `url` or `file` source makes it fetch, outside the sandbox's egress and the reserve. */
const INLINE_SOURCES: ReadonlySet<unknown> = new Set(["base64", "text", "content"]);

const MAX_ERROR_BODY_BYTES = 1024 * 1024;

/** Far above any model's output limit, and low enough that the reserve stays an exact integer inside `bigint`. */
const MAX_OUTPUT_TOKENS = 1_000_000;

type ErrorType =
  | "invalid_request_error"
  | "authentication_error"
  | "permission_error"
  | "billing_error"
  | "not_found_error"
  | "request_too_large"
  | "rate_limit_error"
  | "api_error"
  | "timeout_error";

const anthropicError = (status: number, type: ErrorType, message: string) => Response.json({ type: "error", error: { type, message } }, { status });

/** Measured with the pinned CLI: it retries a 401 for minutes, but stops at once on a 402 or 403. */
const REFUSALS: { readonly [R in LlmRefusal]: () => Response } = {
  unknown_turn: () => anthropicError(403, "permission_error", "this token's turn is unknown"),
  not_running: () => anthropicError(403, "permission_error", "this token's turn is not running"),
  expired: () => anthropicError(403, "permission_error", "this token's turn is past its deadline"),
  over_cap: () => anthropicError(402, "billing_error", "this turn has reached its spend cap"),
};

export async function handleLlm(request: Request, deps: LlmProxyDeps): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.startsWith(`${LLM_MOUNT}/`) ? url.pathname.slice(LLM_MOUNT.length) : url.pathname;
  if (path === "/api/hello" && (request.method === "HEAD" || request.method === "GET")) return new Response(null, { status: 200 });
  const endpoint: Endpoint | undefined = request.method === "POST" ? ENDPOINTS[path as keyof typeof ENDPOINTS] : undefined;
  if (!endpoint) return anthropicError(404, "not_found_error", `the factory's model proxy does not serve ${request.method} ${path}`);

  const turn = turnOfLlmToken(deps.key, credentialOf(request.headers) ?? "");
  if (!turn) return anthropicError(401, "authentication_error", "a turn token is required");

  const version = request.headers.get("anthropic-version");
  if (version !== null && version !== ANTHROPIC_VERSION) return anthropicError(400, "invalid_request_error", `anthropic-version ${version} is not allowed`);
  const beta = betasOf(request.headers).find((b) => !BETAS.has(b));
  if (beta) return anthropicError(400, "invalid_request_error", `the beta ${beta} is not allowed`);

  const early = await llmTurnRefusal(deps.db, { turn, capNanoUsd: deps.capNanoUsd, now: deps.clock() });
  if (early) return refusal(deps, turn, early);
  const slot = openSlot(deps.openCalls, turn, deps.limits);
  if (!slot) return anthropicError(429, "rate_limit_error", `a turn may hold ${deps.limits.maxOpenCallsPerTurn} model calls open at once`);
  let forwarded = false;
  try {
    const body = await readCapped(request.body, deps.limits.maxBodyBytes, request.headers.get("content-length"), slot.hold);
    if (!body && slot.refusedBytes) return anthropicError(429, "rate_limit_error", "the model proxy is buffering as many request bytes as it may; retry shortly");
    if (!body) return anthropicError(413, "request_too_large", `request bodies are capped at ${deps.limits.maxBodyBytes} bytes`);
    const fields = jsonObject(body);
    if (!fields) return anthropicError(400, "invalid_request_error", "the body is not a JSON object");
    const model = typeof fields.model === "string" ? llmModelOf(fields.model) : null;
    if (!model) return anthropicError(400, "invalid_request_error", `the model ${String(fields.model)} is not allowed`);
    const refused = FIELDS_REACHING_PAST_EGRESS.find((field) => field in fields);
    if (refused) return anthropicError(400, "invalid_request_error", `the field ${refused} is not allowed`);
    const tools = fields.tools ?? [];
    if (!Array.isArray(tools)) return anthropicError(400, "invalid_request_error", "tools must be a list");
    const serverTool = tools.find((tool) => !isClientTool(tool));
    if (serverTool !== undefined) return anthropicError(400, "invalid_request_error", `only client tools with an input_schema are allowed, not ${JSON.stringify(serverTool).slice(0, 200)}`);
    const media = mediaOf(fields);
    if (typeof media === "string") return anthropicError(400, "invalid_request_error", `only inline content is allowed, not the source type ${media.slice(0, 200)}`);

    const maxTokens = fields.max_tokens ?? 0;
    if (typeof maxTokens !== "number" || !Number.isSafeInteger(maxTokens) || maxTokens < 0 || maxTokens > MAX_OUTPUT_TOKENS)
      return anthropicError(400, "invalid_request_error", `max_tokens must be an integer from 0 to ${MAX_OUTPUT_TOKENS}`);

    const id = deps.newId();
    const fast = fields.speed === "fast";
    const reserveNanoUsd = endpoint === "messages" ? llmReserveNanoUsd(model, { bodyBytes: body.byteLength, maxTokens, fast, ...media }) : 0;
    const admission = await admitLlmCall(deps.db, { id, turn, endpoint, model, reserveNanoUsd, capNanoUsd: deps.capNanoUsd, now: deps.clock() });
    if (admission.kind === "refused") return refusal(deps, turn, admission.reason);
    forwarded = true;
    return await forward(request, deps, { id, turn, model, endpoint, path, body, fast, reserveNanoUsd }, slot.release);
  } finally {
    if (!forwarded) slot.release();
  }
}

function refusal(deps: LlmProxyDeps, turn: TurnId, reason: LlmRefusal): Response {
  deps.log("llm call refused", { turn, reason });
  return REFUSALS[reason]();
}

interface Slot {
  hold: (bytes: number) => boolean;
  readonly refusedBytes: boolean;
  release: () => void;
}

function openSlot(open: OpenCalls, turn: TurnId, limits: LlmLimits): Slot | null {
  const calls = open.perTurn.get(turn) ?? 0;
  if (calls >= limits.maxOpenCallsPerTurn) return null;
  open.perTurn.set(turn, calls + 1);
  let held = 0;
  let released = false;
  const slot = {
    refusedBytes: false,
    hold: (bytes: number) => {
      if (open.bodyBytes + bytes > limits.maxInFlightBodyBytes) {
        slot.refusedBytes = true;
        return false;
      }
      open.bodyBytes += bytes;
      held += bytes;
      return true;
    },
    release: () => {
      if (released) return;
      released = true;
      open.bodyBytes -= held;
      const left = (open.perTurn.get(turn) ?? 1) - 1;
      if (left > 0) open.perTurn.set(turn, left);
      else open.perTurn.delete(turn);
    },
  };
  return slot;
}

/**
 * Counts the base64 images and documents in the system prompt and the messages, nested tool results and documents
 * included, or returns the first source type Anthropic would have to fetch.
 */
function mediaOf(fields: Record<string, unknown>): { images: number; documents: number } | string {
  const media = { images: 0, documents: 0 };
  const pending: unknown[] = [fields.system];
  if (Array.isArray(fields.messages)) for (const message of fields.messages) pending.push(isRecord(message) ? message.content : undefined);
  while (pending.length) {
    const value = pending.pop();
    if (Array.isArray(value)) {
      for (const item of value) pending.push(item);
      continue;
    }
    if (!isRecord(value)) continue;
    pending.push(value.content);
    const source = value.source;
    if (!isRecord(source)) continue;
    if (!INLINE_SOURCES.has(source.type)) return JSON.stringify(source.type) ?? "undefined";
    pending.push(source.content);
    if (source.type === "base64") media[value.type === "image" ? "images" : "documents"] += 1;
  }
  return media;
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** A tool the CLI runs inside the sandbox. A server tool (web search, web fetch, code execution, MCP) runs at Anthropic, outside the sandbox's egress. */
function isClientTool(tool: unknown): boolean {
  if (tool === null || typeof tool !== "object") return false;
  const { type, input_schema: schema } = tool as { type?: unknown; input_schema?: unknown };
  return (type === undefined || type === "custom") && schema !== null && typeof schema === "object";
}

interface Call {
  id: string;
  turn: TurnId;
  model: LlmModel;
  endpoint: Endpoint;
  path: string;
  body: Uint8Array<ArrayBuffer>;
  fast: boolean;
  reserveNanoUsd: number;
}

function billedNanoUsd(call: Call, end: LlmCallEnd, metered: Metered): number {
  if (call.endpoint !== "messages" || end === "upstream_status") return 0;
  const reported = metered.model === null ? null : llmModelOf(metered.model);
  const usage = metered.usage ?? NO_LLM_USAGE;
  const priced = { ...usage, fast: usage.fast || call.fast };
  const measured = Math.max(llmCostNanoUsd(call.model, priced), reported ? llmCostNanoUsd(reported, priced) : 0);
  const ranToItsReportedEnd = end === "complete" && metered.sawFinalUsage && reported !== null;
  return ranToItsReportedEnd ? measured : Math.max(call.reserveNanoUsd, measured);
}

async function forward(request: Request, deps: LlmProxyDeps, call: Call, release: () => void): Promise<Response> {
  const abort = new AbortController();
  let ended: LlmCallEnd | null = null;
  const stop = (end: LlmCallEnd) => {
    ended ??= end;
    abort.abort();
  };
  const onClientGone = () => stop("client_gone");
  request.signal.addEventListener("abort", onClientGone);
  if (request.signal.aborted) onClientGone();
  const total = setTimeout(() => stop("timeout"), deps.limits.totalTimeoutMs);
  let settled = false;
  const settle = (end: LlmCallEnd, metered: Metered, upstreamStatus: number | null) => {
    if (settled) return;
    settled = true;
    clearTimeout(total);
    request.signal.removeEventListener("abort", onClientGone);
    release();
    if (metered.model !== null && llmModelOf(metered.model) !== call.model) deps.log("llm answered with another model", { call: call.id, turn: call.turn, asked: call.model, answered: metered.model });
    const costNanoUsd = billedNanoUsd(call, end, metered);
    settleLlmCall(deps.db, call.id, { usage: metered.usage, costNanoUsd, end, upstreamStatus, now: deps.clock() }).catch((error: unknown) =>
      deps.log("llm call settle failed; the call stays at its reserve", { call: call.id, turn: call.turn, error: String(error) }),
    );
  };

  const headersTimer = setTimeout(() => stop("timeout"), deps.limits.headersTimeoutMs);
  let upstream: Response;
  try {
    upstream = await deps.fetch(`${deps.upstream}${call.path}${new URL(request.url).searchParams.get("beta") === "true" ? "?beta=true" : ""}`, {
      method: "POST",
      headers: upstreamHeaders(request.headers, deps.anthropicKey),
      body: call.body,
      signal: abort.signal,
      redirect: "manual",
    });
  } catch (error) {
    settle(ended ?? "upstream_error", NOTHING_METERED, null);
    deps.log("llm upstream failed", { call: call.id, turn: call.turn, end: ended ?? "upstream_error", error: String(error) });
    return ended === "timeout" ? anthropicError(504, "timeout_error", "Anthropic did not answer in time") : anthropicError(502, "api_error", "Anthropic could not be reached");
  } finally {
    clearTimeout(headersTimer);
  }

  const headers = downstreamHeaders(upstream.headers);
  if (!upstream.ok) {
    const text = await readCapped(upstream.body, MAX_ERROR_BODY_BYTES).catch(() => null);
    settle("upstream_status", NOTHING_METERED, upstream.status);
    return new Response(text, { status: upstream.status, headers });
  }
  if (!(upstream.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const bytes = await readCapped(upstream.body, deps.limits.maxBodyBytes).catch(() => null);
    settle(bytes ? "complete" : (ended ?? "upstream_error"), bytes ? meteredMessage(new TextDecoder().decode(bytes)) : NOTHING_METERED, upstream.status);
    return bytes ? new Response(bytes, { status: upstream.status, headers }) : anthropicError(502, "api_error", "the Anthropic response was cut off or too large");
  }
  const meter = new StreamMeter();
  return new Response(meteredBody(upstream.body, meter, abort.signal, deps.limits.idleTimeoutMs, stop, () => ended, (end) => settle(end, meter.metered, upstream.status)), { status: upstream.status, headers });
}

function meteredBody(
  body: ReadableStream<Uint8Array> | null,
  meter: StreamMeter,
  aborted: AbortSignal,
  idleMs: number,
  stop: (end: LlmCallEnd) => void,
  endedBy: () => LlmCallEnd | null,
  settle: (end: LlmCallEnd) => void,
): ReadableStream<Uint8Array> {
  const reader = body?.getReader();
  let idle: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => {
    clearTimeout(idle);
    settle(endedBy() ?? "client_gone");
    void reader?.cancel().catch(() => {});
  };
  const arm = () => {
    clearTimeout(idle);
    idle = setTimeout(() => stop("timeout"), idleMs);
  };
  if (aborted.aborted) onAbort();
  else {
    aborted.addEventListener("abort", onAbort, { once: true });
    arm();
  }
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const chunk = reader ? await reader.read() : { done: true as const, value: undefined };
          if (chunk.done) {
            clearTimeout(idle);
            const cut = endedBy();
            settle(cut ?? "complete");
            if (cut) controller.error(new Error(`the call to Anthropic ended early: ${cut}`));
            else controller.close();
            return;
          }
          arm();
          meter.feed(chunk.value);
          controller.enqueue(chunk.value);
        } catch (error) {
          clearTimeout(idle);
          settle(endedBy() ?? "upstream_error");
          controller.error(error);
        }
      },
      cancel() {
        stop("client_gone");
      },
    },
    { highWaterMark: 0 },
  );
}

function credentialOf(headers: Headers): string | null {
  const bearer = /^Bearer\s+(\S+)$/i.exec(headers.get("authorization") ?? "")?.[1];
  return bearer ?? headers.get("x-api-key");
}

const betasOf = (headers: Headers) =>
  (headers.get("anthropic-beta") ?? "")
    .split(",")
    .map((b) => b.trim())
    .filter(Boolean);

function upstreamHeaders(incoming: Headers, anthropicKey: string): Headers {
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = incoming.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set("x-api-key", anthropicKey);
  headers.set("accept-encoding", "identity");
  if (!headers.has("anthropic-version")) headers.set("anthropic-version", ANTHROPIC_VERSION);
  return headers;
}

function downstreamHeaders(upstream: Headers): Headers {
  const headers = new Headers();
  for (const name of RETURNED_RESPONSE_HEADERS) {
    const value = upstream.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

function jsonObject(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function readCapped(body: ReadableStream<Uint8Array> | null, max: number, declared?: string | null, hold: (bytes: number) => boolean = () => true): Promise<Uint8Array<ArrayBuffer> | null> {
  if (declared && Number(declared) > max) return null;
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max || !hold(value.byteLength)) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}
