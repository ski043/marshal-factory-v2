import { describe, expect, test } from "bun:test";
import { AttemptNumber, JobId, jobId, RepoFullName, sourceOf } from "./ids";

describe("JobId", () => {
  test.each(["linear:FAC-12", "github:acme/web#42", "slack:C123/1700000000.000100", "dashboard:job_01HX"])("accepts %p", (id) => {
    expect(JobId.safeParse(id).success).toBe(true);
  });

  test.each(["FAC-12", "jira:FAC-12", "linear:", "linear:has space", `linear:${"x".repeat(201)}`, ":FAC-1"])("refuses %p", (id) => {
    expect(JobId.safeParse(id).success).toBe(false);
  });

  test("builds from a source and an external id, and reads the source back", () => {
    const id = jobId("github", "acme/web#42");
    expect(id).toBe(JobId.parse("github:acme/web#42"));
    expect(sourceOf(id)).toBe("github");
    expect(() => jobId("linear", "two words")).toThrow();
  });
});

test("RepoFullName is owner/name", () => {
  expect(RepoFullName.safeParse("acme/web.app").success).toBe(true);
  for (const bad of ["acme", "acme/web/extra", "acme/", "a b/c"]) expect(RepoFullName.safeParse(bad).success, bad).toBe(false);
});

test("AttemptNumber is a positive integer", () => {
  expect(AttemptNumber.safeParse(1).success).toBe(true);
  for (const bad of [0, -1, 1.5]) expect(AttemptNumber.safeParse(bad).success, String(bad)).toBe(false);
});
