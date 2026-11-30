import type { RepoFullName } from "@factory/core";
import { z } from "zod";
import { upsertComment } from "./comments";
import type { GrantCall } from "./merge";

export type CloseAnswer = { kind: "closed"; commentId: number } | { kind: "already_closed" } | { kind: "already_merged" } | { kind: "head_moved"; headSha: string };

export interface CloseHooks {
  /** Runs between the comment and the PATCH: the crash point `after-close-comment`. */
  afterComment?: () => void | Promise<void>;
}

const Closed = z.object({ state: z.enum(["open", "closed"]) });

/**
 * The only caller of PATCH /pulls/{n}, which takes no sha pin. `read` is the caller's read of the PR taken moments
 * before, as the merge's is, so a replay finds the PR closed and a head the caller did not pin is not closed. A push
 * between that read and the PATCH still closes the PR, which keeps its branch and can be reopened.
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
  await call(repo, "comment", { method: "PATCH", path: `/pulls/${pr.number}`, body: { state: "closed" } }, Closed);
  return { kind: "closed", commentId };
}
