import { describe, expect, test } from "bun:test";
import { JobId, RepoFullName } from "./ids";
import { externalIdOf, jobIdOf, type SourceRef, sourceRefOf } from "./source-ref";

describe("source refs", () => {
  const ref: SourceRef = { source: "github", repo: RepoFullName.parse("acme/web.app"), number: 42 };

  test("a GitHub issue is the job github:<owner>/<name>#<number>, and the job id reads back to the same issue", () => {
    expect(externalIdOf(ref)).toBe("acme/web.app#42");
    expect(jobIdOf(ref)).toBe(JobId.parse("github:acme/web.app#42"));
    expect(sourceRefOf(jobIdOf(ref))).toEqual(ref);
  });

  test("a Linear issue is the job linear:<issue uuid>, and the job id reads back to the same issue", () => {
    const linear: SourceRef = { source: "linear", issue: "2b9c6c3e-4f1a-4b8e-9d2c-7a1e5f3b8c10" };
    expect(externalIdOf(linear)).toBe("2b9c6c3e-4f1a-4b8e-9d2c-7a1e5f3b8c10");
    expect(jobIdOf(linear)).toBe(JobId.parse("linear:2b9c6c3e-4f1a-4b8e-9d2c-7a1e5f3b8c10"));
    expect(sourceRefOf(jobIdOf(linear))).toEqual(linear);
  });

  test("a Slack job has no thread to read back", () => {
    expect(sourceRefOf(JobId.parse("slack:C123/1700000000.000100"))).toBeNull();
    expect(sourceRefOf(JobId.parse("linear:not-a-uuid"))).toBeNull();
  });

  test("a job with no source thread has no ref", () => {
    for (const id of ["dashboard:0f8c1e2a-1b2c-4d3e-8f90-123456789abc", "linear:FAC-12", "github:acme/web", "github:acme/web#0", "github:acme/web#x", "github:acme#42"]) {
      expect(sourceRefOf(JobId.parse(id))).toBeNull();
    }
  });
});
