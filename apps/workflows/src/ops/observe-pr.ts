import { fingerprintOf, READ_GRANTS, RepoFullName, snapshotOf } from "@factory/core";
import { type Fetch, type GitHubApp, GrantMissing, prReader } from "@factory/github";
import { z } from "zod";
import { observePr } from "../job/observe";

export const ObservePrInput = z.strictObject({ repo: RepoFullName, number: z.number().int().positive() });
export type ObservePrInput = z.infer<typeof ObservePrInput>;

/**
 * The reactor's read of one PR, for the root on Render: the observation, how each read grant mints, the App's own
 * permissions, and the GET count. Reads only. The grace for "no CI" counts from this read, as for a head never seen.
 */
export async function observePrOps(app: GitHubApp, input: ObservePrInput, fetchFn: Fetch = fetch) {
  const reader = prReader(app, fetchFn);
  const observation = await observePr(reader, input.repo, input.number, { previous: null, seenAt: undefined, now: () => new Date() });
  const reads = reader.reads();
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
