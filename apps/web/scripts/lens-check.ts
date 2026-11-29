import { lensSlotOf } from "@factory/db";
import { lensResponse } from "../src/lens/route";
import { db, lens, reads } from "../src/services";

/**
 * The live check of the Lens route on factory-web: the route's own handler and services, with the owner check answered
 * yes, because a one-off job holds no session cookie. Usage: bun apps/web/scripts/lens-check.ts <job> [path]
 */
const [job, path = "LENS_PLANTED.txt"] = process.argv.slice(2);
if (!job) throw new Error("usage: lens-check.ts <job> [path]");

const deps = { isOwner: async () => true, slotOf: (id: Parameters<typeof lensSlotOf>[1], attempt?: Parameters<typeof lensSlotOf>[2]) => lensSlotOf(db().db, id, attempt), lens, reads: reads() };
const id = encodeURIComponent(job);
for (const [kind, query] of [
  ["diff", ""],
  ["tree", "?rev=work"],
  ["tree", "?rev=base"],
  ["file", `?path=${encodeURIComponent(path)}`],
  ["file", "?path=../../etc/passwd"],
] as const) {
  const started = performance.now();
  const response = await lensResponse(new Request(`http://factory-web/api/jobs/${id}/lens/${kind}${query}`), { id, kind }, deps);
  console.log(JSON.stringify({ kind, query, status: response.status, ms: Math.round(performance.now() - started), body: await response.json() }));
}
await db().end();
