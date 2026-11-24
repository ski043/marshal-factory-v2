import type { JobCursor } from "@factory/core";
import type { FeedPage } from "@factory/db";

export interface FeedTiming {
  /** A reader with no wake reads again after this long, so a lost notify costs latency, never an event. */
  pollMs: number;
  /** After a wake whose read came back empty, read again at these times after the wake: readJob withholds rows while an older transaction is open. */
  rereadAfterWakeMs: readonly number[];
  keepaliveMs: number;
  /** The reconnect delay EventSource is told to use. */
  retryMs: number;
}

export const FEED_TIMING: FeedTiming = { pollMs: 5_000, rereadAfterWakeMs: [250, 500, 1_000], keepaliveMs: 15_000, retryMs: 2_000 };
export const FEED_PAGE = 500;

export interface FeedSource {
  read(after: JobCursor): Promise<FeedPage>;
  subscribe(wake: () => void): () => void;
}

const encoder = new TextEncoder();

/** An SSE body: every event after `after`, then each new one as it commits, until `signal` aborts or the client goes away. */
export function jobFeedStream(source: FeedSource, after: JobCursor, signal: AbortSignal, timing: FeedTiming = FEED_TIMING, pageSize = FEED_PAGE): ReadableStream<Uint8Array> {
  const stop = new AbortController();
  const abort = () => stop.abort();
  signal.addEventListener("abort", abort, { once: true });
  let woken = false;
  let interrupt: (() => void) | null = null;
  const unsubscribe = source.subscribe(() => {
    woken = true;
    interrupt?.();
  });

  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        interrupt = null;
        stop.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      interrupt = done;
      stop.signal.addEventListener("abort", done, { once: true });
    });

  const gaps = timing.rereadAfterWakeMs.map((at, i) => at - (timing.rereadAfterWakeMs[i - 1] ?? 0));
  let keepalive: ReturnType<typeof setInterval> | undefined;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        if (!stop.signal.aborted) controller.enqueue(encoder.encode(text));
      };
      const finish = () => {
        stop.abort();
        clearInterval(keepalive);
        unsubscribe();
        signal.removeEventListener("abort", abort);
        try {
          controller.close();
        } catch {}
      };
      send(`retry: ${timing.retryMs}\n\n`);
      keepalive = setInterval(() => send(": keepalive\n\n"), timing.keepaliveMs);

      (async () => {
        let cursor = after;
        let afterWake = false;
        let reread = 0;
        while (!stop.signal.aborted) {
          woken = false;
          const page = await source.read(cursor);
          for (const event of page.events) send(`id: ${event.cursor}\ndata: ${JSON.stringify(event)}\n\n`);
          cursor = page.cursor;
          if (page.events.length >= pageSize) continue;
          if (woken) {
            afterWake = true;
            reread = 0;
            continue;
          }
          const gap = gaps[reread];
          if (page.events.length === 0 && afterWake && gap !== undefined) {
            reread++;
            await pause(gap);
            if (woken) reread = 0;
            continue;
          }
          reread = 0;
          await pause(timing.pollMs);
          afterWake = woken;
        }
      })()
        .catch((error: unknown) => console.error(JSON.stringify({ level: "warn", component: "feed", msg: "feed read failed; the client reconnects", error: String(error) })))
        .finally(finish);
    },
    cancel() {
      stop.abort();
    },
  });
}
