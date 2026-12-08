import type { RefOf } from "@factory/core";
import { z } from "zod";
import { type IgnoreWhy, type SourceAdapter, type SourceEvent, type UserOf, taskOf } from "../events";
import { isFactoryCommentId } from "./comment-id";
import { LinearCommentData, type LinearDelivery, LinearIssueData, type LinearPayload } from "./wire";

/** The label that files a Linear issue with the factory, matched by name in any letter case. */
export const LINEAR_FACTORY_LABEL = "factory";

/** The label a failed job adds, so the issue shows the failure while it keeps the factory label for a retry. */
export const LINEAR_FAILED_LABEL = "factory-failed";

/** Linear state types an issue counts as finished in. */
export const CLOSED_STATE_TYPES: ReadonlySet<string> = new Set(["completed", "canceled"]);

export const hasFactoryLabel = (labels: readonly { name: string }[]) => labels.some((l) => l.name.toLowerCase() === LINEAR_FACTORY_LABEL);

const ignore = (why: IgnoreWhy): SourceEvent => ({ kind: "ignore", why });

const LinearUserId = z.uuid();

/** A person, never an app or an integration, which Linear names in the actor's type. */
function personOf(actor: LinearPayload["actor"]): UserOf<"linear"> | null {
  if (actor?.type !== "user" || !LinearUserId.safeParse(actor.id).success) return null;
  return { source: "linear", id: actor.id, name: (actor.name.trim() || "Linear user").slice(0, 100) };
}

const changed = (payload: LinearPayload, field: string) => payload.updatedFrom != null && field in payload.updatedFrom;

function issueEvent(payload: LinearPayload): SourceEvent {
  const issue = LinearIssueData.safeParse(payload.data);
  if (!issue.success) return ignore("unrecognized");
  const ref: RefOf<"linear"> = { source: "linear", issue: issue.data.id };
  const by = personOf(payload.actor);
  if (payload.action === "remove") return { kind: "stop", ref, why: "closed", by };
  const state = issue.data.state?.type ?? null;
  if (state && CLOSED_STATE_TYPES.has(state) && changed(payload, "stateId")) return { kind: "stop", ref, why: "closed", by };
  const filed = hasFactoryLabel(issue.data.labels);
  if (!filed) return changed(payload, "labelIds") ? { kind: "stop", ref, why: "unlabeled", by } : ignore("other_label");
  // Any other edit of a filed issue says nothing new; only the label arriving or the issue moving back to unstarted files it.
  const fresh = payload.action === "create" || changed(payload, "labelIds") || changed(payload, "stateId");
  if (state !== "unstarted" || !fresh) return ignore("other_label");
  if (!by) return ignore("bot");
  return { kind: "file", ref, repo: null, task: taskOf(issue.data.title, issue.data.description ?? ""), by };
}

function commentEvent(payload: LinearPayload): SourceEvent {
  if (payload.action !== "create") return ignore("unrecognized");
  const comment = LinearCommentData.safeParse(payload.data);
  if (!comment.success || !comment.data.issueId) return ignore("unrecognized");
  const by = personOf(payload.actor);
  if (!by || comment.data.botActor || isFactoryCommentId(comment.data.id)) return ignore("bot");
  return { kind: "answer", ref: { source: "linear", issue: comment.data.issueId }, replyId: comment.data.id, body: comment.data.body, at: comment.data.createdAt, by };
}

/**
 * A label or state change can arrive as one delivery, so the issue as the payload shows it decides, and `updatedFrom` tells
 * a removal from an edit. A comment the factory wrote is dropped by its id, so the person whose API key the factory uses
 * still answers like anyone else.
 */
export const linearIssues: SourceAdapter<"linear", LinearDelivery> = {
  source: "linear",
  parse({ payload }) {
    switch (payload.type) {
      case "Issue":
        return issueEvent(payload);
      case "Comment":
        return commentEvent(payload);
      default:
        return ignore("not_issues");
    }
  },
};
