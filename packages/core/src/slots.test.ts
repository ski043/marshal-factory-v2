import { describe, expect, test } from "bun:test";
import { JobId, RepoFullName } from "./ids";
import { admit, type SlotHolder, type SlotRank, type SlotWaiter } from "./slots";

const A = RepoFullName.parse("acme/api");
const B = RepoFullName.parse("acme/web");
const at = (minute: number) => new Date(Date.UTC(2026, 11, 8, 10, minute));
const job = (name: string) => JobId.parse(`dashboard:${name}`);
const live = (name: string, repo = A): SlotHolder => ({ job: job(name), repo });
const waiter = (name: string, repo: RepoFullName, minute: number, rank: SlotRank = "new"): SlotWaiter => ({ job: job(name), repo, rank, since: at(minute) });
const none = new Map<RepoFullName, number>();

describe("admit", () => {
  test("fills the free global slots oldest first and stops at the cap", () => {
    const queue = { live: [live("l1")], waiting: [waiter("w3", A, 3), waiter("w1", A, 1), waiter("w2", B, 2)], max: 3, caps: none };
    expect(admit(queue)).toEqual([job("w1"), job("w2")]);
    expect(admit({ ...queue, max: 1 }), "no slot is free").toEqual([]);
  });

  test("a repo at its cap admits none of its own waiters, and the next repo's waiter takes the slot", () => {
    const caps = new Map([[A, 1]]);
    expect(admit({ live: [live("l1", A)], waiting: [waiter("a1", A, 1), waiter("b1", B, 2)], max: 5, caps })).toEqual([job("b1")]);
    expect(admit({ live: [], waiting: [waiter("a1", A, 1), waiter("a2", A, 2), waiter("b1", B, 3)], max: 5, caps }), "the first admitted waiter fills repo A's one slot").toEqual([job("a1"), job("b1")]);
  });

  test("an older waiter held by its repo's cap does not count against the global cap", () => {
    const caps = new Map([[A, 1]]);
    expect(admit({ live: [live("l1", A)], waiting: [waiter("a1", A, 1), waiter("b1", B, 2)], max: 2, caps })).toEqual([job("b1")]);
  });

  test("follow-ups go first, then answered jobs, then new jobs, whatever their age", () => {
    const waiting = [waiter("new", A, 1, "new"), waiter("answered", B, 2, "answered"), waiter("follow", A, 3, "follow_up")];
    expect(admit({ live: [], waiting, max: 3, caps: none })).toEqual([job("follow"), job("answered"), job("new")]);
    expect(admit({ live: [], waiting, max: 1, caps: none })).toEqual([job("follow")]);
  });

  test("a live turn holds its slot even when its job also waits for a new attempt", () => {
    expect(admit({ live: [live("w1")], waiting: [waiter("w1", A, 1)], max: 1, caps: none })).toEqual([]);
    expect(admit({ live: [live("w1")], waiting: [waiter("w0", B, 0), waiter("w1", A, 1)], max: 2, caps: none })).toEqual([job("w0")]);
  });

  test("equal times fall back to the job id, so every caller orders ties the same way", () => {
    expect(admit({ live: [], waiting: [waiter("b", A, 1), waiter("a", A, 1)], max: 1, caps: none })).toEqual([job("a")]);
  });
});
