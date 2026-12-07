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

const comment = (over: Partial<Extract<IssueDelivery, { kind: "comment" }>> = {}): IssueDelivery => ({
  kind: "comment",
  repo,
  number: 42,
  isPr: false,
  commentId: 9001,
  body: "2",
  createdAt: "2026-12-01T10:00:00Z",
  author: { ...alice, association: "COLLABORATOR" },
  ...over,
});

const ref = { source: "github", repo, number: 42 } as const;
const by = { source: "github", id: 101, login: "alice" } as const;

test("removing the factory label or closing the issue stops its job, as the person who did it", () => {
  expect(githubIssues.parse(labeled({ added: false }))).toEqual({ kind: "stop", ref, why: "unlabeled", by });
  expect(githubIssues.parse({ kind: "closed", repo, number: 42, labels: [], isPr: false, sender: alice })).toEqual({ kind: "stop", ref, why: "closed", by });
});

test.each(["OWNER", "MEMBER", "COLLABORATOR"])("a new comment by an %s is an answer, keyed by the comment id", (association) => {
  expect(githubIssues.parse(comment({ author: { ...alice, association } }))).toEqual({ kind: "answer", ref, replyId: "9001", body: "2", at: "2026-12-01T10:00:00Z", by });
});

test.each<[string, IssueDelivery, IgnoreWhy]>([
  ["a pull request", labeled({ isPr: true }), "pull_request"],
  ["another label", labeled({ label: "bug" }), "other_label"],
  ["another label removed", labeled({ label: "bug", added: false }), "other_label"],
  ["a bot", labeled({ sender: { ...alice, bot: true } }), "bot"],
  ["a closed pull request", { kind: "closed", repo, number: 42, labels: ["factory"], isPr: true, sender: alice }, "pull_request"],
  ["a comment on a pull request", comment({ isPr: true }), "pull_request"],
  ["a bot's comment, such as the factory's own note", comment({ author: { ...alice, bot: true, association: "NONE" } }), "bot"],
  ["a comment by someone outside the repo", comment({ author: { ...alice, association: "CONTRIBUTOR" } }), "outsider"],
])("%s does nothing", (_name, delivery, why) => {
  expect(githubIssues.parse(delivery)).toEqual({ kind: "ignore", why });
});
