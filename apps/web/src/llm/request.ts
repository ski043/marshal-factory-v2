import { z } from "zod";

export const MAX_OUTPUT_TOKENS = 1_000_000;

export type JsonScan = { kind: "ok"; items: number; escapesAboveAscii: boolean } | { kind: "too_deep" } | { kind: "too_many_items" };

const OPEN_OBJECT = 0x7b;
const OPEN_ARRAY = 0x5b;
const CLOSE_OBJECT = 0x7d;
const CLOSE_ARRAY = 0x5d;
const COMMA = 0x2c;
const COLON = 0x3a;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const LOWER_U = 0x75;
const ZERO = 0x30;
const EIGHT = 0x38;

/**
 * Counts what `JSON.parse` would allocate: every `{`, `[`, `,` and `:` outside a string is one item (a container, an
 * element or a member), and nesting is counted by brackets. It does not check that the bytes are JSON.
 */
export function scanJson(bytes: Uint8Array, caps: { maxItems: number; maxDepth: number }): JsonScan {
  let items = 1;
  let depth = 0;
  let inString = false;
  let escapesAboveAscii = false;
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i];
    if (inString) {
      if (byte === BACKSLASH) {
        i += 1;
        if (bytes[i] === LOWER_U && !(bytes[i + 1] === ZERO && bytes[i + 2] === ZERO && bytes[i + 3]! < EIGHT)) escapesAboveAscii = true;
      } else if (byte === QUOTE) inString = false;
      continue;
    }
    if (byte === QUOTE) inString = true;
    else if (byte === OPEN_OBJECT || byte === OPEN_ARRAY) {
      depth += 1;
      if (depth > caps.maxDepth) return { kind: "too_deep" };
      items += 1;
    } else if (byte === CLOSE_OBJECT || byte === CLOSE_ARRAY) depth -= 1;
    else if (byte === COMMA || byte === COLON) items += 1;
    else continue;
    if (items > caps.maxItems) return { kind: "too_many_items" };
  }
  return { kind: "ok", items, escapesAboveAscii };
}

const Unknown = z.unknown();
const JsonObject = z.record(z.string(), Unknown);
const blockMeta = { cache_control: JsonObject.optional() };

const Text = z.strictObject({ type: z.literal("text"), text: z.string(), citations: Unknown.optional(), ...blockMeta });
const Base64 = z.strictObject({ type: z.literal("base64"), media_type: z.string(), data: z.string() });
const Image = z.strictObject({ type: z.literal("image"), source: Base64, ...blockMeta });
const documentMeta = { citations: Unknown.optional(), context: z.string().nullish(), title: z.string().nullish(), ...blockMeta };
const Document = z.strictObject({
  type: z.literal("document"),
  source: z.discriminatedUnion("type", [
    Base64,
    z.strictObject({ type: z.literal("text"), media_type: z.string(), data: z.string() }),
    z.strictObject({ type: z.literal("content"), content: z.union([z.string(), z.array(z.discriminatedUnion("type", [Text, Image]))]) }),
  ]),
  ...documentMeta,
});
/** Anthropic only cites a search result's `source`; it never fetches it. */
const SearchResult = z.strictObject({ type: z.literal("search_result"), source: z.string(), title: z.string(), content: z.array(Text), citations: Unknown.optional(), ...blockMeta });
const ToolReference = z.strictObject({ type: z.literal("tool_reference"), tool_name: z.string(), ...blockMeta });
const ToolUse = z.strictObject({ type: z.literal("tool_use"), id: z.string(), name: z.string(), input: JsonObject, ...blockMeta });
const ToolResultBlock = z.discriminatedUnion("type", [Text, Image, Document, SearchResult, ToolReference]);
const ToolResult = z.strictObject({
  type: z.literal("tool_result"),
  tool_use_id: z.string(),
  content: z.union([z.string(), z.array(ToolResultBlock)]).optional(),
  is_error: z.boolean().optional(),
  ...blockMeta,
});
const Thinking = z.strictObject({ type: z.literal("thinking"), thinking: z.string(), signature: z.string() });
const RedactedThinking = z.strictObject({ type: z.literal("redacted_thinking"), data: z.string() });
/** The CLI announces deferred tools by name; an inline `tool_definition` would bypass the tools allow-list. */
const ToolChange = z.strictObject({ type: z.enum(["tool_addition", "tool_removal"]), tool: z.strictObject({ type: z.literal("tool_reference"), name: z.string() }) });

/** None of these blocks makes Anthropic fetch a URL or a Files API upload, or run anything. */
const Block = z.discriminatedUnion("type", [Text, Image, Document, SearchResult, ToolUse, ToolResult, Thinking, RedactedThinking, ToolChange]);

const Message = z.strictObject({
  role: z.enum(["user", "assistant", "system"]),
  content: z.union([z.string(), z.array(Block)]),
  output_config: JsonObject.optional(),
  clear_at: z.string().optional(),
});

/** A tool the CLI runs inside the sandbox. A server tool (web search, web fetch, code execution, MCP) has a `type` and runs at Anthropic, outside the sandbox's egress. */
const ClientTool = z.strictObject({
  type: z.literal("custom").optional(),
  name: z.string(),
  description: z.string().optional(),
  input_schema: JsonObject,
  defer_loading: z.boolean().optional(),
  strict: z.boolean().optional(),
  eager_input_streaming: z.boolean().optional(),
  input_examples: z.array(Unknown).optional(),
  ...blockMeta,
});

const fields = {
  model: z.string(),
  max_tokens: z.number().int().positive().max(MAX_OUTPUT_TOKENS).optional(),
  messages: z.array(Message),
  system: z.union([z.string(), z.array(Text)]).optional(),
  tools: z.array(ClientTool).optional(),
  tool_choice: JsonObject.optional(),
  stop_sequences: z.array(z.string()).optional(),
  stream: z.boolean().optional(),
  metadata: z.strictObject({ user_id: z.string().nullish() }).optional(),
  thinking: JsonObject.optional(),
  output_config: JsonObject.optional(),
  context_management: z.strictObject({ edits: z.array(z.discriminatedUnion("type", [z.looseObject({ type: z.literal("clear_tool_uses_20250919") }), z.looseObject({ type: z.literal("clear_thinking_20251015") })])) }).optional(),
  speed: z.enum(["standard", "fast"]).optional(),
  temperature: z.number().optional(),
  top_p: z.number().optional(),
  top_k: z.number().optional(),
  cache_control: JsonObject.optional(),
  inference_geo: z.literal("global").optional(),
};

/** Anthropic bills some fields at a premium (`inference_geo: "us"` is 1.1x) and uses others to reach outside the sandbox (`mcp_servers`, `container`). */
export const LLM_REQUESTS = {
  messages: z.strictObject({ ...fields, max_tokens: fields.max_tokens.unwrap() }),
  count_tokens: z.strictObject(fields),
};

/** zod's `safeParse` builds an issue tree that took about 300 MiB for 200,000 bad blocks; `validate` stops at the first failure. */
export function refusalOf(schema: (typeof LLM_REQUESTS)[keyof typeof LLM_REQUESTS], body: unknown): string {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return "the body must be a JSON object";
  const shape: Readonly<Record<string, z.ZodType>> = schema.shape;
  for (const [key, field] of Object.entries(shape)) if (!field.validate((body as Record<string, unknown>)[key])) return Object.hasOwn(body, key) ? `${key} is not in an allowed form` : `${key} is required`;
  for (const key in body) if (!Object.hasOwn(shape, key)) return `the field ${key.slice(0, 100)} is not allowed`;
  return "the body is not allowed";
}

export type LlmRequest = z.infer<(typeof LLM_REQUESTS)["count_tokens"]>;

export function mediaOf(request: LlmRequest): { images: number; documents: number } {
  const media = { images: 0, documents: 0 };
  const count = (block: z.infer<typeof Block> | z.infer<typeof ToolResultBlock>): void => {
    if (block.type === "image") media.images += 1;
    else if (block.type === "document") {
      if (block.source.type === "base64") media.documents += 1;
      else if (block.source.type === "content" && Array.isArray(block.source.content)) block.source.content.forEach(count);
    } else if (block.type === "tool_result" && Array.isArray(block.content)) block.content.forEach(count);
  };
  for (const message of request.messages) if (Array.isArray(message.content)) message.content.forEach(count);
  return media;
}
