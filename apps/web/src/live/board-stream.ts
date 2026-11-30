import type { BoardCard, JobId } from "@factory/core";
import { createHash } from "node:crypto";
import { FEED_TIMING } from "./feed-stream";
import type { JobHub } from "./hub";

export type BoardFrame = { type: "snapshot"; cards: BoardCard[] } | { type: "upsert"; cards: BoardCard[] } | { type: "remove"; ids: JobId[] };

export interface BoardTiming {
  /** At most one read per this many ms, however many wakes arrive. */
  coalesceMs: number;
  pollMs: number;
  keepaliveMs: number;
  retryMs: number;
  ownerCheckMs: number;
  maxLifetimeMs: number;
}

export const BOARD_TIMING: BoardTiming = { ...FEED_TIMING, coalesceMs: 250 };

export interface LiveSource<T> {
  read(): Promise<T>;
  subscribe(wake: () => void): () => void;
  allowed(): Promise<boolean>;
}

export type BoardSource = LiveSource<BoardCard[]>;

/** sha256 of the card's JSON, 16 hex: the stream sends a card only when its hash changed. */
export const cardHash = (card: BoardCard) => createHash("sha256").update(JSON.stringify(card)).digest("hex").slice(0, 16);

/** What changed since `sent`, and the hashes to remember for next time. */
export function diffBoard(sent: ReadonlyMap<JobId, string>, cards: readonly BoardCard[]): { upsert: BoardCard[]; remove: JobId[]; next: Map<JobId, string> } {
  const next = new Map(cards.map((card) => [card.id, cardHash(card)] as const));
  const upsert = cards.filter((card) => sent.get(card.id) !== next.get(card.id));
  const remove = [...sent.keys()].filter((id) => !next.has(id));
  return { upsert, remove, next };
}

const encoder = new TextEncoder();

export function boardStream(source: BoardSource, signal: AbortSignal, timing: BoardTiming = BOARD_TIMING): ReadableStream<Uint8Array> {
  let sent = new Map<JobId, string>();
  return liveStream<BoardCard[], BoardFrame>(source, signal, timing, (cards, first) => {
    const { upsert, remove, next } = diffBoard(sent, cards);
    sent = next;
    if (first) return [{ type: "snapshot", cards }];
    return [...(upsert.length ? [{ type: "upsert" as const, cards: upsert }] : []), ...(remove.length ? [{ type: "remove" as const, ids: remove }] : [])];
  });
}

/**
 * An SSE stream that reads the source once, then again after each wake (at most once per coalesceMs) or poll, and sends
 * the frames `framesOf` makes of each read. It re-checks `allowed` and ends after maxLifetimeMs; the client reconnects.
 */
export function liveStream<T, F>(source: LiveSource<T>, signal: AbortSignal, timing: BoardTiming, framesOf: (value: T, first: boolean) => F[]): ReadableStream<Uint8Array> {
  const stop = new AbortController();
  const abort = () => stop.abort();
  signal.addEventListener("abort", abort, { once: true });
  let woken = false;
  let interrupt: (() => void) | null = null;
  const unsubscribe = source.subscribe(() => {
    woken = true;
    interrupt?.();
  });

  const pause = (ms: number, { wakeable }: { wakeable: boolean }) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        interrupt = null;
        stop.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      if (wakeable) interrupt = done;
      stop.signal.addEventListener("abort", done, { once: true });
    });

  let keepalive: ReturnType<typeof setInterval> | undefined;
  let ownerCheck: ReturnType<typeof setInterval> | undefined;
  let lifetime: ReturnType<typeof setTimeout> | undefined;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        if (!stop.signal.aborted) controller.enqueue(encoder.encode(text));
      };
      const frame = (f: F) => send(`data: ${JSON.stringify(f)}\n\n`);
      const finish = () => {
        stop.abort();
        clearInterval(keepalive);
        clearInterval(ownerCheck);
        clearTimeout(lifetime);
        unsubscribe();
        signal.removeEventListener("abort", abort);
        try {
          controller.close();
        } catch {}
      };
      send(`retry: ${timing.retryMs}\n\n`);
      keepalive = setInterval(() => send(": keepalive\n\n"), timing.keepaliveMs);
      lifetime = setTimeout(abort, timing.maxLifetimeMs);
      ownerCheck = setInterval(() => {
        source.allowed().then(
          (allowed) => allowed || stop.abort(),
          () => stop.abort(),
        );
      }, timing.ownerCheckMs);

      (async () => {
        woken = false;
        framesOf(await source.read(), true).forEach(frame);
        let readAt = Date.now();
        while (!stop.signal.aborted) {
          if (!woken) await pause(timing.pollMs, { wakeable: true });
          const wait = readAt + timing.coalesceMs - Date.now();
          if (wait > 0) await pause(wait, { wakeable: false });
          if (stop.signal.aborted) break;
          woken = false;
          readAt = Date.now();
          framesOf(await source.read(), false).forEach(frame);
        }
      })()
        .catch((error: unknown) => console.error(JSON.stringify({ level: "warn", component: "live", msg: "live read failed; the client reconnects", error: String(error) })))
        .finally(finish);
    },
    cancel() {
      stop.abort();
    },
  });
}

export interface BoardStreamDeps {
  isOwner(headers: Headers): Promise<boolean>;
  read(): Promise<BoardCard[]>;
  hub: Pick<JobHub, "onAny">;
  timing?: BoardTiming;
}

export async function streamBoard(request: Request, deps: BoardStreamDeps): Promise<Response> {
  if (!(await deps.isOwner(request.headers))) return new Response("Sign in as the owner to follow the board.", { status: 401 });
  const source: BoardSource = { read: deps.read, subscribe: (wake) => deps.hub.onAny(wake), allowed: () => deps.isOwner(request.headers) };
  return new Response(boardStream(source, request.signal, deps.timing), {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" },
  });
}
