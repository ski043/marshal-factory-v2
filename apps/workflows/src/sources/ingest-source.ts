import { SourceEvent } from "@factory/sources";
import { ingest, type IngestDeps, type IngestOutcome } from "@factory/sources/link";
import { z } from "zod";

export const IngestSourceInput = z.strictObject({ delivery: z.string().min(1).max(100), event: SourceEvent });
export type IngestSourceInput = z.infer<typeof IngestSourceInput>;

export type IngestSourceDeps = IngestDeps & { log: NonNullable<IngestDeps["log"]> };

export async function ingestSource(deps: IngestSourceDeps, input: IngestSourceInput): Promise<IngestOutcome> {
  const outcome = await ingest(deps, input.event);
  deps.log("source event ingested", { delivery: input.delivery, ...outcome });
  return outcome;
}
