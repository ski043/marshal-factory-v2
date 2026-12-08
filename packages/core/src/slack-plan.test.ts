import { describe, expect, test } from "bun:test";
import type { BoardCard } from "./board";
import { JobId } from "./ids";
import { type InboxItem, ItemKey } from "./inbox";
import { planSlack, SLACK_SYNC, type SlackMessageRow, type SlackNotice } from "./slack-plan";

const NOW = new Date("2026-12-08T12:00:00Z");
const job = JobId.parse("dashboard:a");
const FROM = new Date("2026-12-08T09:00:00Z");
const item = (key: string, since: Date): InboxItem => ({ key: ItemKey.parse(key), kind: "question", since, card: { id: job } as BoardCard });
const notice = (key: string, fingerprint = "f1", since = NOW): SlackNotice => ({ key: ItemKey.parse(key), kind: "question", item: item(key, since), fingerprint });
const row = (key: string, over: Partial<SlackMessageRow> = {}): SlackMessageRow => ({
  id: `id-${key}`,
  itemKey: ItemKey.parse(key),
  kind: "question",
  job,
  channel: "D1",
  ts: "1.1",
  state: "open",
  fingerprint: "f1",
  firstClaimedAt: NOW,
  claimedAt: NOW,
  failures: 0,
  ...over,
});
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const plan = (notices: readonly SlackNotice[], rows: readonly SlackMessageRow[]) => planSlack(notices, rows, NOW, FROM);
const shape = (ops: ReturnType<typeof planSlack>) => ops.map((op) => `${op.op}:${op.op === "resolve" ? op.row.itemKey : op.notice.key}`);

describe("planSlack", () => {
  test.each([
    ["a new item is posted", [notice("q1")], [], ["post:q1"]],
    ["an unchanged open message does nothing", [notice("q1")], [row("q1")], []],
    ["a changed notice edits the open message", [notice("q1", "f2")], [row("q1")], ["edit:q1"]],
    ["an item that left the inbox resolves its message", [], [row("q1")], ["resolve:q1"]],
    ["a resolved message whose item is back in the inbox is reopened", [notice("q1", "f2")], [row("q1", { state: "resolved" })], ["reopen:q1"]],
    ["an item that was waiting before notifications started is not posted", [notice("q1", "f1", new Date(FROM.getTime() - 1))], [], []],
    ["an older item that already has a message is still edited", [notice("q1", "f2", new Date(FROM.getTime() - 1))], [row("q1")], ["edit:q1"]],
    ["a row that failed too often is left alone", [notice("q1", "f2")], [row("q1", { failures: SLACK_SYNC.maxFailures })], []],
    ["a stuck row whose item left is left alone too", [], [row("q1", { failures: SLACK_SYNC.maxFailures })], []],
    ["a row that failed fewer times is tried again", [notice("q1", "f2")], [row("q1", { failures: SLACK_SYNC.maxFailures - 1 })], ["edit:q1"]],
    ["a message another run is posting is left to it", [notice("q1")], [row("q1", { state: "posting", ts: null, claimedAt: ago(SLACK_SYNC.leaseMs - 1) })], []],
    ["a posting row past the lease is posted again, which looks for the lost message first", [notice("q1")], [row("q1", { state: "posting", ts: null, claimedAt: ago(SLACK_SYNC.leaseMs + 1) })], ["post:q1"]],
    ["a fresh posting row whose item left is left to its run", [], [row("q1", { state: "posting", ts: null })], []],
    ["a stale posting row whose item left is resolved", [], [row("q1", { state: "posting", ts: null, claimedAt: ago(SLACK_SYNC.leaseMs + 1) })], ["resolve:q1"]],
  ] as const)("%s", (_, notices, rows, expected) => {
    expect(shape(plan(notices, rows))).toEqual([...expected]);
  });

  test("posts, edits and resolves in one plan", () => {
    const ops = plan([notice("new"), notice("changed", "f9"), notice("same")], [row("changed"), row("same"), row("gone")]);
    expect(shape(ops)).toEqual(["post:new", "edit:changed", "resolve:gone"]);
  });
});
