import type { RepoFullName } from "@factory/core";
import { z } from "zod";
import { upsertComment } from "./comments";
import type { GrantCall } from "./merge";

export type CloseAnswer = { kind: "closed"; commentId: number } | { kind: "already_closed" } | { kind: "already_merged" } | { kind: "head_moved"; headSha: string };

export interface CloseHooks {
  afterComment?: () => void | Promise<void>;
}

const Closed = z.object({ state: z.enum(["open", "closed"]), merged: z.boolean() });

/**
 * GitHub's PATCH /pulls/{n} takes no sha pin, so a push between `read` and the PATCH still closes the PR. GitHub keeps
 * its branch and the PR can be reopened.
 */
export async function closePull(
  call: GrantCall,
  repo: RepoFullName,
  pr: { number: number; headSha: string },
  read: { state: "open" | "closed" | "merged"; headSha: string },
  comment: { marker: string; body: string },
  botLogin: string,
  hooks: CloseHooks = {},
): Promise<CloseAnswer> {
  if (read.state === "merged") return { kind: "already_merged" };
  if (read.state === "closed") return { kind: "already_closed" };
  if (read.headSha !== pr.headSha) return { kind: "head_moved", headSha: read.headSha };
  const { commentId } = await upsertComment(call, repo, pr.number, comment.marker, comment.body, botLogin);
  await hooks.afterComment?.();
  const closed = await call(repo, "comment", { method: "PATCH", path: `/pulls/${pr.number}`, body: { state: "closed" } }, Closed);
  if (closed.merged) return { kind: "already_merged" };
  return { kind: "closed", commentId };
}
