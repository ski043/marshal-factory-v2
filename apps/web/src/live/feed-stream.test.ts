import { JOB_START } from "@factory/core";
import { expect, test } from "bun:test";
import { FEED_TIMING, jobFeedStream } from "./feed-stream";

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
  const source = { read: async () => ({ events: [], cursor: JOB_START }), subscribe: () => () => {}, allowed: async () => true };
  const reader = jobFeedStream(source, JOB_START, new AbortController().signal, { ...FEED_TIMING, maxLifetimeMs: 50 }).getReader();
  const started = Date.now();
  const busyProcess = () => {
    const until = performance.now() + 500;
    while (performance.now() < until) {}
  };
  setTimeout(busyProcess, 10);
  while (!(await reader.read()).done) {}
  expect(Date.now() - started).toBeGreaterThanOrEqual(45);
  expect(Date.now() - started).toBeLessThan(500);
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
