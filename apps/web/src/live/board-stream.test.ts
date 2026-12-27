import { type BoardCard, JobId, NO_JOB_SPEND, RepoFullName } from "@factory/core";
import { expect, test } from "bun:test";
import { BOARD_TIMING, type BoardFrame, boardStream, streamBoard } from "./board-stream";

const card = (n: number, over: Partial<BoardCard> = {}): BoardCard => ({
  id: JobId.parse(`dashboard:00000000-0000-4000-8000-00000000000${n}`),
  key: `d-job${n}`,
  title: `Job ${n}`,
  harness: "claude",
  model: null,
  repo: RepoFullName.parse("acme/web"),
  stage: "queued",
  stageAt: new Date("2026-11-26T10:00:00Z"),
  claimedAt: new Date("2026-11-26T10:00:00Z"),
  claimTx: "1",
  lastActivityAt: new Date("2026-11-26T10:00:00Z"),
  stageCause: null,
  stageEventId: null,
  dismissedItem: null,
  prDispatched: false,
  driver: null,
  attempt: 1,
  spend: NO_JOB_SPEND,
  pr: null,
  live: null,
  attention: null,
  ci: null,
  evidence: null,
  acts: { stage: "queued", attempt: 1, stopRequested: false, prState: null, decision: null, merging: null, watch: null, retryOpen: false, dismissible: null, turns: 1, live: false, pushing: false, question: false, driver: null, commandOpen: false, commandsUnpushed: 0, sandbox: "none" },
  ...over,
});

function harness(initial: BoardCard[]) {
  let cards = initial;
  let reads = 0;
  const wakes = new Set<() => void>();
  const source = {
    read: async () => {
      reads++;
      return cards;
    },
    subscribe: (wake: () => void) => {
      wakes.add(wake);
      return () => wakes.delete(wake);
    },
    allowed: async () => true,
  };
  const abort = new AbortController();
  const stream = boardStream(source, abort.signal, { ...BOARD_TIMING, coalesceMs: 20, pollMs: 60_000 });
  const reader = new Response(stream).body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const received: BoardFrame[] = [];
  void (async () => {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      buffer += chunk.value;
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const raw = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (raw.startsWith("data: ")) received.push(JSON.parse(raw.slice(6)) as BoardFrame);
      }
    }
  })();
  return {
    received,
    reads: () => reads,
    set: (next: BoardCard[]) => (cards = next),
    wake: () => {
      for (const wake of wakes) wake();
    },
    close: () => abort.abort(),
  };
}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const wire = (c: BoardCard) => JSON.parse(JSON.stringify(c)) as unknown;

test("snapshot, one upsert after a stage change, none after an unchanged wake, remove when a job leaves", async () => {
  const [a, b] = [card(1), card(2)];
  const h = harness([a, b]);
  try {
    await settle(30);
    expect(h.received).toEqual([{ type: "snapshot", cards: [wire(a), wire(b)] }] as never);

    const moved = { ...a, stage: "triage" as const, stageAt: new Date("2026-11-26T10:01:00Z") };
    h.set([moved, b]);
    h.wake();
    await settle(60);
    expect(h.received.slice(1), "only the card that changed").toEqual([{ type: "upsert", cards: [wire(moved)] }] as never);

    const readsBefore = h.reads();
    h.wake();
    await settle(60);
    expect(h.reads(), "the wake read the board again").toBeGreaterThan(readsBefore);
    expect(h.received, "an unchanged board sends nothing").toHaveLength(2);

    h.set([moved]);
    h.wake();
    await settle(60);
    expect(h.received.slice(2)).toEqual([{ type: "remove", ids: [b.id] }] as never);
  } finally {
    h.close();
  }
});

test("a burst of wakes reads the board at most once per coalesce window", async () => {
  const h = harness([card(1)]);
  try {
    await settle(30);
    const before = h.reads();
    const started = Date.now();
    for (let i = 0; i < 50; i++) {
      h.wake();
      await settle(1);
    }
    const windows = Math.ceil((Date.now() - started) / 20);
    await settle(60);
    expect(h.reads() - before, `50 wakes over ${windows} windows`).toBeLessThanOrEqual(windows + 1);
  } finally {
    h.close();
  }
});

test("a board stream aborted during a read closes without waiting out pollMs", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const source = {
    read: () => gate.then(() => [card(1)]),
    subscribe: () => () => {},
    allowed: async () => true,
  };
  const stop = new AbortController();
  const reader = boardStream(source, stop.signal, { ...BOARD_TIMING, pollMs: 30_000 }).getReader();
  await reader.read();
  stop.abort();
  release?.();
  const started = Date.now();
  while (!(await reader.read()).done) {}
  expect(Date.now() - started).toBeLessThan(1_000);
});

test("a request without the owner gets a 401 and no stream", async () => {
  const response = await streamBoard(new Request("http://factory.test/api/board/stream"), { isAdmitted: async () => false, board: { read: async () => [], subscribe: () => () => {} } });
  expect(response.status).toBe(401);
});
