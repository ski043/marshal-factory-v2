import { HARD_DEADLINE_GRACE_MS, type LlmModel, type LlmUsage, nanoUsdToUsd, TurnId } from "@factory/core";
import { and, eq, isNull, sql } from "drizzle-orm";
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import type { Db, Tx } from "./pool";
import { llmCalls, type LlmCallEnd, llmClosedTurns, turns } from "./schema";
import type { SealingKeys } from "./sealed";

export type { LlmCallEnd } from "./schema";

const VERSION = "sft1";

type KeyBytes = SealingKeys["current"]["bytes"];
const macKey = (key: KeyBytes) => Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), "factory/llm-turn-token/v1", 32));
const mac = (key: KeyBytes, turn: string) => createHmac("sha256", macKey(key)).update(`${VERSION}\0${turn}`).digest();

/**
 * The turn's credential for the LLM proxy: the turn id and an HMAC of it under a key derived from the sealing key.
 * Derived, never stored, so a `start_turn` retry uploads the same input and the push scan can recompute it.
 * It grants nothing by itself: the proxy admits it only while the turn runs.
 */
export function llmTurnToken(keys: SealingKeys, turn: TurnId): string {
  return `${VERSION}.${Buffer.from(turn).toString("base64url")}.${mac(keys.current.bytes, turn).toString("base64url")}`;
}

/** The turn a token was made for, or null for anything these keys didn't make. The previous key still admits a running turn's token during a rotation. Constant time in the MAC. */
export function turnOfLlmToken(keys: SealingKeys, presented: string): TurnId | null {
  const [version, encodedTurn, encodedMac, ...rest] = presented.split(".");
  if (version !== VERSION || !encodedTurn || !encodedMac || rest.length) return null;
  const turn = TurnId.safeParse(Buffer.from(encodedTurn, "base64url").toString("utf8"));
  if (!turn.success) return null;
  const given = Buffer.from(encodedMac, "base64url");
  const madeBy = (key: KeyBytes) => {
    const expected = mac(key, turn.data);
    return given.length === expected.length && timingSafeEqual(given, expected);
  };
  return madeBy(keys.current.bytes) || (keys.previous !== null && madeBy(keys.previous.bytes)) ? turn.data : null;
}

export type LlmRefusal = "unknown_turn" | "not_running" | "expired" | "over_cap";
export type LlmAdmission = { kind: "admitted" } | { kind: "refused"; reason: LlmRefusal };

export interface LlmCallRequest {
  id: string;
  turn: TurnId;
  endpoint: "messages" | "count_tokens";
  model: LlmModel;
  reserveNanoUsd: number;
  capNanoUsd: number;
  now: Date;
}

/** Serializes a turn's admissions with each other and with closing its access, until the transaction ends. */
const lockTurnLlm = (tx: Tx, turn: TurnId) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`llm:${turn}`}, 0))`);

async function refusalOf(q: Db | Tx, call: { turn: TurnId; reserveNanoUsd: number; capNanoUsd: number; now: Date }): Promise<LlmRefusal | null> {
  const [turn] = await q
    .select({ state: turns.state, deadline: turns.deadline, closedAt: llmClosedTurns.closedAt })
    .from(turns)
    .leftJoin(llmClosedTurns, eq(llmClosedTurns.turnId, turns.id))
    .where(eq(turns.id, call.turn));
  if (!turn) return "unknown_turn";
  if (turn.state !== "running" || turn.closedAt) return "not_running";
  if (!turn.deadline || call.now.getTime() >= turn.deadline.getTime() + HARD_DEADLINE_GRACE_MS) return "expired";
  const [held] = await q.select({ nano: sql<string>`coalesce(sum(${llmCalls.costNanoUsd}), 0)` }).from(llmCalls).where(eq(llmCalls.turnId, call.turn));
  const spent = Number(held?.nano ?? 0);
  return spent >= call.capNanoUsd || spent + call.reserveNanoUsd > call.capNanoUsd ? "over_cap" : null;
}

/** Why the turn could not spend now, with no reserve and no lock. `admitLlmCall` decides. */
export const llmTurnRefusal = (db: Db, check: { turn: TurnId; capNanoUsd: number; now: Date }) => refusalOf(db, { ...check, reserveNanoUsd: 0 });

/**
 * Admits a call while its turn runs, its model access is open, and the turn's spend plus this call's reserve stays
 * within the cap, and opens the call's row at its reserve. The spend sums settled calls at their cost, even one that
 * billed above its reserve, and open calls at their reserve. Admissions of one turn are serialized, so parallel calls
 * can't jointly pass the cap, and an admission either commits its row before `closeLlmAccess` closes the turn or sees it closed.
 */
export async function admitLlmCall(db: Db, call: LlmCallRequest): Promise<LlmAdmission> {
  return db.transaction(async (tx) => {
    await lockTurnLlm(tx, call.turn);
    const reason = await refusalOf(tx, call);
    if (reason) return refused(reason);
    await tx.insert(llmCalls).values({ id: call.id, turnId: call.turn, endpoint: call.endpoint, model: call.model, costNanoUsd: call.reserveNanoUsd, startedAt: call.now });
    return { kind: "admitted" } as const;
  });
}

const refused = (reason: LlmRefusal) => ({ kind: "refused", reason }) as const;

export interface LlmCallResult {
  usage: LlmUsage | null;
  costNanoUsd: number;
  end: LlmCallEnd;
  upstreamStatus: number | null;
  now: Date;
}

/** Replaces the reserve with what the call is billed. Only the first settle of a call changes it; a repeat returns false. */
export async function settleLlmCall(db: Db, id: string, result: LlmCallResult): Promise<boolean> {
  const rows = await db
    .update(llmCalls)
    .set({ costNanoUsd: result.costNanoUsd, usage: result.usage, end: result.end, upstreamStatus: result.upstreamStatus, settledAt: result.now })
    .where(and(eq(llmCalls.id, id), isNull(llmCalls.settledAt)))
    .returning({ id: llmCalls.id });
  return rows.length > 0;
}

export interface TurnSpendOptions {
  /** How long to wait for calls still open, such as a stream the reap just cut. They count at their reserve after. */
  settleMs: number;
  pollMs?: number;
}

/**
 * Closes the turn's model access, then returns its trusted cost: what the proxy measured, in USD. Closing comes first
 * and takes the admission lock, so every call admitted at all is in the ledger before the sum, and none after.
 */
export async function closeLlmAccess(db: Db, turn: TurnId, { settleMs, pollMs = 250 }: TurnSpendOptions): Promise<number> {
  await db.transaction(async (tx) => {
    await lockTurnLlm(tx, turn);
    await tx.insert(llmClosedTurns).values({ turnId: turn }).onConflictDoNothing();
  });
  const deadline = Date.now() + settleMs;
  for (;;) {
    const [row] = await db
      .select({ nano: sql<string>`coalesce(sum(${llmCalls.costNanoUsd}), 0)`, open: sql<number>`count(*) filter (where ${llmCalls.settledAt} is null)::int` })
      .from(llmCalls)
      .where(eq(llmCalls.turnId, turn));
    if (!row?.open || Date.now() >= deadline) return nanoUsdToUsd(Number(row?.nano ?? 0));
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}
