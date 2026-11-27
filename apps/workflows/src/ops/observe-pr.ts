import { fingerprintOf, READ_GRANTS, RepoFullName, snapshotOf } from "@factory/core";
import { type AppCredentials, type Fetch, gitHubApp, GrantMissing, prReader } from "@factory/github";
import { z } from "zod";
import { observePr } from "../job/observe";

export const ObservePrInput = z.strictObject({ repo: RepoFullName, number: z.number().int().positive() });
export type ObservePrInput = z.infer<typeof ObservePrInput>;

export async function observePrOps(credentials: AppCredentials, input: ObservePrInput, fetchFn: Fetch = fetch) {
  const reader = prReader(credentials, fetchFn);
  const observation = await observePr(reader, input.repo, input.number, { seenAt: undefined, now: () => new Date() });
  const reads = reader.reads();
  const app = gitHubApp(credentials, { fetch: fetchFn });
  const grants = Object.fromEntries(
    await Promise.all(
      READ_GRANTS.map(async (grant) => {
        try {
          const { token } = await app.token(input.repo, grant);
          await app.revoke(token);
          return [grant, { minted: true }] as const;
        } catch (error) {
          if (error instanceof GrantMissing) return [grant, { minted: false, needs: error.needs, detail: error.detail }] as const;
          return [grant, { minted: false, error: error instanceof Error ? error.message : String(error) }] as const;
        }
      }),
    ),
  );
  return { observation, fingerprint: fingerprintOf(snapshotOf(observation)), grants, app: await app.config(), reads };
}
