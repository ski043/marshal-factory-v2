import { FakeSlack } from "@factory/testing";
import { expect, test } from "bun:test";
import { SlackApiError, slackApi, SlackRateLimited } from "./api";

const slack = new FakeSlack();

test("a short Retry-After is waited out and the call goes through", async () => {
  slack.rateLimit("auth.test", 2);
  const slept: number[] = [];
  const api = slackApi({ token: slack.botToken, fetch: slack.fetch, sleep: async (ms) => void slept.push(ms) });
  expect(await api.authTest()).toEqual({ teamId: slack.team.id, teamName: slack.team.name, botUserId: slack.botUserId });
  expect(slept).toEqual([2_000]);
});

test("a long Retry-After pauses the client: later calls throw without reaching Slack until it passes", async () => {
  let now = 1_000_000;
  slack.rateLimit("auth.test", 60);
  const api = slackApi({ token: slack.botToken, fetch: slack.fetch, now: () => now, sleep: async () => {} });
  await expect(api.authTest()).rejects.toBeInstanceOf(SlackRateLimited);
  const calls = slack.calls.length;
  await expect(api.authTest()).rejects.toBeInstanceOf(SlackRateLimited);
  expect(slack.calls.length).toBe(calls);
  now += 61_000;
  expect((await api.authTest()).teamId).toBe(slack.team.id);
});

test("an error names the method and Slack's code, never the token", async () => {
  const api = slackApi({ token: "xoxb-wrong-0000000000", fetch: slack.fetch });
  const error = await api.authTest().catch((e: unknown) => e);
  expect(error).toBeInstanceOf(SlackApiError);
  expect(String(error)).toBe("Error: Slack auth.test failed: invalid_auth");
});
