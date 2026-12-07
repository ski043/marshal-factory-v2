import type { IssueDelivery } from "@factory/github";
import { type IgnoreWhy, type SourceAdapter, type SourceEvent, taskOf } from "./events";

/** The label that files an issue with the factory. */
export const FACTORY_LABEL = "factory";

const ignore = (why: IgnoreWhy): SourceEvent => ({ kind: "ignore", why });

/** Only filing is read so far: removing the label, closing and comments are ignored until the factory can stop and answer from an issue. */
export const githubIssues: SourceAdapter<"github", IssueDelivery> = {
  source: "github",
  parse(d) {
    if (d.isPr) return ignore("pull_request");
    const user = d.kind === "comment" ? d.author : d.sender;
    if (user.bot) return ignore("bot");
    if (d.kind !== "label" || !d.added) return ignore("action");
    if (d.label !== FACTORY_LABEL) return ignore("other_label");
    const ref = { source: "github", repo: d.repo, number: d.number } as const;
    return { kind: "file", ref, repo: d.repo, task: taskOf(d.title, d.body), by: { source: "github", id: user.id, login: user.login } };
  },
};
