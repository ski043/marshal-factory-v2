import type { RefOf } from "@factory/core";
import { z } from "zod";
import { type IgnoreWhy, type SourceAdapter, type SourceEvent, type UserOf, taskOf } from "../events";
import { isFactoryCommentId } from "./comment-id";
import { LinearCommentData, type LinearDelivery, LinearIssueData, type LinearPayload } from "./wire";

export const LINEAR_FACTORY_LABEL = "factory";

export const LINEAR_FAILED_LABEL = "factory-failed";

export const CLOSED_STATE_TYPES: ReadonlySet<string> = new Set(["completed", "canceled"]);

export const hasFactoryLabel = (labels: readonly { name: string }[]) => labels.some((l) => l.name.toLowerCase() === LINEAR_FACTORY_LABEL);

const ignore = (why: IgnoreWhy): SourceEvent => ({ kind: "ignore", why });

const LinearUserId = z.uuid();

export const linearUser = (person: { id: string; name: string }): UserOf<"linear"> => ({ source: "linear", id: person.id, name: person.name.trim().slice(0, 100) || "Linear user" });

function personOf(actor: LinearPayload["actor"]): UserOf<"linear"> | null {
  if (actor?.type !== "user" || !LinearUserId.safeParse(actor.id).success) return null;
  return linearUser(actor);
}

const changed = (payload: LinearPayload, field: string) => payload.updatedFrom != null && field in payload.updatedFrom;

const labelArrivedOrReopened = (payload: LinearPayload) => payload.action === "create" || changed(payload, "labelIds") || changed(payload, "stateId");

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
  if (state !== "unstarted" || !labelArrivedOrReopened(payload)) return ignore("other_label");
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
