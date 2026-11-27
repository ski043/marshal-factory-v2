import { gitHubApp } from "@factory/github";
import { FakeGitHub } from "@factory/testing";
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { WebhookSection, type WebhookView } from "../app/setup/github-app/webhook-section";
import { type HookState, readHookState } from "./hook-state";

const ORIGIN = "https://factory-web.onrender.com";
const HERE = `${ORIGIN}/api/github/webhook`;

async function stateOf(setup: (github: FakeGitHub) => void): Promise<HookState> {
  const github = new FakeGitHub();
  setup(github);
  return readHookState(gitHubApp({ appId: github.appId, privateKey: github.privateKey }, { fetch: github.fetch }), ORIGIN);
}

const hook = (url: string) => ({ url, content_type: "json", secret: "s", insecure_ssl: "0" });

test("the App's webhook reads as here, elsewhere, missing or unknown, and a failing read does not throw", async () => {
  expect(await stateOf((g) => (g.hookConfig = hook(HERE)))).toEqual({ kind: "here", url: HERE });
  expect(await stateOf((g) => (g.hookConfig = hook("https://old.example/hook")))).toEqual({ kind: "elsewhere", url: "https://old.example/hook" });
  expect(await stateOf(() => {})).toEqual({ kind: "missing" });
  expect(await stateOf((g) => g.hookFailures.push(503))).toEqual({ kind: "unknown", error: expect.stringContaining("503") });
});

test("the setup page shows the operator's first step only when the App has no webhook, and names a hook pointed elsewhere", () => {
  const view: WebhookView = { origin: ORIGIN, slug: "marshal-factory-x", secretStored: false, events: [], hook: { kind: "missing" }, deliveries: [] };
  const page = (h: HookState) => renderToStaticMarkup(WebhookSection({ ...view, hook: h }));
  expect(page({ kind: "missing" })).toContain(`data-hook="missing"`);
  expect(page({ kind: "missing" })).toContain(`set the Webhook URL to ${HERE}, tick Active`);
  expect(page({ kind: "here", url: HERE })).not.toContain("data-hook=");
  expect(page({ kind: "elsewhere", url: "https://old.example/hook" })).toContain("GitHub sends this App&#x27;s deliveries to <span class=\"break-all\">https://old.example/hook</span>");
  expect(page({ kind: "unknown", error: "GitHub GET /app/hook/config returned 503" })).toContain(`data-hook="unknown"`);
});
