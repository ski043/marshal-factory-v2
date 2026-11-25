import { z } from "zod";

/** Nano-dollars per token. Every list price is a whole number of them, so sums of costs are exact. */
interface Rate {
  input: number;
  output: number;
  cacheRead: number;
}

interface ModelPrice {
  standard: Rate;
  /** Haiku 5.5 bills a prompt over this many tokens at a second rate card. */
  longPrompt?: { aboveTokens: number; rate: Rate };
}

const perMTok = (input: number, output: number, cacheRead = input / 10): Rate => ({ input: input * 1_000, output: output * 1_000, cacheRead: cacheRead * 1_000 });

/**
 * The models the LLM proxy forwards, at Anthropic's list prices in USD per million tokens (checked 2026-11-03).
 * The keys are the model allow-list: a model the proxy can't price can't be held to a spend cap, so it is refused.
 */
export const LLM_PRICES = {
  "claude-fable-5-2": { standard: perMTok(8, 40, 0.2) },
  "claude-fable-5-1": { standard: perMTok(10, 50, 0.25) },
  "claude-fable-5": { standard: perMTok(10, 50, 1) },
  "claude-opus-5-5": { standard: perMTok(4, 20, 0.2) },
  "claude-opus-5": { standard: perMTok(5, 25) },
  "claude-opus-4-8": { standard: perMTok(5, 25) },
  "claude-opus-4-7": { standard: perMTok(5, 25) },
  "claude-opus-4-6": { standard: perMTok(5, 25) },
  "claude-sonnet-5-5": { standard: perMTok(2, 10, 0.1) },
  "claude-sonnet-5": { standard: perMTok(2, 10) },
  "claude-sonnet-4-6": { standard: perMTok(3, 15) },
  "claude-haiku-5-5": { standard: perMTok(0.1, 0.5), longPrompt: { aboveTokens: 100_000, rate: perMTok(0.5, 2.5) } },
  "claude-haiku-4-5": { standard: perMTok(1, 5) },
} as const satisfies Record<string, ModelPrice>;

export type LlmModel = keyof typeof LLM_PRICES;

const WEB_SEARCH_NANO_USD = 10_000_000;
const FAST_MULTIPLIER = 2;
const CACHE_WRITE_5M = 1.25;
const CACHE_WRITE_1H = 2;
/** A conservative bytes-per-token ratio for the input a request may bill before its usage is known. */
const BYTES_PER_TOKEN = 3;

/** A dated snapshot id such as `claude-haiku-4-5-20251001` prices as its model. */
export function llmModelOf(model: string): LlmModel | null {
  const bare = model.replace(/-\d{8}$/, "");
  return Object.hasOwn(LLM_PRICES, bare) ? (bare as LlmModel) : null;
}

/** What one Messages call bills. Each field is the last value Anthropic reported, never a sum. */
export interface LlmUsage {
  input: number;
  output: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  webSearches: number;
  fast: boolean;
}

export const NO_LLM_USAGE: LlmUsage = { input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, webSearches: 0, fast: false };

const count = z.number().int().nonnegative();
const WireUsage = z.looseObject({
  input_tokens: count.nullish(),
  output_tokens: count.nullish(),
  cache_creation_input_tokens: count.nullish(),
  cache_read_input_tokens: count.nullish(),
  cache_creation: z.looseObject({ ephemeral_5m_input_tokens: count.nullish(), ephemeral_1h_input_tokens: count.nullish() }).nullish(),
  server_tool_use: z.looseObject({ web_search_requests: count.nullish() }).nullish(),
  speed: z.string().nullish(),
});

/**
 * Folds one usage object (a response's `usage`, `message_start.message.usage` or `message_delta.usage`) over what
 * was seen before. A stream reports cumulative counts, so a present field replaces the earlier value. A cache write
 * without the 5 min / 1 h split is charged at the 1 h rate: over-count rather than under-count.
 */
export function foldLlmUsage(seen: LlmUsage, raw: unknown): LlmUsage {
  const parsed = WireUsage.safeParse(raw);
  if (!parsed.success) return seen;
  const u = parsed.data;
  const split = u.cache_creation;
  const written = u.cache_creation_input_tokens;
  let cacheWrite5m = seen.cacheWrite5m;
  let cacheWrite1h = seen.cacheWrite1h;
  if (split && (split.ephemeral_5m_input_tokens != null || split.ephemeral_1h_input_tokens != null)) {
    cacheWrite5m = split.ephemeral_5m_input_tokens ?? 0;
    cacheWrite1h = split.ephemeral_1h_input_tokens ?? 0;
  } else if (written != null) {
    cacheWrite5m = 0;
    cacheWrite1h = written;
  }
  return {
    input: u.input_tokens ?? seen.input,
    output: u.output_tokens ?? seen.output,
    cacheWrite5m,
    cacheWrite1h,
    cacheRead: u.cache_read_input_tokens ?? seen.cacheRead,
    webSearches: u.server_tool_use?.web_search_requests ?? seen.webSearches,
    fast: u.speed != null ? u.speed === "fast" : seen.fast,
  };
}

const rateFor = (model: LlmModel, promptTokens: number): Rate => {
  const price: ModelPrice = LLM_PRICES[model];
  return price.longPrompt && promptTokens > price.longPrompt.aboveTokens ? price.longPrompt.rate : price.standard;
};

export function llmCostNanoUsd(model: LlmModel, usage: LlmUsage): number {
  const r = rateFor(model, usage.input + usage.cacheWrite5m + usage.cacheWrite1h + usage.cacheRead);
  const tokens = usage.input * r.input + usage.cacheWrite5m * r.input * CACHE_WRITE_5M + usage.cacheWrite1h * r.input * CACHE_WRITE_1H + usage.cacheRead * r.cacheRead + usage.output * r.output;
  return Math.ceil(tokens * (usage.fast ? FAST_MULTIPLIER : 1)) + usage.webSearches * WEB_SEARCH_NANO_USD;
}

/**
 * An upper bound on what a call can bill before its usage is known: the whole body as uncached input written to the
 * 1 h cache, plus `max_tokens` of output. The proxy holds this against the turn's cap while the call runs.
 */
export function llmReserveNanoUsd(model: LlmModel, call: { bodyBytes: number; maxTokens: number; fast: boolean }): number {
  const input = Math.ceil(call.bodyBytes / BYTES_PER_TOKEN);
  return llmCostNanoUsd(model, { ...NO_LLM_USAGE, cacheWrite1h: input, output: call.maxTokens, fast: call.fast });
}

export const nanoUsdToUsd = (nano: number): number => nano / 1e9;
export const usdToNanoUsd = (usd: number): number => Math.round(usd * 1e9);

/** The shape of a per-turn LLM token (`sft1.<turn id, base64url>.<HMAC-SHA256, base64url>`), for scans that look for one. */
export const LLM_TOKEN_PATTERN = /sft1\.[A-Za-z0-9_-]{1,270}\.[A-Za-z0-9_-]{43}/;
