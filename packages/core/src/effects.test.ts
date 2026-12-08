import { describe, expect, test } from "bun:test";
import { EffectResult, noteEffectId, SourceNote } from "./effects";
import { AttemptNumber, JobId } from "./ids";

describe("source note effects", () => {
  test("a recorded GitHub comment id still parses, and a Linear comment's UUID parses too", () => {
    expect(EffectResult.parse({ kind: "commented", commentId: 4242, action: "created" })).toEqual({ kind: "commented", commentId: 4242, action: "created" });
    const uuid = "5f0c2e7a-1b3d-4c8e-9a6f-2d4b8e1c3a70";
    expect(EffectResult.parse({ kind: "commented", commentId: uuid, action: "edited" })).toEqual({ kind: "commented", commentId: uuid, action: "edited" });
    expect(EffectResult.safeParse({ kind: "commented", commentId: 0, action: "created" }).success).toBe(false);
    expect(EffectResult.safeParse({ kind: "commented", commentId: "", action: "created" }).success).toBe(false);
  });

  test("a stage note is keyed by its attempt and stage", () => {
    const job = JobId.parse("linear:2b9c6c3e-4f1a-4b8e-9d2c-7a1e5f3b8c10");
    const note = SourceNote.parse({ kind: "stage", attempt: 2, stage: "pr", pr: { number: 7, url: "https://github.com/acme/web/pull/7" } });
    expect<string>(noteEffectId(job, note)).toBe(`note:${job}:stage:2:pr`);
    expect<string>(noteEffectId(job, { kind: "stage", attempt: AttemptNumber.parse(2), stage: "running", pr: null })).toBe(`note:${job}:stage:2:running`);
    expect(SourceNote.safeParse({ kind: "stage", attempt: 1, stage: "waiting", pr: null }).success, "only running, pr and merged are stages a thread hears of").toBe(false);
  });
});
