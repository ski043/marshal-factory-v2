import { afterEach, expect, test } from "bun:test";
import { renderTasks } from "./workflows";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.RENDER_USE_LOCAL_DEV;
});

test("task starts go to the Render API even when RENDER_USE_LOCAL_DEV is set", async () => {
  process.env.RENDER_USE_LOCAL_DEV = "true";
  const hosts: string[] = [];
  globalThis.fetch = (async (input: Request | string | URL) => {
    hosts.push(new URL(input instanceof Request ? input.url : input).host);
    return Response.json({ id: "trn-1", taskRunId: "trn-1", status: "pending" });
  }) as typeof fetch;

  expect(await renderTasks("api-key", "factory-workflows-abc").start("runTurn", [], "key-1")).toEqual({ runId: "trn-1" });
  expect(hosts).toEqual(["api.render.com"]);
});
