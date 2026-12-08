import type { JobId, RepoFullName } from "./ids";

/**
 * Who takes a free slot first: a job between turns of its attempt, then a job whose question was answered, then a job
 * with no turn yet. A job that already ran holds a sandbox and a half-done change, so it goes before new work.
 */
export const SLOT_RANKS = ["follow_up", "answered", "new"] as const;
export type SlotRank = (typeof SLOT_RANKS)[number];

export interface SlotHolder {
  job: JobId;
  repo: RepoFullName;
}

export interface SlotWaiter extends SlotHolder {
  rank: SlotRank;
  since: Date;
}

export interface SlotQueue {
  /** Jobs with a running turn, or a pending one that will start. */
  live: readonly SlotHolder[];
  waiting: readonly SlotWaiter[];
  max: number;
  /** A repo missing here has no cap of its own. */
  caps: ReadonlyMap<RepoFullName, number>;
}

const bySlotOrder = (a: SlotWaiter, b: SlotWaiter) =>
  SLOT_RANKS.indexOf(a.rank) - SLOT_RANKS.indexOf(b.rank) || a.since.getTime() - b.since.getTime() || (a.job < b.job ? -1 : a.job > b.job ? 1 : 0);

/**
 * The waiting jobs that may start now, in the order they take the free slots. A waiter whose repo is at its cap is
 * skipped, never queued behind, so it holds back no job of another repo.
 */
export function admit(queue: SlotQueue): JobId[] {
  const waiting = new Set(queue.waiting.map((w) => w.job));
  const running = new Map<RepoFullName, number>();
  let used = 0;
  const take = (repo: RepoFullName) => {
    used += 1;
    running.set(repo, (running.get(repo) ?? 0) + 1);
  };
  for (const holder of queue.live) if (!waiting.has(holder.job)) take(holder.repo);
  const admitted: JobId[] = [];
  for (const waiter of [...queue.waiting].sort(bySlotOrder)) {
    if (used >= queue.max) break;
    if ((running.get(waiter.repo) ?? 0) >= (queue.caps.get(waiter.repo) ?? Infinity)) continue;
    admitted.push(waiter.job);
    take(waiter.repo);
  }
  return admitted;
}
