import { JobId, RepoFullName } from "@factory/core";
import { describe, expect, test } from "bun:test";
import { jobsViewOf, spendViewOf } from "./list-query";

const now = new Date("2026-12-08T15:30:00Z");

describe("jobsViewOf", () => {
  test("no query lists every job of all time", () => {
    const view = jobsViewOf({}, now);
    expect(view.filter).toEqual({ group: null, repo: null, harness: null, model: null, source: null, activity: null });
    expect(view).toMatchObject({ after: null, choice: "all" });
    expect(view.readParams.toString()).toBe("");
  });

  test("each filter reads from its parameter, and the default model is its own filter", () => {
    const view = jobsViewOf({ stage: "waiting", repo: "acme/web", harness: "codex", model: "default", source: "github", period: "7d" }, now);
    expect(view.filter).toEqual({ group: "waiting", repo: RepoFullName.parse("acme/web"), harness: "codex", model: { kind: "default" }, source: "github", activity: { from: new Date("2026-12-01T15:30:00Z"), to: now } });
    expect(jobsViewOf({ model: "gpt-6.2-sol" }, now).filter.model).toEqual({ kind: "named", model: "gpt-6.2-sol" });
    expect(view.readParams.toString()).toBe("stage=waiting&repo=acme%2Fweb&harness=codex&model=default&source=github&period=7d");
  });

  test("an unreadable value reads as unset instead of failing the page", () => {
    const view = jobsViewOf({ stage: "sleeping", repo: "not a repo", harness: ["codex", "grok"], source: "", after: "garbage", period: "fortnight" }, now);
    expect(view.filter).toMatchObject({ group: null, repo: null, harness: "codex", source: null, activity: null });
    expect(view.after).toBeNull();
  });

  test("a custom range covers both whole days in either order, and a half range falls back", () => {
    expect(jobsViewOf({ period: "custom", from: "2026-12-05", to: "2026-12-01" }, now)).toMatchObject({ choice: "custom", filter: { activity: { from: new Date("2026-12-01T00:00:00Z"), to: new Date("2026-12-06T00:00:00Z") } } });
    expect(jobsViewOf({ period: "custom", from: "2026-12-05" }, now)).toMatchObject({ choice: "all", filter: { activity: null } });
  });

  test("a page cursor names the claim's microsecond and the job", () => {
    expect(jobsViewOf({ after: "1796730273651123.github:acme/web#42" }, now).after).toEqual({ claimedUs: "1796730273651123", id: JobId.parse("github:acme/web#42") });
  });
});

describe("spendViewOf", () => {
  test("the spend page opens on the last 30 days", () => {
    expect(spendViewOf({}, now)).toMatchObject({ choice: "30d", period: { from: new Date("2026-11-08T15:30:00Z"), to: now } });
  });

  test("this month and a custom range", () => {
    expect(spendViewOf({ period: "month" }, now).period).toEqual({ from: new Date("2026-12-01T00:00:00Z"), to: now });
    expect(spendViewOf({ period: "custom", from: "2026-11-01", to: "2026-11-30" }, now)).toMatchObject({ choice: "custom", period: { from: new Date("2026-11-01T00:00:00Z"), to: new Date("2026-12-01T00:00:00Z") }, from: "2026-11-01", to: "2026-11-30" });
  });
});
