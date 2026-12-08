import type { JobId } from "./ids";
import type { InboxItem, InboxKind, ItemKey } from "./inbox";

export const SLACK_KINDS = ["question", "review", "failed", "revert_failed"] as const satisfies readonly InboxKind[];
export type SlackKind = (typeof SLACK_KINDS)[number];
export const isSlackKind = (kind: InboxKind): kind is SlackKind => (SLACK_KINDS as readonly InboxKind[]).includes(kind);

export interface SlackNotice {
  key: ItemKey;
  kind: SlackKind;
  item: InboxItem;
  fingerprint: string;
}

export type SlackMessageState = "posting" | "open" | "resolved";

export interface SlackMessageRow {
  id: string;
  itemKey: ItemKey;
  kind: SlackKind;
  job: JobId;
  channel: string;
  ts: string | null;
  state: SlackMessageState;
  fingerprint: string;
  firstClaimedAt: Date;
  claimedAt: Date;
  failures: number;
}

export type SlackOp =
  | { op: "post"; notice: SlackNotice }
  | { op: "edit"; row: SlackMessageRow & { ts: string }; notice: SlackNotice }
  | { op: "reopen"; row: SlackMessageRow; notice: SlackNotice }
  | { op: "resolve"; row: SlackMessageRow };

export const SLACK_SYNC = { leaseMs: 2 * 60_000, opsPerRun: 20, maxFailures: 5 } as const;

const stale = (row: SlackMessageRow, now: Date) => now.getTime() - row.claimedAt.getTime() > SLACK_SYNC.leaseMs;
export const isStuck = (row: Pick<SlackMessageRow, "failures">) => row.failures >= SLACK_SYNC.maxFailures;

export function planSlack(notices: readonly SlackNotice[], rows: readonly SlackMessageRow[], now: Date, notifyFrom: Date): SlackOp[] {
  const byKey = new Map(rows.map((row) => [row.itemKey, row]));
  const live = new Set(notices.map((notice) => notice.key));
  const ops: SlackOp[] = [];
  for (const notice of notices) {
    const row = byKey.get(notice.key);
    if (!row) {
      if (notice.item.since.getTime() >= notifyFrom.getTime()) ops.push({ op: "post", notice });
      continue;
    }
    if (isStuck(row)) continue;
    if (row.state === "posting" && stale(row, now)) ops.push({ op: "post", notice });
    else if (row.state === "open" && row.ts !== null && row.fingerprint !== notice.fingerprint) ops.push({ op: "edit", row: { ...row, ts: row.ts }, notice });
    else if (row.state === "resolved") ops.push({ op: "reopen", row, notice });
  }
  for (const row of rows) {
    if (live.has(row.itemKey) || row.state === "resolved" || isStuck(row)) continue;
    if (row.state === "open" || stale(row, now)) ops.push({ op: "resolve", row });
  }
  return ops;
}
