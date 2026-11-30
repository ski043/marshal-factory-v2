import { ACTION_REFUSALS, MAX_ATTEMPTS } from "@factory/core";
import { describe, expect, test } from "bun:test";
import { NO_TEXT, retryJobMessage, retryRefusedText } from "./refusals";

describe("refusal text", () => {
  test("retryJob maps each refusal to a message, and a refused intent reads as the disabled control does", () => {
    expect(retryJobMessage({ refusal: "stale_attempt", attempt: 2 })).toBe("Attempt 2 has already started. The page shows it now.");
    expect(retryJobMessage({ refusal: "not_failed", stage: "pr" })).toBe(NO_TEXT.not_failed);
    expect(retryJobMessage({ refusal: "too_many_attempts" })).toBe(NO_TEXT.too_many_attempts);
    expect(retryJobMessage({ refusal: "retry_open", note: "Use the v2 API." })).toBe(`${NO_TEXT.retry_open} The first request's note: “Use the v2 API.”`);
    expect(retryJobMessage({ refusal: "retry_open", note: null })).toBe(NO_TEXT.retry_open);
    expect(retryJobMessage({ refusal: "role" })).toBe(NO_TEXT.role);
    expect(retryJobMessage({ refusal: "job_unknown" })).toBe("This job does not exist.");
    expect(NO_TEXT.too_many_attempts).toContain(String(MAX_ATTEMPTS));
  });

  test("every refusal jobActions can return has its own text", () => {
    const texts = ACTION_REFUSALS.map((no) => NO_TEXT[no]);
    expect(texts.every((t) => t.length > 0)).toBe(true);
    expect(new Set(texts).size).toBe(ACTION_REFUSALS.length);
  });

  test("a refused retry names GitHub's message and the next step", () => {
    const pr = { number: 12, url: "https://github.com/acme/web/pull/12" };
    expect(retryRefusedText({ reason: "close_refused", detail: "Pull request is locked" }, pr)).toBe("GitHub would not close PR #12: Pull request is locked. Close PR #12 on GitHub, then press Retry again.");
    expect(retryRefusedText({ reason: "close_failed", detail: "502 Bad Gateway" }, pr)).toBe("Closing PR #12 kept failing: 502 Bad Gateway. Close PR #12 on GitHub, then press Retry again.");
    const notOwned = "#174 has commits the factory did not push (head c0a34ec). Close it on GitHub, then press Retry again.";
    expect(retryRefusedText({ reason: "pr_not_owned", detail: notOwned }, pr), "decideRetry's sentence already names the next step").toBe(notOwned);
    expect(retryRefusedText({ reason: "close_refused", detail: "Pull request is locked." }, pr)).toBe("GitHub would not close PR #12: Pull request is locked. Close PR #12 on GitHub, then press Retry again.");
    expect(retryRefusedText({ reason: "close_refused", detail: "Not Found" }, null)).toBe("GitHub would not close the PR: Not Found. Close the PR on GitHub, then press Retry again.");
  });
});
