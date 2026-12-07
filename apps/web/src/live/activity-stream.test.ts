import { expect, test } from "bun:test";
import { type ActivityFrame, activityStream, streamActivity } from "./activity-stream";
import { BOARD_TIMING } from "./board-stream";

test("the activity stream sends the newest seq once, then only when a wake finds a newer one", async () => {
  let newest = 7;
  const wakes = new Set<() => void>();
  const abort = new AbortController();
  const stream = activityStream(
    { newest: async () => newest, hub: { onAny: (wake) => (wakes.add(wake), () => wakes.delete(wake)) }, allowed: async () => true, timing: { ...BOARD_TIMING, coalesceMs: 10, pollMs: 60_000 } },
    abort.signal,
  );
  const reader = new Response(stream).body!.pipeThrough(new TextDecoderStream()).getReader();
  const frames: ActivityFrame[] = [];
  let buffer = "";
  void (async () => {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      buffer += chunk.value;
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const raw = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (raw.startsWith("data: ")) frames.push(JSON.parse(raw.slice(6)) as ActivityFrame);
      }
    }
  })();
  const wake = async () => {
    for (const w of wakes) w();
    await Bun.sleep(50);
  };
  await Bun.sleep(30);
  await wake();
  newest = 9;
  await wake();
  abort.abort();
  expect(frames).toEqual([{ newest: 7 }, { newest: 9 }]);
});

test("the activity stream refuses a request that is not the owner's", async () => {
  const response = await streamActivity(new Request("http://factory.test/api/activity/stream"), { isAdmitted: async () => false, newest: async () => 0, hub: { onAny: () => () => {} } });
  expect(response.status).toBe(401);
});
