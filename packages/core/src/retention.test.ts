import { describe, expect, test } from "bun:test";
import { RETENTION_DEFAULT_DAYS, RETENTION_MAX_DAYS, retentionPolicy, type RetentionView, retentionStep } from "./retention";
import { STAGES } from "./stages";

const DAY = 24 * 3_600_000;
const now = new Date("2026-12-08T12:00:00Z");
const policy = { archiveAfterMs: 7 * DAY, pruneAfterMs: 90 * DAY };
const ago = (ms: number) => new Date(now.getTime() - ms);
const AWAKE = [{ from: ago(100 * DAY).getTime(), to: ago(100 * DAY - 3_600_000).getTime() }];
const finished = (over: Partial<RetentionView> = {}): RetentionView => ({ stage: "merged", stageAt: ago(7 * DAY), stageEventId: "merged:job#1", archivedAt: null, wakeAt: null, needsPerson: false, settledAwake: AWAKE, ...over });

describe("retentionStep", () => {
  test("a merged or failed job is archived once the grace has passed since its last move, naming that move", () => {
    expect(retentionStep(finished(), now, policy)).toEqual({ kind: "archive", moveId: "merged:job#1" });
    expect(retentionStep(finished({ stage: "failed", stageEventId: "turn_failed:x" }), now, policy)).toEqual({ kind: "archive", moveId: "turn_failed:x" });
    expect(retentionStep(finished({ stageAt: ago(7 * DAY - 1) }), now, policy), "one millisecond inside the grace").toEqual({ kind: "keep" });
  });

  test("a job in any other stage is never archived, however old", () => {
    for (const stage of STAGES.filter((s) => s !== "merged" && s !== "failed")) expect(retentionStep(finished({ stage, stageAt: ago(365 * DAY) }), now, policy), stage).toEqual({ kind: "keep" });
  });

  test("a job the reactor will wake again, or that waits for a person, is kept", () => {
    expect(retentionStep(finished({ wakeAt: new Date(now.getTime() + DAY) }), now, policy), "a PR watch or a kept sandbox").toEqual({ kind: "keep" });
    expect(retentionStep(finished({ wakeAt: ago(DAY) }), now, policy), "an overdue wake").toEqual({ kind: "keep" });
    expect(retentionStep(finished({ needsPerson: true }), now, policy)).toEqual({ kind: "keep" });
    const archived = finished({ archivedAt: ago(365 * DAY) });
    expect(retentionStep({ ...archived, wakeAt: now }, now, policy), "an archived job a late webhook woke").toEqual({ kind: "keep" });
    expect(retentionStep({ ...archived, needsPerson: true }, now, policy)).toEqual({ kind: "keep" });
  });

  test("an archived job is pruned once the retention has passed since its archive", () => {
    expect(retentionStep(finished({ archivedAt: ago(90 * DAY) }), now, policy), "the prune carries the windows that stand in for the clock facts").toEqual({ kind: "prune", awake: AWAKE });
    expect(retentionStep(finished({ archivedAt: ago(90 * DAY - 1) }), now, policy)).toEqual({ kind: "keep" });
  });

  test("an archived job whose sandbox clock is still open is kept, so its compute is never cut short", () => {
    expect(retentionStep(finished({ archivedAt: ago(365 * DAY), settledAwake: null }), now, policy)).toEqual({ kind: "keep" });
    expect(retentionStep(finished({ settledAwake: null }), now, policy), "archiving deletes nothing, so it goes ahead").toEqual({ kind: "archive", moveId: "merged:job#1" });
  });
});

describe("retentionPolicy", () => {
  test("unset or empty settings fall back to 7 and 90 days", () => {
    expect(retentionPolicy({})).toEqual({ archiveAfterMs: RETENTION_DEFAULT_DAYS.archiveAfterDays * DAY, pruneAfterMs: RETENTION_DEFAULT_DAYS.retentionDays * DAY });
    expect(retentionPolicy({ FACTORY_ARCHIVE_AFTER_DAYS: "", FACTORY_RETENTION_DAYS: "" })).toEqual(policy);
  });

  test("whole days from one to ten years are read", () => {
    expect(retentionPolicy({ FACTORY_ARCHIVE_AFTER_DAYS: "1", FACTORY_RETENTION_DAYS: "30" })).toEqual({ archiveAfterMs: DAY, pruneAfterMs: 30 * DAY });
    const longest = retentionPolicy({ FACTORY_ARCHIVE_AFTER_DAYS: `${RETENTION_MAX_DAYS}`, FACTORY_RETENTION_DAYS: `${RETENTION_MAX_DAYS}` });
    expect(new Date(Date.now() - longest.archiveAfterMs - longest.pruneAfterMs).toISOString(), "the longest windows still name a date the candidate query can print").toMatch(/^\d{4}-/);
  });

  test("anything else is refused at startup, so a typo never prunes early and a huge value never breaks every run", () => {
    for (const bad of ["0", "-3", "1.5", "ninety", " ", `${RETENTION_MAX_DAYS + 1}`, "9007199254740993", "100000000"]) {
      expect(() => retentionPolicy({ FACTORY_RETENTION_DAYS: bad }), bad).toThrow(/FACTORY_RETENTION_DAYS must be a whole number of days from 1 to 3650/);
      expect(() => retentionPolicy({ FACTORY_ARCHIVE_AFTER_DAYS: bad }), bad).toThrow(/FACTORY_ARCHIVE_AFTER_DAYS/);
    }
  });
});
