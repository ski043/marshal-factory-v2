import { externalIdOf } from "@factory/core";
import type { SourceEvent } from "@factory/sources";

const VERDICTS = {
  file: { admitted: "filing", refused: "already filed" },
  stop: { admitted: "stopping", refused: "no running job for" },
  answer: { admitted: "answering", refused: "no open question on" },
} as const satisfies Record<Exclude<SourceEvent["kind"], "ignore">, { admitted: string; refused: string }>;

export function verdictOf(event: SourceEvent, admitted: boolean): string {
  if (event.kind === "ignore") return `ignored: ${event.why.replaceAll("_", " ")}`;
  return `${VERDICTS[event.kind][admitted ? "admitted" : "refused"]} ${externalIdOf(event.ref)}`;
}
