import { z } from "zod";

export const SLACK_API_URL = "https://slack.com/api/";

export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    readonly code: string,
  ) {
    super(`Slack ${method} failed: ${code}`);
  }
}

export class SlackRateLimited extends Error {
  constructor(readonly until: number) {
    super(`Slack is rate limiting the factory until ${new Date(until).toISOString()}`);
  }
}

export type SlackFetch = (url: URL, init: RequestInit) => Promise<Response>;

export interface SlackApiOptions {
  token: string;
  fetch?: SlackFetch;
  maxWaitMs?: number;
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const AuthTest = z.object({ team_id: z.string().min(1), team: z.string().default(""), user_id: z.string().min(1) });

export function slackApi({ token, fetch: send = fetch, maxWaitMs = 10_000, retries = 2, sleep = wait, now = Date.now }: SlackApiOptions) {
  let chain: Promise<unknown> = Promise.resolve();
  let pausedUntil = 0;

  async function once(method: string, params: Record<string, string>): Promise<Record<string, unknown>> {
    for (let attempt = 0; ; attempt++) {
      if (now() < pausedUntil) throw new SlackRateLimited(pausedUntil);
      const response = await send(new URL(method, SLACK_API_URL), {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status === 429) {
        const seconds = Number(response.headers.get("retry-after"));
        const waitMs = (Number.isFinite(seconds) && seconds > 0 ? seconds : 30) * 1_000;
        if (waitMs > maxWaitMs || attempt >= retries) {
          pausedUntil = now() + waitMs;
          throw new SlackRateLimited(pausedUntil);
        }
        await sleep(waitMs);
        continue;
      }
      if (!response.ok) throw new SlackApiError(method, `http_${response.status}`);
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (body.ok !== true) throw new SlackApiError(method, typeof body.error === "string" ? body.error : "unknown_error");
      return body;
    }
  }

  function call(method: string, params: Record<string, string>) {
    const result = chain.then(() => once(method, params));
    chain = result.catch(() => undefined);
    return result;
  }

  return {
    call,
    async authTest() {
      const body = AuthTest.parse(await call("auth.test", {}));
      return { teamId: body.team_id, teamName: body.team, botUserId: body.user_id };
    },
  };
}

export type SlackApi = ReturnType<typeof slackApi>;
