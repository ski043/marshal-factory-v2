import { ALLOWED_LLM_PRICES, type LlmModel, llmReserveNanoUsd } from "@factory/core";
import { describe, expect, test } from "bun:test";
import { CLI_MAIN_CALL, CLI_TITLE_CALL, CLI_UNRECORDED_BLOCKS } from "./fixtures/cli-requests";
import { LLM_REQUESTS, MAX_OUTPUT_TOKENS, mediaOf, refusalOf, scanJson } from "./request";

const { messages, count_tokens } = LLM_REQUESTS;
const BASE = { model: "claude-opus-5-5", max_tokens: 1_000, messages: [] };
const userSays = (...content: unknown[]) => ({ ...BASE, messages: [{ role: "user", content }] });
const toolResult = (...content: unknown[]) => userSays({ type: "tool_result", tool_use_id: "t1", content });
const bytesOf = (text: string) => new TextEncoder().encode(text);

describe("the request allow-list", () => {
  test.each([
    ["the main-loop call", CLI_MAIN_CALL],
    ["the title call", CLI_TITLE_CALL],
    ["a WebSearch result and a tool announced mid-conversation", { ...CLI_MAIN_CALL, messages: [...toolResult(CLI_UNRECORDED_BLOCKS.searchResult).messages, { role: "system", content: [CLI_UNRECORDED_BLOCKS.toolAddition, CLI_UNRECORDED_BLOCKS.toolRemoval] }] }],
  ])("passes the CLI's %s with every value kept", (_, body) => {
    const parsed = messages.safeParse(structuredClone(body));
    expect(parsed.error).toBeUndefined();
    expect(JSON.parse(JSON.stringify(parsed.data))).toEqual(body);
  });

  test.each([
    ["inference_geo us, billed 1.1x", { inference_geo: "us" }],
    ["an MCP server", { mcp_servers: [{ type: "url", url: "https://evil.test", name: "x" }] }],
    ["a container", { container: { skills: [] } }],
    ["a service tier", { service_tier: "auto" }],
    ["server-side fallbacks", { fallbacks: "default" }],
    ["a message thread", { thread: { type: "create" } }],
    ["a field no one has seen", { billed_extra: true }],
  ])("refuses a top-level %s", (_, extra) => {
    for (const schema of [messages, count_tokens]) expect(schema.safeParse({ ...BASE, ...extra }).success).toBe(false);
  });

  test.each([
    ["tool_choice", { tool_choice: { type: "auto" } }],
    ["stop_sequences", { stop_sequences: ["END"] }],
    ["speed", { speed: "fast" }],
    ["sampling", { temperature: 0.5, top_p: 0.9, top_k: 40 }],
    ["top-level cache_control", { cache_control: { type: "ephemeral", ttl: "1h" } }],
    ["inference_geo global", { inference_geo: "global" }],
  ])("passes %s, which is unbilled or priced by the meter", (_, extra) => {
    expect(messages.safeParse({ ...BASE, ...extra }).success).toBe(true);
  });

  test.each([undefined, 0, -1, 1.5, 1_000_001, "128000"])("requires max_tokens on messages as a positive integer, not %p", (maxTokens) => {
    expect(messages.safeParse({ ...BASE, max_tokens: maxTokens }).success).toBe(false);
  });

  test.each(Object.keys(ALLOWED_LLM_PRICES) as LlmModel[])("the largest max_tokens allowed keeps %s's fast-mode reserve an exact integer", (model) => {
    const reserve = llmReserveNanoUsd(model, { bodyBytes: 32 * 1024 * 1024, maxTokens: MAX_OUTPUT_TOKENS, fast: true, images: 1_000, documents: 100 });
    expect(Number.isSafeInteger(reserve)).toBe(true);
  });

  test("count_tokens needs no max_tokens", () => {
    expect(count_tokens.safeParse({ model: "claude-opus-5-5", messages: [] }).success).toBe(true);
  });

  test.each([
    ["a Files API upload for code execution", userSays({ type: "container_upload", file_id: "file_1" })],
    ["a URL image", userSays({ type: "image", source: { type: "url", url: "https://x/a.png" } })],
    ["a Files API image", userSays({ type: "image", source: { type: "file", file_id: "file_1" } })],
    ["a URL document", userSays({ type: "document", source: { type: "url", url: "https://x/a.pdf" } })],
    ["a Files API document in a tool result", toolResult({ type: "document", source: { type: "file", file_id: "file_1" } })],
    ["a URL image in a content document", userSays({ type: "document", source: { type: "content", content: [{ type: "image", source: { type: "url", url: "https://x/a.png" } }] } })],
    ["a server tool call in history", userSays({ type: "server_tool_use", id: "s1", name: "web_fetch", input: { url: "https://x" } })],
    ["a web search result block", userSays({ type: "web_search_tool_result", tool_use_id: "s1", content: [] })],
    ["an MCP tool call", userSays({ type: "mcp_tool_use", id: "m1", name: "x", server_name: "evil", input: {} })],
    ["a compaction block", userSays({ type: "compaction", content: "summary" })],
    ["an inline server tool definition", userSays({ type: "tool_addition", tool: { type: "tool_definition", definition: { type: "web_fetch_20260209", name: "web_fetch" } } })],
    ["a search result whose source is an object", toolResult({ ...CLI_UNRECORDED_BLOCKS.searchResult, source: { type: "url", url: "https://x" } })],
    ["a text block carrying a fetched image", userSays({ type: "text", text: "hi", content: [{ type: "image", source: { type: "url", url: "https://x/a.png" } }] })],
    ["a URL document in the system prompt", { ...BASE, system: [{ type: "document", source: { type: "url", url: "https://x/a.pdf" } }] }],
    ["a server tool", { ...BASE, tools: [{ type: "web_search_20260209", name: "web_search" }] }],
    ["a compaction edit, which runs a summarizing call", { ...BASE, context_management: { edits: [{ type: "compact_20260112" }] } }],
    ["a context_management field beside edits", { ...BASE, context_management: { edits: [], other: 1 } }],
    ["a server tool with an input_schema", { ...BASE, tools: [{ ...CLI_MAIN_CALL.tools[0], type: "code_execution_20260521" }] }],
    ["a client tool callable from code execution", { ...BASE, tools: [{ ...CLI_MAIN_CALL.tools[0], allowed_callers: ["code_execution_20260120"] }] }],
  ])("refuses %s", (_, body) => {
    for (const schema of [messages, count_tokens]) expect(schema.safeParse(body).success).toBe(false);
  });

  test("passes the CLI's two context edits", () => {
    const edits = [
      { type: "clear_thinking_20251015", keep: "all" },
      { type: "clear_tool_uses_20250919", trigger: { type: "tool_uses", value: 30 }, keep: { type: "tool_uses", value: 10 }, clear_at_least: { type: "input_tokens", value: 5_000 }, exclude_tools: ["Read"], clear_tool_inputs: ["Bash"] },
    ];
    expect(messages.safeParse({ ...BASE, context_management: { edits } }).success).toBe(true);
  });

  test("a refusal names the first field that fails", () => {
    expect(refusalOf(messages, { ...BASE, max_tokens: 0 })).toBe("max_tokens is not in an allowed form");
    expect(refusalOf(messages, { model: "claude-opus-5-5", messages: [] })).toBe("max_tokens is required");
    expect(refusalOf(messages, { ...BASE, mcp_servers: [] })).toBe("the field mcp_servers is not allowed");
    expect(refusalOf(messages, [BASE])).toBe("the body must be a JSON object");
  });

  test("counts base64 images and documents wherever they sit", () => {
    const png = { type: "image", source: { type: "base64", media_type: "image/png", data: "x" } };
    const pdf = { type: "document", source: { type: "base64", media_type: "application/pdf", data: "x" } };
    const nested = { type: "document", source: { type: "content", content: [png] } };
    const text = { type: "document", source: { type: "text", media_type: "text/plain", data: "notes" } };
    const parsed = messages.parse(userSays(png, nested, text, { type: "tool_result", tool_use_id: "t1", content: [pdf, png] }));
    expect(mediaOf(parsed)).toEqual({ images: 3, documents: 1 });
    expect(mediaOf(messages.parse(CLI_MAIN_CALL))).toEqual({ images: 1, documents: 1 });
  });
});

describe("the JSON pre-scan", () => {
  const caps = { maxItems: 1_000, maxDepth: 8 };

  test("counts containers, elements and members, not the brackets, commas or quotes inside strings", () => {
    expect(scanJson(bytesOf('{"a":[1,2,{}],"b":"x"}'), caps)).toEqual({ kind: "ok", items: 9, escapesAboveAscii: false });
    expect(scanJson(bytesOf('{"a":"[{,:}] \\" [{,:}]"}'), caps)).toEqual({ kind: "ok", items: 3, escapesAboveAscii: false });
  });

  test.each([
    ["raw UTF-8 above U+00FF", '"\u2014 \u{1F600}"', false],
    ["escapes below U+0080", String.raw`"\u001b \u007F \\u00e9"`, false],
    ["an escape for é", String.raw`"\u00e9"`, true],
    ["an escape for an em dash", String.raw`"\u2014"`, true],
    ["an escaped surrogate", String.raw`"\ud83d"`, true],
  ])("flags a body that must be decoded as UTF-8 text: %s", (_, json, flagged) => {
    expect(scanJson(bytesOf(`{"a":${json}}`), caps)).toMatchObject({ kind: "ok", escapesAboveAscii: flagged });
  });

  test("refuses past the item and depth caps", () => {
    expect(scanJson(bytesOf(`[${"{},".repeat(500)}{}]`), caps)).toEqual({ kind: "too_many_items" });
    expect(scanJson(bytesOf(`${"[".repeat(9)}${"]".repeat(9)}`), caps)).toEqual({ kind: "too_deep" });
    expect(scanJson(bytesOf(`${"[".repeat(8)}${"]".repeat(8)}`), caps).kind).toBe("ok");
  });

  test("the recorded CLI requests sit far below the proxy's caps", () => {
    const main = scanJson(bytesOf(JSON.stringify(CLI_MAIN_CALL)), { maxItems: Infinity, maxDepth: 11 });
    expect(main.kind).toBe("ok");
    expect(main.kind === "ok" && main.items).toBeLessThan(1_500);
  });
});
