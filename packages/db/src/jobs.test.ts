import { expect, test } from "bun:test";
import { JobDraft } from "./jobs";

test("a task with no text is refused, so a job's title is never blank", () => {
  const draft = { source: "dashboard", externalId: "x", repo: "ski043/marshal-factory-demo", claimedBy: "test" } as const;
  expect(JobDraft.safeParse({ ...draft, task: " \n\t " }).error?.issues[0]?.message).toBe("a task needs text");
  expect(JobDraft.safeParse({ ...draft, task: "\n Fix it" }).success).toBe(true);
});
