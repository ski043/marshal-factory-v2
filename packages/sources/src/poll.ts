import type { ExternalSource } from "@factory/core";
import type { ScanOptions } from "./link";

/** One scan reads at most `maxGets` pages and files at most `maxNewClaims` issues. */
export const POLL = { maxGets: 60, maxNewClaims: 10 } as const;
export type PollBudget = { readonly maxGets: number; readonly maxNewClaims: number };

/** Starts one row further along each tick, so reads cut short by the budget reach every row within as many ticks as there are rows. */
export function rotated<T>(rows: readonly T[], tick: number): T[] {
  const start = rows.length === 0 ? 0 : tick % rows.length;
  return [...rows.slice(start), ...rows.slice(0, start)];
}

export const byKey = <T>(key: (row: T) => string) => (a: T, b: T) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);

export interface PollMeter<K extends string> {
  /** Each later phase gets an even share of what is left, and a phase's unused share rolls on, so a standing cost in one phase cannot starve the next. */
  phase(phasesLeft: number): void;
  room(): number;
  /** Takes `pages` from the phase's share, or counts `what` as unread when the share cannot cover them. */
  spend(what: K, pages?: number): boolean;
  /** Counts pages a read reports after it ran. */
  charge(pages: number): void;
  unread(what: K): void;
  /** Null when the read failed; the failure is logged and the scan goes on. */
  tried<T>(fields: Record<string, unknown>, read: () => Promise<T>): Promise<T | null>;
  /** Logs what the budget left unread, if anything. */
  report(): void;
}

export function pollMeter<K extends string>(source: ExternalSource, budget: PollBudget, kinds: readonly K[], { tick, log }: ScanOptions): PollMeter<K> {
  let gets = 0;
  let limit = budget.maxGets;
  const unread = Object.fromEntries(kinds.map((k) => [k, 0])) as Record<K, number>;
  const room = () => Math.max(0, Math.min(limit, budget.maxGets) - gets);
  return {
    phase(phasesLeft) {
      limit = gets + Math.ceil((budget.maxGets - gets) / phasesLeft);
    },
    room,
    spend(what, pages = 1) {
      if (room() < pages) {
        unread[what]++;
        return false;
      }
      gets += pages;
      return true;
    },
    charge(pages) {
      gets += pages;
    },
    unread(what) {
      unread[what]++;
    },
    async tried(fields, read) {
      try {
        return await read();
      } catch (error) {
        log("poll read failed", { source, ...fields, error: error instanceof Error ? error.message : String(error) });
        return null;
      }
    },
    report() {
      if (Object.values<number>(unread).some((n) => n > 0)) log("poll cut short by its budget", { source, tick, gets, unread });
    },
  };
}
