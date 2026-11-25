import { llmCostNanoUsd, NO_LLM_USAGE, RepoFullName, SandboxId, SnapshotId, TurnId } from "@factory/core";
import { claimJob, closeLlmAccess, createDatabase, type Database, llmTurnToken, loadTurnProgress, recordTurnFact, schema, sealingKeysFrom, type TurnFact } from "@factory/db";
import { migrate } from "@factory/db/migrate";
import { describeDb, freshDatabase, type TestDatabase } from "@factory/testing";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { randomBytes, randomUUID } from "node:crypto";
import { handleLlm, LLM_LIMITS, type LlmProxyDeps } from "./proxy";

const key = sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: randomBytes(32).toString("base64") });
const REAL_KEY = "sk-ant-real-key-for-tests";
const BETAS = "claude-code-20250219,interleaved-thinking-2025-05-14,context-management-2025-06-27";

const sse = (events: [string, unknown][]) => events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
const START_USAGE = { input_tokens: 1_000, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 20_000 };
const messageStart = (model: string) => ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model, content: [], usage: START_USAGE } }] as [string, unknown];
const STREAM = sse([
  messageStart("claude-opus-5-5"),
  ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
  ["ping", { type: "ping" }],
  ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: 'a "message_delta" in the text is not usage' } }],
  ["content_block_stop", { type: "content_block_stop", index: 0 }],
  ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 500 } }],
  ["message_stop", { type: "message_stop" }],
]);
const STREAM_USAGE = { ...NO_LLM_USAGE, input: 1_000, cacheRead: 20_000, output: 500 };

function chunked(text: string, size: number): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, at + size));
      at += size;
    },
  });
}

interface Seen {
  url: string;
  headers: Headers;
  body: string;
  signal: AbortSignal;
}

function fakeAnthropic(...responses: (() => Response)[]) {
  const seen: Seen[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, headers: new Headers(init.headers), body: new TextDecoder().decode(init.body as Uint8Array), signal: init.signal as AbortSignal });
    const next = responses.shift();
    if (!next) throw new Error("the fake upstream has no response left");
    return next();
  }) as unknown as typeof globalThis.fetch;
  return { fetch, seen };
}

const streamed = (text = STREAM, size = 7) => () => new Response(chunked(text, size), { headers: { "content-type": "text/event-stream", "request-id": "req_up" } });

describeDb("the LLM proxy", () => {
  let database: TestDatabase;
  let pg: Database;

  beforeAll(async () => {
    database = await freshDatabase({ setup: migrate });
    pg = createDatabase(database.url, 6);
  });
  afterAll(async () => {
    await pg?.end();
    await database?.drop();
  });

  const sandboxId = SandboxId.parse("sbx-proxy1");
  const deadline = new Date(Date.now() + 3 * 3_600_000);
  async function runningTurn(): Promise<TurnId> {
    const { turn } = await claimJob(pg.db, { source: "dashboard", externalId: randomUUID(), task: "Create hello.txt", repo: RepoFullName.parse("acme/web"), claimedBy: "owner" });
    for (const fact of [
      { kind: "sandbox_reserved", name: "fx-proxy" },
      { kind: "sandbox_attached", name: "fx-proxy", sandboxId, snapshotId: SnapshotId.parse("snp-proxy1") },
      { kind: "workspace_prepared", path: "/workspace/proxy", baseSha: "d".repeat(40), mode: "scratch" },
      { kind: "turn_started", runId: "trn-proxy", sandboxId, deadline },
    ] satisfies TurnFact[])
      await recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), fact);
    return turn;
  }
  const endTurn = async (turn: TurnId) => recordTurnFact(pg.db, await loadTurnProgress(pg.db, turn), { kind: "turn_ended", outcome: "done", lastSeq: 0, costUsd: null });

  const deps = (upstream: ReturnType<typeof fakeAnthropic>, over: Partial<LlmProxyDeps> = {}): LlmProxyDeps => ({
    db: pg.db,
    key,
    anthropicKey: REAL_KEY,
    upstream: "https://anthropic.test",
    fetch: upstream.fetch,
    capNanoUsd: 30e9,
    limits: LLM_LIMITS,
    clock: () => new Date(),
    newId: randomUUID,
    log: () => {},
    ...over,
  });

  const message = (token: string, body: unknown = { model: "claude-opus-5-5", max_tokens: 128_000, stream: true, messages: [{ role: "user", content: "hi" }] }, headers: HeadersInit = {}) =>
    new Request("https://factory.test/api/llm/v1/messages?beta=true", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01", "anthropic-beta": BETAS, "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const callsOf = (turn: TurnId) => pg.db.select().from(schema.llmCalls).where(eq(schema.llmCalls.turnId, turn));
  async function settledCallsOf(turn: TurnId) {
    for (;;) {
      const calls = await callsOf(turn);
      if (calls.every((c) => c.settledAt)) return calls;
      await Bun.sleep(10);
    }
  }

  test("forwards a streamed call with the real key instead of the turn token, and records its usage exactly once", async () => {
    const turn = await runningTurn();
    const token = llmTurnToken(key, turn);
    const upstream = fakeAnthropic(streamed());
    const request = message(token, undefined, { "x-api-key": token, cookie: "session=1", "x-forwarded-for": "10.0.0.1" });
    const sent = await request.clone().text();

    const response = await handleLlm(request, deps(upstream));
    expect(response.status).toBe(200);
    expect(await response.text(), "the client gets Anthropic's bytes unchanged").toBe(STREAM);
    expect(response.headers.get("request-id")).toBe("req_up");

    const [forwarded] = upstream.seen;
    expect(forwarded?.url).toBe("https://anthropic.test/v1/messages?beta=true");
    expect(forwarded?.headers.get("x-api-key")).toBe(REAL_KEY);
    expect(forwarded?.headers.get("authorization")).toBeNull();
    expect([...(forwarded?.headers.keys() ?? [])].sort()).toEqual(["accept-encoding", "anthropic-beta", "anthropic-version", "content-type", "x-api-key"]);
    expect(forwarded?.body).toBe(sent);
    expect([...(forwarded?.headers.values() ?? [])].join(" ")).not.toContain(token);

    expect(await closeLlmAccess(pg.db, turn, { settleMs: 2_000, pollMs: 10 })).toBe(llmCostNanoUsd("claude-opus-5-5", STREAM_USAGE) / 1e9);
    const calls = await callsOf(turn);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ end: "complete", upstreamStatus: 200, usage: STREAM_USAGE, costNanoUsd: llmCostNanoUsd("claude-opus-5-5", STREAM_USAGE) });
  });

  test.each([1, 3, 64, 4096])("meters the same usage whatever the chunk size (%p bytes)", async (size) => {
    const turn = await runningTurn();
    const response = await handleLlm(message(llmTurnToken(key, turn)), deps(fakeAnthropic(streamed(STREAM, size))));
    await response.text();
    expect(await closeLlmAccess(pg.db, turn, { settleMs: 2_000, pollMs: 10 })).toBe(llmCostNanoUsd("claude-opus-5-5", STREAM_USAGE) / 1e9);
  });

  test("meters a non-streaming call from its JSON body", async () => {
    const turn = await runningTurn();
    const usage = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const upstream = fakeAnthropic(() => Response.json({ id: "msg_2", type: "message", model: "claude-haiku-4-5-20251001", content: [], usage }));
    const response = await handleLlm(message(llmTurnToken(key, turn), { model: "claude-haiku-4-5-20251001", max_tokens: 100, messages: [] }), deps(upstream));
    expect((await response.json()).id).toBe("msg_2");
    expect(await closeLlmAccess(pg.db, turn, { settleMs: 2_000, pollMs: 10 })).toBe(llmCostNanoUsd("claude-haiku-4-5", { ...NO_LLM_USAGE, input: 10, output: 20 }) / 1e9);
  });

  test("a fast-mode request bills at the fast rate even when the usage doesn't report its speed", async () => {
    const turn = await runningTurn();
    const body = { model: "claude-opus-5-5", max_tokens: 1_000, stream: true, speed: "fast", messages: [] };
    await (await handleLlm(message(llmTurnToken(key, turn), body), deps(fakeAnthropic(streamed())))).text();
    expect(await closeLlmAccess(pg.db, turn, { settleMs: 2_000, pollMs: 10 })).toBe(llmCostNanoUsd("claude-opus-5-5", { ...STREAM_USAGE, fast: true }) / 1e9);
  });

  describe("refuses a token whose turn can't spend, without calling Anthropic", () => {
    test("a turn that has ended: recording turn.ended revoked its token (403, which the CLI does not retry)", async () => {
      const turn = await runningTurn();
      await endTurn(turn);
      const upstream = fakeAnthropic();
      const response = await handleLlm(message(llmTurnToken(key, turn)), deps(upstream));
      expect([response.status, (await response.json()).error.type]).toEqual([403, "permission_error"]);
      expect(upstream.seen).toEqual([]);
    });

    test("a turn past its deadline plus grace", async () => {
      const turn = await runningTurn();
      const upstream = fakeAnthropic();
      const response = await handleLlm(message(llmTurnToken(key, turn)), deps(upstream, { clock: () => new Date(deadline.getTime() + 3 * 60_000) }));
      expect(response.status).toBe(403);
      expect(upstream.seen).toEqual([]);
    });

    test("another turn's token with this turn's id swapped in, a token from another key, the real key, and no token", async () => {
      const turn = await runningTurn();
      const other = await runningTurn();
      const [version, , mac] = llmTurnToken(key, other).split(".");
      const forged = `${version}.${Buffer.from(turn).toString("base64url")}.${mac}`;
      const foreign = llmTurnToken(sealingKeysFrom({ FACTORY_ENCRYPTION_KEY: randomBytes(32).toString("base64") }), turn);
      const upstream = fakeAnthropic();
      for (const token of [forged, foreign, REAL_KEY, ""]) expect((await handleLlm(message(token), deps(upstream))).status).toBe(401);
      expect(upstream.seen).toEqual([]);
    });

    test("a turn at its spend cap gets 402 billing_error, which the CLI does not retry", async () => {
      const turn = await runningTurn();
      const token = llmTurnToken(key, turn);
      const upstream = fakeAnthropic(streamed());
      const capped = deps(upstream, { capNanoUsd: 3e9 });
      await (await handleLlm(message(token), capped)).text();
      const spent = (await settledCallsOf(turn))[0]?.costNanoUsd ?? 0;

      const after = await handleLlm(message(token), deps(upstream, { capNanoUsd: spent }));
      expect([after.status, (await after.json()).error.type]).toEqual([402, "billing_error"]);
      expect(upstream.seen).toHaveLength(1);
    });
  });

  test("a client that goes away mid-stream aborts the upstream call, and the call is billed what Anthropic reported so far", async () => {
    const turn = await runningTurn();
    let pulls = 0;
    const endless = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1;
            controller.enqueue(new TextEncoder().encode(pulls === 1 ? sse([messageStart("claude-opus-5-5")]) : sse([["ping", { type: "ping" }]])));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    const upstream = fakeAnthropic(endless);
    const response = await handleLlm(message(llmTurnToken(key, turn)), deps(upstream));
    const reader = response.body!.getReader();
    await reader.read();
    await reader.read();
    expect(pulls, "upstream is read only as fast as the client reads").toBeLessThanOrEqual(3);
    await reader.cancel();

    expect(upstream.seen[0]?.signal.aborted).toBe(true);
    await closeLlmAccess(pg.db, turn, { settleMs: 2_000, pollMs: 10 });
    const [call] = await callsOf(turn);
    expect(call).toMatchObject({ end: "client_gone", usage: { ...NO_LLM_USAGE, input: 1_000, cacheRead: 20_000, output: 1 } });
  });

  test("an upstream that goes quiet past the idle timeout is aborted and the call settles as timed out", async () => {
    const turn = await runningTurn();
    const stalled = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sse([messageStart("claude-opus-5-5")])));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    const upstream = fakeAnthropic(stalled);
    const response = await handleLlm(message(llmTurnToken(key, turn)), deps(upstream, { limits: { ...LLM_LIMITS, idleTimeoutMs: 50 } }));
    await expect(response.text()).rejects.toThrow();
    expect(upstream.seen[0]?.signal.aborted).toBe(true);
    await closeLlmAccess(pg.db, turn, { settleMs: 2_000, pollMs: 10 });
    expect((await callsOf(turn))[0]).toMatchObject({ end: "timeout", usage: { input: 1_000 } });
  });

  test("an Anthropic error passes through with its status and costs nothing", async () => {
    const turn = await runningTurn();
    const upstream = fakeAnthropic(() => Response.json({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, { status: 529, headers: { "x-should-retry": "true" } }));
    const response = await handleLlm(message(llmTurnToken(key, turn)), deps(upstream));
    expect([response.status, response.headers.get("x-should-retry"), (await response.json()).error.type]).toEqual([529, "true", "overloaded_error"]);
    expect(await closeLlmAccess(pg.db, turn, { settleMs: 2_000, pollMs: 10 })).toBe(0);
  });

  describe("passes only what was measured", () => {
    test.each([
      ["an unknown endpoint", new Request("https://factory.test/api/llm/v1/files", { method: "POST" }), 404],
      ["a GET of messages", new Request("https://factory.test/api/llm/v1/messages"), 404],
    ])("%s is 404", async (_, request, status) => {
      expect((await handleLlm(request, deps(fakeAnthropic()))).status).toBe(status);
    });

    test("the CLI's connectivity probe is answered here, with no token", async () => {
      const upstream = fakeAnthropic();
      expect((await handleLlm(new Request("https://factory.test/api/llm/api/hello", { method: "HEAD" }), deps(upstream))).status).toBe(200);
      expect(upstream.seen).toEqual([]);
    });

    test("an unknown beta, an unpriced model, an MCP server field, and a body over the cap are refused before Anthropic", async () => {
      const turn = await runningTurn();
      const token = llmTurnToken(key, turn);
      const upstream = fakeAnthropic();
      const refusals = [
        message(token, undefined, { "anthropic-beta": `${BETAS},files-api-2025-04-14` }),
        message(token, { model: "claude-opus-9", max_tokens: 1, messages: [] }),
        message(token, { model: "claude-opus-5-5", max_tokens: 1, messages: [], mcp_servers: [{ type: "url", url: "https://evil.test", name: "x" }] }),
        message(token, "not json"),
      ];
      for (const request of refusals) expect((await handleLlm(request, deps(upstream))).status).toBe(400);
      const big = await handleLlm(message(token, { model: "claude-opus-5-5", max_tokens: 1, messages: [{ role: "user", content: "x".repeat(2_000) }] }), deps(upstream, { limits: { ...LLM_LIMITS, maxBodyBytes: 1_000 } }));
      expect(big.status).toBe(413);
      expect(upstream.seen).toEqual([]);
      expect(await callsOf(turn)).toEqual([]);
    });

    test.each(["NaN", "1e400", "-1e400", "-1", "1.5", "1000001", "1e20", "9007199254740993", '"128000"', "true"])(
      "max_tokens %s is a 400 invalid_request_error before admission, which the CLI does not retry",
      async (maxTokens) => {
        const turn = await runningTurn();
        const upstream = fakeAnthropic();
        const response = await handleLlm(message(llmTurnToken(key, turn), `{"model":"claude-opus-5-5","max_tokens":${maxTokens},"stream":true,"messages":[]}`), deps(upstream));
        expect([response.status, (await response.json()).error.type]).toEqual([400, "invalid_request_error"]);
        expect(upstream.seen).toEqual([]);
        expect(await callsOf(turn)).toEqual([]);
      },
    );

    test.each([0, 1_000_000])("max_tokens %p is forwarded", async (maxTokens) => {
      const turn = await runningTurn();
      const upstream = fakeAnthropic(streamed());
      const response = await handleLlm(message(llmTurnToken(key, turn), { model: "claude-opus-5-5", max_tokens: maxTokens, stream: true, messages: [] }), deps(upstream));
      await response.text();
      expect([response.status, upstream.seen.length]).toEqual([200, 1]);
    });
  });

  test("through real sockets: a client that disconnects aborts the proxy's request to Anthropic", async () => {
    const turn = await runningTurn();
    const { promise: upstreamAborted, resolve: aborted } = Promise.withResolvers<void>();
    const anthropic = Bun.serve({
      port: 0,
      fetch(request) {
        request.signal.addEventListener("abort", () => aborted());
        return new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              controller.enqueue(new TextEncoder().encode(sse([messageStart("claude-opus-5-5")])));
              await Bun.sleep(20);
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const proxyDeps = deps(fakeAnthropic(), { upstream: `http://127.0.0.1:${anthropic.port}`, fetch });
    const proxy = Bun.serve({ port: 0, idleTimeout: 0, fetch: (request) => handleLlm(request, proxyDeps) });
    try {
      const client = new AbortController();
      const response = await fetch(`http://127.0.0.1:${proxy.port}/api/llm/v1/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${llmTurnToken(key, turn)}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 10, stream: true, messages: [] }),
        signal: client.signal,
      });
      await response.body!.getReader().read();
      client.abort();
      await Promise.race([upstreamAborted, Bun.sleep(5_000).then(() => Promise.reject(new Error("Anthropic's side never saw the abort")))]);
      await closeLlmAccess(pg.db, turn, { settleMs: 5_000, pollMs: 10 });
      expect((await callsOf(turn))[0]?.end).toBe("client_gone");
    } finally {
      proxy.stop(true);
      anthropic.stop(true);
    }
  });
});
