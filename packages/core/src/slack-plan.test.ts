import { describe, expect, test } from "bun:test";
import { JobId } from "./ids";
import { ItemKey } from "./inbox";
import { planSlack, SLACK_SYNC, type SlackMessageRow, type SlackNotice } from "./slack-plan";

const NOW = new Date("2026-12-08T12:00:00Z");
const job = JobId.parse("dashboard:a");
const notice = (key: string, fingerprint = "f1"): SlackNotice => ({ key: ItemKey.parse(key), kind: "question", job, fingerprint });
const row = (key: string, over: Partial<SlackMessageRow> = {}): SlackMessageRow => ({
  id: `id-${key}`,
  itemKey: ItemKey.parse(key),
  kind: "question",
  job,
  channel: "D1",
  ts: "1.1",
  state: "open",
  fingerprint: "f1",
  claimedAt: NOW,
  ...over,
});
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const shape = (ops: ReturnType<typeof planSlack>) => ops.map((op) => `${op.op}:${op.op === "resolve" ? op.row.itemKey : op.notice.key}`);

describe("planSlack", () => {
  test.each([
    ["a new item is posted", [notice("q1")], [], ["post:q1"]],
    ["an unchanged open message does nothing", [notice("q1")], [row("q1")], []],
    ["a changed notice edits the open message", [notice("q1", "f2")], [row("q1")], ["edit:q1"]],
    ["an item that left the inbox resolves its message", [], [row("q1")], ["resolve:q1"]],
    ["a resolved message stays resolved, even if its item shows again", [notice("q1", "f2")], [row("q1", { state: "resolved" })], []],
    ["a message another run is posting is left to it", [notice("q1")], [row("q1", { state: "posting", ts: null, claimedAt: ago(SLACK_SYNC.leaseMs - 1) })], []],
    ["a posting row past the lease is posted again, which looks for the lost message first", [notice("q1")], [row("q1", { state: "posting", ts: null, claimedAt: ago(SLACK_SYNC.leaseMs + 1) })], ["post:q1"]],
    ["a fresh posting row whose item left is left to its run", [], [row("q1", { state: "posting", ts: null })], []],
    ["a stale posting row whose item left is resolved", [], [row("q1", { state: "posting", ts: null, claimedAt: ago(SLACK_SYNC.leaseMs + 1) })], ["resolve:q1"]],
  ] as const)("%s", (_, notices, rows, expected) => {
    expect(shape(planSlack(notices, rows, NOW))).toEqual([...expected]);
  });

  test("posts, edits and resolves in one plan", () => {
    const ops = planSlack([notice("new"), notice("changed", "f9"), notice("same")], [row("changed"), row("same"), row("gone")], NOW);
    expect(shape(ops)).toEqual(["post:new", "edit:changed", "resolve:gone"]);
  });
});
