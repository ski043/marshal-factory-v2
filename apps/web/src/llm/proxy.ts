import { type LlmModel, llmCostNanoUsd, llmModelOf, llmReserveNanoUsd, type LlmUsage, type TurnId } from "@factory/core";
import { admitLlmCall, type Db, type LlmCallEnd, type LlmRefusal, type SealingKey, settleLlmCall, turnOfLlmToken } from "@factory/db";
import { StreamMeter, usageOfMessage } from "./meter";

export const LLM_MOUNT = "/api/llm";

export interface LlmLimits {
  maxBodyBytes: number;
  headersTimeoutMs: number;
  idleTimeoutMs: number;
  totalTimeoutMs: number;
}

export const LLM_LIMITS: LlmLimits = { maxBodyBytes: 32 * 1024 * 1024, headersTimeoutMs: 120_000, idleTimeoutMs: 180_000, totalTimeoutMs: 60 * 60_000 };

export interface LlmProxyDeps {
  db: Db;
  key: SealingKey;
  anthropicKey: string;
  upstream: string;
  fetch: typeof fetch;
  capNanoUsd: number;
  limits: LlmLimits;
  clock: () => Date;
  newId: () => string;
  log: (msg: string, fields?: Record<string, unknown>) => void;
}

const ENDPOINTS = { "/v1/messages": "messages", "/v1/messages/count_tokens": "count_tokens" } as const;
type Endpoint = (typeof ENDPOINTS)[keyof typeof ENDPOINTS];

/** The betas claude-agent-acp 0.110.1 (Claude Code 2.1.330) sends, measured. A CLI bump that adds one fails loudly. */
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
]);

const ANTHROPIC_VERSION = "2023-06-01";

/** Forwarded as sent. Everything else, the client's credential included, stays behind. */
const REQUEST_HEADERS = [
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
const RESPONSE_HEADERS = ["content-type", "request-id", "retry-after", "retry-after-ms", "x-should-retry"];

/** Body fields that would have Anthropic reach hosts or run code outside the sandbox's egress, on the factory's bill. */
const REFUSED_FIELDS = ["mcp_servers", "container"];

const MAX_ERROR_BODY_BYTES = 1024 * 1024;

type ErrorType = "invalid_request_error" | "authentication_error" | "permission_error" | "billing_error" | "not_found_error" | "request_too_large" | "api_error" | "timeout_error";

/** Anthropic's error shape, so the CLI parses it. */
const failure = (status: number, type: ErrorType, message: string) => Response.json({ type: "error", error: { type, message } }, { status });

/** Measured with the pinned CLI: it retries a 401 for minutes, but stops at once on a 402 or 403. */
const REFUSALS: { readonly [R in LlmRefusal]: () => Response } = {
  unknown_turn: () => failure(403, "permission_error", "this token's turn is unknown"),
  not_running: () => failure(403, "permission_error", "this token's turn is not running"),
  expired: () => failure(403, "permission_error", "this token's turn is past its deadline"),
  over_cap: () => failure(402, "billing_error", "this turn has reached its spend cap"),
};

/**
 * The factory's Anthropic proxy. The agent in the sandbox sends its turn token as `Authorization: Bearer` (or
 * `x-api-key`); the proxy admits the call against the turn's state and cap, forwards it with the real key, meters
 * the usage Anthropic reports and settles the call's ledger row once, however the call ends.
 */
export async function handleLlm(request: Request, deps: LlmProxyDeps): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.startsWith(`${LLM_MOUNT}/`) ? url.pathname.slice(LLM_MOUNT.length) : url.pathname;
  if (path === "/api/hello" && (request.method === "HEAD" || request.method === "GET")) return new Response(null, { status: 200 });
  const endpoint: Endpoint | undefined = request.method === "POST" ? ENDPOINTS[path as keyof typeof ENDPOINTS] : undefined;
  if (!endpoint) return failure(404, "not_found_error", `the factory's model proxy does not serve ${request.method} ${path}`);

  const turn = turnOfLlmToken(deps.key, credentialOf(request.headers) ?? "");
  if (!turn) return failure(401, "authentication_error", "a turn token is required");

  const version = request.headers.get("anthropic-version");
  if (version !== null && version !== ANTHROPIC_VERSION) return failure(400, "invalid_request_error", `anthropic-version ${version} is not allowed`);
  const beta = betasOf(request.headers).find((b) => !BETAS.has(b));
  if (beta) return failure(400, "invalid_request_error", `the beta ${beta} is not allowed`);

  const body = await readCapped(request.body, deps.limits.maxBodyBytes, request.headers.get("content-length"));
  if (!body) return failure(413, "request_too_large", `request bodies are capped at ${deps.limits.maxBodyBytes} bytes`);
  const fields = jsonObject(body);
  if (!fields) return failure(400, "invalid_request_error", "the body is not a JSON object");
  const model = typeof fields.model === "string" ? llmModelOf(fields.model) : null;
  if (!model) return failure(400, "invalid_request_error", `the model ${String(fields.model)} is not allowed`);
  const refused = REFUSED_FIELDS.find((field) => field in fields);
  if (refused) return failure(400, "invalid_request_error", `the field ${refused} is not allowed`);

  const id = deps.newId();
  const reserveNanoUsd =
    endpoint === "messages" ? llmReserveNanoUsd(model, { bodyBytes: body.byteLength, maxTokens: typeof fields.max_tokens === "number" ? fields.max_tokens : 0, fast: fields.speed === "fast" }) : 0;
  const admission = await admitLlmCall(deps.db, { id, turn, endpoint, model, reserveNanoUsd, capNanoUsd: deps.capNanoUsd, now: deps.clock() });
  if (admission.kind === "refused") {
    deps.log("llm call refused", { turn, reason: admission.reason });
    return REFUSALS[admission.reason]();
  }
  return forward(request, deps, { id, turn, model, endpoint, path, body });
}

interface Call {
  id: string;
  turn: TurnId;
  model: LlmModel;
  endpoint: Endpoint;
  path: string;
  body: Uint8Array<ArrayBuffer>;
}

async function forward(request: Request, deps: LlmProxyDeps, call: Call): Promise<Response> {
  const abort = new AbortController();
  let ended: LlmCallEnd | null = null;
  const stop = (end: LlmCallEnd) => {
    ended ??= end;
    abort.abort();
  };
  const onClientGone = () => stop("client_gone");
  request.signal.addEventListener("abort", onClientGone);
  const total = setTimeout(() => stop("timeout"), deps.limits.totalTimeoutMs);
  let settled = false;
  const settle = (end: LlmCallEnd, usage: LlmUsage | null, upstreamStatus: number | null) => {
    if (settled) return;
    settled = true;
    clearTimeout(total);
    request.signal.removeEventListener("abort", onClientGone);
    const costNanoUsd = usage && call.endpoint === "messages" ? llmCostNanoUsd(call.model, usage) : 0;
    settleLlmCall(deps.db, call.id, { usage, costNanoUsd, end, upstreamStatus, now: deps.clock() }).catch((error: unknown) =>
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
    settle(ended ?? "upstream_error", null, null);
    deps.log("llm upstream failed", { call: call.id, turn: call.turn, end: ended ?? "upstream_error", error: String(error) });
    return ended === "timeout" ? failure(504, "timeout_error", "Anthropic did not answer in time") : failure(502, "api_error", "Anthropic could not be reached");
  } finally {
    clearTimeout(headersTimer);
  }

  const headers = downstreamHeaders(upstream.headers);
  if (!upstream.ok) {
    const text = await readCapped(upstream.body, MAX_ERROR_BODY_BYTES).catch(() => null);
    settle("upstream_status", null, upstream.status);
    return new Response(text, { status: upstream.status, headers });
  }
  if (!(upstream.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const bytes = await readCapped(upstream.body, deps.limits.maxBodyBytes).catch(() => null);
    const usage = bytes ? usageOfMessage(new TextDecoder().decode(bytes)) : null;
    settle(bytes ? "complete" : (ended ?? "upstream_error"), usage, upstream.status);
    return bytes ? new Response(bytes, { status: upstream.status, headers }) : failure(502, "api_error", "the Anthropic response was cut off or too large");
  }
  const meter = new StreamMeter();
  return new Response(meteredBody(upstream.body, meter, abort.signal, deps.limits.idleTimeoutMs, stop, () => ended, (end) => settle(end, meter.usage, upstream.status)), { status: upstream.status, headers });
}

/**
 * The client's copy of the upstream event stream. Pull-based with no queue of its own (high-water mark 0), so a
 * slow client slows the read from Anthropic. Cancel, which is the client going away, aborts the upstream request.
 */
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
  aborted.addEventListener("abort", () => void reader?.cancel().catch(() => {}), { once: true });
  let idle: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(idle);
    idle = setTimeout(() => stop("timeout"), idleMs);
  };
  arm();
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
      async cancel() {
        clearTimeout(idle);
        stop("client_gone");
        settle("client_gone");
        await reader?.cancel().catch(() => {});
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
  for (const name of REQUEST_HEADERS) {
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
  for (const name of RESPONSE_HEADERS) {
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

/** The whole body, or null past `max` bytes (by its content-length or by counting). */
async function readCapped(body: ReadableStream<Uint8Array> | null, max: number, declared?: string | null): Promise<Uint8Array<ArrayBuffer> | null> {
  if (declared && Number(declared) > max) return null;
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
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
