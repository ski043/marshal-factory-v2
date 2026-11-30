import { principalOf } from "@factory/core";
import { lensSlotOf } from "@factory/db";
import { lensResponse } from "../src/lens/route";
import { db, lens, reads } from "../src/services";

const [job, path = "LENS_PLANTED.txt"] = process.argv.slice(2);
if (!job) throw new Error("usage: lens-check.ts <job> [path]");

const ownerCheckSkipped = async () => principalOf({ id: "lens-check", githubLogin: "lens-check" }, "owner");
const deps = { principal: ownerCheckSkipped, slotOf: (id: Parameters<typeof lensSlotOf>[1], attempt?: Parameters<typeof lensSlotOf>[2]) => lensSlotOf(db().db, id, attempt), lens, reads: reads() };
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
