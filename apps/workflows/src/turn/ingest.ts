import { type AttemptNumber, attemptBranch, type JobId, type TurnId } from "@factory/core";
import { appendTurnLines, type Db, moveStage, type Tx, type TurnRow } from "@factory/db";
import { LineProtocolError, type ParsedLine, parseLine } from "@factory/events";
import type { CrashHook } from "./crash";

export interface IngestCtx {
  job: JobId;
  jobKey: string;
  attempt: AttemptNumber;
  turn: TurnId;
}

/** Lines waiting past this abort the exec until the backlog commits, so a database outage can't grow memory without bound. */
const BACKLOG_MAX = 5_000;

/** Effects of one newly inserted turn row, in its append transaction. A move's `at` is the row's database time, never the sandbox clock. */
async function applyTurnEffect(tx: Tx, ctx: IngestCtx, row: TurnRow): Promise<void> {
  switch (row.event.type) {
    case "stage.reported":
      await moveStage(tx, ctx.job, { stage: row.event.payload.stage, at: row.createdAt, eventId: `report:${ctx.turn}:${row.seq}`, branch: attemptBranch(ctx.jobKey, ctx.attempt) });
      return;
    case "session.ready":
    case "prompt.sent":
    case "agent.message":
    case "agent.plan":
    case "tool.started":
    case "tool.finished":
    case "permission.decided":
    case "pr.requested":
    case "agent.usage":
    case "control.received":
    case "driver.notice":
    case "driver.finished":
    case "line.rejected":
      return;
  }
}

export type IngestStop = { kind: "protocol"; error: LineProtocolError | "gap" } | { kind: "failed"; error: unknown };

/**
 * The follower's per-line sink. Lines are parsed as they arrive and committed in batches, one
 * batch in flight, each in one transaction with the effects of its inserted rows. A line at or
 * below the last one seen is skipped; one past the next is a gap.
 */
export class TurnIngester {
  private readonly pending: ParsedLine[] = [];
  private seen: number;
  private head: number;
  private inflight: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped: IngestStop | null = null;
  private terminal = false;

  constructor(
    private readonly deps: {
      db: Db;
      ctx: IngestCtx;
      after: number;
      crash: CrashHook;
      batchLines: number;
      batchMs: number;
      /** Called when the exec feeding this should stop: a protocol error, a failed commit, or a backlog. */
      abort: () => void;
    },
  ) {
    this.seen = deps.after;
    this.head = deps.after;
  }

  get committed(): number {
    return this.head;
  }

  get finished(): boolean {
    return this.terminal;
  }

  get stop(): IngestStop | null {
    return this.stopped;
  }

  push(raw: string): void {
    if (this.stopped) return;
    let line: ParsedLine;
    try {
      line = parseLine(raw);
    } catch (error) {
      if (error instanceof LineProtocolError) return this.halt({ kind: "protocol", error });
      throw error;
    }
    if (line.seq <= this.seen) return;
    if (line.seq !== this.seen + 1) return this.halt({ kind: "protocol", error: "gap" });
    this.seen = line.seq;
    this.pending.push(line);
    if (this.pending.length > BACKLOG_MAX) this.deps.abort();
    if (this.pending.length >= this.deps.batchLines) this.kick();
    else this.timer ??= setTimeout(() => this.kick(), this.deps.batchMs);
  }

  /** Commits everything pushed so far, unless a commit failed. Lines before a protocol error still commit. */
  async flush(): Promise<void> {
    while (this.stopped?.kind !== "failed" && (this.inflight || this.pending.length > 0)) {
      this.kick();
      await this.inflight;
    }
  }

  private halt(stop: IngestStop): void {
    this.stopped ??= stop;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.deps.abort();
  }

  private kick(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.inflight || this.stopped?.kind === "failed" || this.pending.length === 0) return;
    const batch = this.pending.splice(0, this.deps.batchLines);
    this.inflight = this.commit(batch)
      .catch((error: unknown) => this.halt({ kind: "failed", error }))
      .finally(() => {
        this.inflight = null;
        if (this.pending.length > 0) this.kick();
      });
  }

  private async commit(batch: ParsedLine[]): Promise<void> {
    const { db, ctx, crash } = this.deps;
    const lines = { from: batch[0]!.seq, to: batch.at(-1)!.seq };
    const rows = await db.transaction(async (tx) => {
      const stored = await appendTurnLines(tx, { job: ctx.job, turn: ctx.turn }, batch);
      for (const row of stored) if (row.inserted) await applyTurnEffect(tx, ctx, row);
      await crash("ingest-before-commit", lines);
      return stored;
    });
    this.head = lines.to;
    if (rows.some((row) => row.event.type === "driver.finished")) this.terminal = true;
    await crash("ingest-after-commit", lines);
  }
}
