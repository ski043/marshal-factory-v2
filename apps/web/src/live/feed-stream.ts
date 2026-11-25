import type { JobCursor } from "@factory/core";
import type { FeedPage } from "@factory/db";

export interface FeedTiming {
  pollMs: number;
  rereadAfterWakeMs: readonly number[];
  keepaliveMs: number;
  retryMs: number;
  ownerCheckMs: number;
  /** A stream closes after this long and EventSource reconnects from its last id, so no response is held open forever. */
  maxLifetimeMs: number;
}

export const FEED_TIMING: FeedTiming = { pollMs: 5_000, rereadAfterWakeMs: [250, 500, 1_000], keepaliveMs: 15_000, retryMs: 2_000, ownerCheckMs: 15_000, maxLifetimeMs: 30 * 60_000 };
export const FEED_PAGE = 500;

export interface FeedSource {
  read(after: JobCursor): Promise<FeedPage>;
  subscribe(wake: () => void): () => void;
  allowed(): Promise<boolean>;
}

const encoder = new TextEncoder();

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
  let ownerCheck: ReturnType<typeof setInterval> | undefined;
  let lifetime: ReturnType<typeof setTimeout> | undefined;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (text: string) => {
        if (!stop.signal.aborted) controller.enqueue(encoder.encode(text));
      };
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
        let cursor = after;
        let rereadIfEmpty = true;
        let reread = 0;
        while (!stop.signal.aborted) {
          woken = false;
          const page = await source.read(cursor);
          for (const event of page.events) send(`id: ${event.cursor}\ndata: ${JSON.stringify(event)}\n\n`);
          cursor = page.cursor;
          if (page.events.length >= pageSize) continue;
          if (woken) {
            rereadIfEmpty = true;
            reread = 0;
            continue;
          }
          const gap = gaps[reread];
          if (page.events.length === 0 && rereadIfEmpty && gap !== undefined) {
            reread++;
            await pause(gap);
            if (woken) reread = 0;
            continue;
          }
          reread = 0;
          await pause(timing.pollMs);
          rereadIfEmpty = woken;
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
