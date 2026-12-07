import { pollTick } from "@factory/core";
import { ingest, type IngestOutcome, pollTargets } from "@factory/sources/link";
import { z } from "zod";
import type { IngestSourceDeps } from "./ingest-source";

export const PollSourcesInput = z.strictObject({ at: z.iso.datetime({ offset: true }) });
export type PollSourcesInput = z.infer<typeof PollSourcesInput>;

export interface PollSummary {
  outcomes: Partial<Record<IngestOutcome["kind"], number>>;
  failed: number;
}

/** Applies the events a missed webhook left behind. One event that fails is logged and the rest still apply. */
export async function pollSources(deps: IngestSourceDeps, input: PollSourcesInput): Promise<PollSummary> {
  const tick = pollTick(new Date(input.at));
  const summary: PollSummary = { outcomes: {}, failed: 0 };
  for (const link of Object.values(deps.links)) {
    if (!link?.scan) continue;
    for await (const event of link.scan(await pollTargets(deps.db, link.source), { tick, log: deps.log })) {
      const ref = event.kind === "ignore" ? null : event.ref;
      try {
        const outcome = await ingest(deps, event);
        summary.outcomes[outcome.kind] = (summary.outcomes[outcome.kind] ?? 0) + 1;
        if (outcome.kind !== "dropped") deps.log("poll applied a missed event", { event: event.kind, ref, ...outcome });
      } catch (error) {
        summary.failed++;
        deps.log("poll event failed", { event: event.kind, ref, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  deps.log("poll tick", { at: input.at, tick, ...summary });
  return summary;
}
