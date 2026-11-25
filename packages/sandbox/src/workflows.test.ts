import { afterEach, expect, test } from "bun:test";
import { localWorkflowsRequested, renderTasks } from "./workflows";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.RENDER_USE_LOCAL_DEV;
});

const hostsOfTaskStart = async (options?: { localDev?: boolean }) => {
  const hosts: string[] = [];
  globalThis.fetch = (async (input: Request | string | URL) => {
    hosts.push(new URL(input instanceof Request ? input.url : input).host);
    return Response.json({ id: "trn-1", taskRunId: "trn-1", status: "pending" });
  }) as typeof fetch;
  expect(await renderTasks("api-key", "factory-workflows-abc", options).start("runTurn", [], "key-1")).toEqual({ runId: "trn-1" });
  return hosts;
};

test("task starts go to the Render API even when RENDER_USE_LOCAL_DEV is set", async () => {
  process.env.RENDER_USE_LOCAL_DEV = "true";
  expect(await hostsOfTaskStart()).toEqual(["api.render.com"]);
});

test("a caller that asks for the local workflow server gets it", async () => {
  expect(await hostsOfTaskStart({ localDev: true })).toEqual(["localhost:8120"]);
});

test.each([
  [{ RENDER_USE_LOCAL_DEV: "true" }, true],
  [{ RENDER_USE_LOCAL_DEV: "true", RENDER: "true" }, false],
  [{}, false],
])("the dashboard routes locally for %p: %p", (env, expected) => {
  expect(localWorkflowsRequested(env)).toBe(expected);
});
