/** A claim limit no test reaches, for tests that are not about capacity. */
export const NO_LIMIT = Number.MAX_SAFE_INTEGER;

export type Started<T extends { turn: unknown }> = T & { turn: NonNullable<T["turn"]> };

/** Narrows a claim that must have got a slot. */
export function started<T extends { turn: unknown }>(claimed: T): Started<T> {
  if (claimed.turn === null || claimed.turn === undefined) throw new Error("the claim got no slot");
  return claimed as Started<T>;
}
