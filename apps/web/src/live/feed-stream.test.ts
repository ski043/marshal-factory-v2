import { JOB_START } from "@factory/core";
import { expect, jest, test } from "bun:test";
import { FEED_TIMING, jobFeedStream } from "./feed-stream";

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const drainMicrotasks = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};
const elapse = async (ms: number) => {
  await drainMicrotasks();
  for (let left = ms; left > 0; left -= 1_000) {
    jest.advanceTimersByTime(Math.min(1_000, left));
    await drainMicrotasks();
  }
};
const streamState = (stream: ReadableStream<Uint8Array>) => {
  const reader = stream.getReader();
  let next = reader.read();
  return async () => {
    await drainMicrotasks();
    while (Bun.peek.status(next) === "fulfilled") {
      if ((await next).done) return "closed";
      next = reader.read();
      await drainMicrotasks();
    }
    return "open";
  };
};

test("a stream that ends on a failed read stops checking the owner", async () => {
  let checks = 0;
  const source = {
    read: () => Promise.reject(new Error("database went away")),
    subscribe: () => () => {},
    allowed: async () => {
      checks++;
      return true;
    },
  };
  const reader = jobFeedStream(source, JOB_START, new AbortController().signal, { ...FEED_TIMING, ownerCheckMs: 20 }).getReader();
  while (!(await reader.read()).done) {}
  await settle(30);
  const atClose = checks;
  await settle(200);
  expect(checks, "no owner checks after the stream closed").toBe(atClose);
});

test("a stream closes after its maximum lifetime, for EventSource to reconnect from its last id", async () => {
  jest.useFakeTimers();
  try {
    const source = { read: async () => ({ events: [], cursor: JOB_START }), subscribe: () => () => {}, allowed: async () => true };
    const state = streamState(jobFeedStream(source, JOB_START, new AbortController().signal));
    await elapse(FEED_TIMING.maxLifetimeMs - 1);
    expect(await state(), "a millisecond before the lifetime").toBe("open");
    await elapse(1);
    expect(await state(), "at the lifetime").toBe("closed");
  } finally {
    jest.useRealTimers();
  }
});

test("a stream aborted during a read closes without waiting out pollMs", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const source = {
    read: () => gate.then(() => ({ events: [], cursor: JOB_START })),
    subscribe: () => () => {},
    allowed: async () => true,
  };
  const stop = new AbortController();
  const reader = jobFeedStream(source, JOB_START, stop.signal, { ...FEED_TIMING, pollMs: 30_000 }).getReader();
  await reader.read();
  stop.abort();
  release?.();
  const started = Date.now();
  while (!(await reader.read()).done) {}
  expect(Date.now() - started).toBeLessThan(1_000);
});

test("a stream closes once the owner check says no", async () => {
  let allowed = true;
  const source = {
    read: async () => ({ events: [], cursor: JOB_START }),
    subscribe: () => () => {},
    allowed: async () => allowed,
  };
  const reader = jobFeedStream(source, JOB_START, new AbortController().signal, { ...FEED_TIMING, ownerCheckMs: 20 }).getReader();
  await reader.read();
  allowed = false;
  const started = Date.now();
  while (!(await reader.read()).done) {}
  expect(Date.now() - started).toBeLessThan(200);
});
