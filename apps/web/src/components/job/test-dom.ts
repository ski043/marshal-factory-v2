import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach } from "bun:test";

export interface CountedFetch {
  urls: string[];
}

/** A DOM for the calling test file, registered before it imports @testing-library/react, and a fetch that records every lens read. */
export function lensDom(answer: (url: URL) => unknown): CountedFetch {
  const counted: CountedFetch = { urls: [] };
  const realFetch = globalThis.fetch;
  GlobalRegistrator.register({ url: "http://factory.test/jobs/x" });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input.toString(), "http://factory.test");
      counted.urls.push(`${url.pathname}${url.search}`);
      const body = answer(url);
      return body instanceof Response ? body : Response.json(body);
    },
    { preconnect: () => {} },
  );
  afterEach(async () => {
    (await import("@testing-library/react")).cleanup();
    counted.urls.length = 0;
  });
  afterAll(async () => {
    await GlobalRegistrator.unregister();
    globalThis.fetch = realFetch;
  });
  return counted;
}
