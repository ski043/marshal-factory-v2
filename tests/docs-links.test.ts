import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const PHASE_2 = readFileSync(new URL("../docs/phase-2-contract.md", import.meta.url), "utf8").split("\n");
const PHASE_3 = readFileSync(new URL("../docs/phase-3-contract.md", import.meta.url), "utf8");

/** The Phase 2 text each changed line of Phase 3's Invariants names. `null` names a code constant that has no line in the Phase 2 contract. */
const ANCHORS: Record<string, string | null> = {
  "Invariant 6": "**`recordIntent` is the only writer of human intents**",
  "Invariant 10": "**Workflow tasks are the only outside writer.**",
  "§3.4": "A stop is one intent per job, key `control-stop:<job>`",
  "§3.4's last row": "a stopped job's sandbox is not kept",
  "Operator decision 8": "$60 of loop spend per job",
  "§1": "`reclaim` retires. A new attempt (Retry job) is out of scope.",
  "§6.4": "`decideEffects` skips every merge effect of an attempt that already has `merge.recorded`",
  "`TURN_KINDS`": null,
  "`by`": "`approveMerge` records `merge.approved { head_sha, by, request_id }`",
};
const EXTRA_ANCHORS = ["jobSpendUsd: 60,"];

function changedLines(): string[] {
  const invariants = PHASE_3.slice(PHASE_3.indexOf("## Invariants"), PHASE_3.indexOf("\nNew:\n"));
  return [...invariants.matchAll(/^- \*\*(.+?)\*\*/gm)].map((match) => match[1]!);
}

describe("Phase 2 lines that Phase 3 changes", () => {
  test("every changed line named in Phase 3's Invariants has an anchor here", () => {
    expect(changedLines()).toEqual(Object.keys(ANCHORS));
  });

  test.each([...Object.values(ANCHORS).filter((anchor) => anchor !== null), ...EXTRA_ANCHORS])("the Phase 2 line %p carries a pointer to the Phase 3 contract", (anchor) => {
    const at = PHASE_2.findIndex((line) => line.includes(anchor));
    expect(at, `the Phase 2 contract still holds ${anchor}`).toBeGreaterThanOrEqual(0);
    expect(PHASE_2[at], "the pointer is on the changed line").toContain("phase-3-contract.md#invariants");
  });
});
