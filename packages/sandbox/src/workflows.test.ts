import { afterEach, expect, test } from "bun:test";
import { localWorkflowsRequested, renderTasks, webServiceUrl } from "./workflows";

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

const webService = (name: string, url: string) => ({ cursor: name, service: { name, type: "web_service", serviceDetails: { url } } });

const servicesApi = (body: unknown) => {
  const urls: string[] = [];
  const fetchFn = (async (input: Request | string | URL) => {
    urls.push(String(input));
    return Response.json(body);
  }) as typeof fetch;
  return { urls, fetchFn };
};

test("an explicit FACTORY_PUBLIC_URL wins without a call to Render", async () => {
  const api = servicesApi([]);
  expect(await webServiceUrl("api-key", { FACTORY_PUBLIC_URL: "https://factory.example" }, api.fetchFn)).toBe("https://factory.example");
  expect(api.urls).toEqual([]);
});

test("the public URL is the one web service named factory-web", async () => {
  const api = servicesApi([webService("factory-web", "https://factory-web-a78w.onrender.com")]);
  expect(await webServiceUrl("api-key", {}, api.fetchFn)).toBe("https://factory-web-a78w.onrender.com");
  expect(new URL(api.urls[0] ?? "").searchParams.get("name")).toBe("factory-web");
});

test("FACTORY_WEB_NAME names a renamed web service", async () => {
  const api = servicesApi([webService("my-web", "https://my-web.onrender.com")]);
  expect(await webServiceUrl("api-key", { FACTORY_WEB_NAME: "my-web" }, api.fetchFn)).toBe("https://my-web.onrender.com");
});

test.each([
  ["no", []],
  ["two", [webService("factory-web", "https://a.onrender.com"), webService("factory-web", "https://b.onrender.com")]],
])("%p matching web services ask for FACTORY_PUBLIC_URL", async (_, body) => {
  await expect(webServiceUrl("api-key", {}, servicesApi(body).fetchFn)).rejects.toThrow("set FACTORY_PUBLIC_URL");
});
