import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { RetryJobState } from "../../jobs/actions";
import { EMPTY_VIEW, type JobView } from "../../live/timeline";
import { RetryFormView } from "./retry-form";

const PRESSED = crypto.randomUUID();
const failed: JobView = { ...EMPTY_VIEW, stage: "failed" };
const refused: JobView = { ...failed, retryRefused: { requestId: PRESSED, reason: "pr_not_owned", detail: "#12 has commits the factory did not push. Close it on GitHub, then press Retry again.", close: null } };

const render = (view: JobView, state: RetryJobState) =>
  renderToStaticMarkup(<RetryFormView job="dashboard:abc" view={view} state={state} pending={false} offer={true} action={() => {}} requestId={crypto.randomUUID()} />);
const retryButton = (html: string) => html.match(/<button[^>]*>(?:(?!<\/button>).)*Retry job<\/button>/)?.[0] ?? "";

describe("the Retry form", () => {
  test("a press refused in the same read it was recorded in frees Retry again", () => {
    const html = render(refused, { kind: "recorded", requestId: PRESSED });
    expect(retryButton(html)).not.toBe("");
    expect(retryButton(html)).not.toContain(' disabled=""');
  });

  test("a recorded press the feed has not answered yet keeps Retry waiting", () => {
    expect(retryButton(render(failed, { kind: "recorded", requestId: PRESSED }))).toContain(' disabled=""');
    expect(retryButton(render(refused, { kind: "recorded", requestId: crypto.randomUUID() })), "another press's refusal does not answer this one").toContain(' disabled=""');
  });
});
