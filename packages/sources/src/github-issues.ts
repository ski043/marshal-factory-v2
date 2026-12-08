import type { IssueDelivery } from "@factory/github";
import { type IgnoreWhy, type SourceAdapter, type SourceEvent, taskOf } from "./events";

/** The label that files an issue with the factory. */
export const FACTORY_LABEL = "factory";
/** The label the factory puts on an issue whose job failed. */
export const FAILED_LABEL = "factory-failed";

/** GitHub's own word on a commenter, free to read: anyone else's comment costs no task start. Repo write is checked later. */
const INSIDERS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

const ignore = (why: IgnoreWhy): SourceEvent => ({ kind: "ignore", why });

export const githubIssues: SourceAdapter<"github", IssueDelivery> = {
  source: "github",
  parse(d) {
    if (d.isPr) return ignore("pull_request");
    const user = d.kind === "comment" ? d.author : d.sender;
    if (user.bot) return ignore("bot");
    const ref = { source: "github", repo: d.repo, number: d.number } as const;
    const by = { source: "github", id: user.id, login: user.login } as const;
    switch (d.kind) {
      case "label":
        if (d.label !== FACTORY_LABEL) return ignore("other_label");
        return d.added ? { kind: "file", ref, repo: d.repo, task: taskOf(d.title, d.body), by } : { kind: "stop", ref, why: "unlabeled", by };
      case "closed":
        return { kind: "stop", ref, why: "closed", by };
      case "comment":
        if (!INSIDERS.has(d.author.association)) return ignore("outsider");
        return { kind: "answer", ref, replyId: String(d.commentId), body: d.body, at: d.createdAt, by };
    }
  },
};
