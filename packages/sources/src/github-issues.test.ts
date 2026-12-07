import { RepoFullName } from "@factory/core";
import { TASK_MAX } from "@factory/events";
import type { IssueDelivery } from "@factory/github";
import { expect, test } from "bun:test";
import type { IgnoreWhy } from "./events";
import { githubIssues } from "./github-issues";

const repo = RepoFullName.parse("acme/web");
const alice = { id: 101, login: "alice", bot: false };
const labeled = (over: Partial<Extract<IssueDelivery, { kind: "label" }>> = {}): IssueDelivery => ({
  kind: "label",
  added: true,
  label: "factory",
  repo,
  number: 42,
  title: "Fix the login bug",
  body: "The login page answers 500.",
  isPr: false,
  sender: alice,
  ...over,
});

test("the factory label on an issue files it in the issue's own repo, with the title and body as the task", () => {
  expect(githubIssues.parse(labeled())).toEqual({
    kind: "file",
    ref: { source: "github", repo, number: 42 },
    repo,
    task: "Fix the login bug\n\nThe login page answers 500.",
    by: { source: "github", id: 101, login: "alice" },
  });
  expect(githubIssues.parse(labeled({ body: "  " })), "an issue with no body is filed by its title").toMatchObject({ kind: "file", task: "Fix the login bug" });
});

test("a body past the task limit is clipped, not refused", () => {
  const filed = githubIssues.parse(labeled({ body: "x".repeat(TASK_MAX * 2) }));
  expect(filed.kind === "file" && filed.task.length).toBe(TASK_MAX);
});

test.each<[string, IssueDelivery, IgnoreWhy]>([
  ["a pull request", labeled({ isPr: true }), "pull_request"],
  ["another label", labeled({ label: "bug" }), "other_label"],
  ["a bot", labeled({ sender: { ...alice, bot: true } }), "bot"],
  ["the label removed", labeled({ added: false }), "action"],
  ["a closed issue", { kind: "closed", repo, number: 42, labels: ["factory"], isPr: false, sender: alice }, "action"],
  ["a comment", { kind: "comment", repo, number: 42, isPr: false, commentId: 9, body: "1", createdAt: "2026-12-01T10:00:00Z", author: { ...alice, association: "OWNER" } }, "action"],
])("%s files nothing", (_name, delivery, why) => {
  expect(githubIssues.parse(delivery)).toEqual({ kind: "ignore", why });
});
