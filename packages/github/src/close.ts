import type { RepoFullName } from "@factory/core";
import { z } from "zod";
import { upsertComment } from "./comments";
import type { GrantCall } from "./merge";

export type CloseAnswer = { kind: "closed"; commentId: number } | { kind: "already_closed" } | { kind: "already_merged" } | { kind: "head_moved"; headSha: string };

export interface CloseHooks {
  /** Runs between the comment and the PATCH: the crash point `after-close-comment`. */
  afterComment?: () => void | Promise<void>;
}

const Pull = z.object({ state: z.enum(["open", "closed"]), merged: z.boolean(), head: z.object({ sha: z.string() }) });
const Closed = z.object({ state: z.enum(["open", "closed"]) });

/**
 * The only caller of PATCH /pulls/{n}, which takes no sha pin. A read comes first, so a replay finds the PR closed,
 * and a head the caller did not see is not closed. A push between the read and the PATCH still closes the PR, which
 * keeps its branch and can be reopened.
 */
export async function closePull(
  call: GrantCall,
  repo: RepoFullName,
  pr: { number: number; headSha: string },
  comment: { marker: string; body: string },
  botLogin: string,
  hooks: CloseHooks = {},
): Promise<CloseAnswer> {
  const pull = await call(repo, "prRead", { method: "GET", path: `/pulls/${pr.number}` }, Pull);
  if (pull.merged) return { kind: "already_merged" };
  if (pull.state === "closed") return { kind: "already_closed" };
  if (pull.head.sha !== pr.headSha) return { kind: "head_moved", headSha: pull.head.sha };
  const { commentId } = await upsertComment(call, repo, pr.number, comment.marker, comment.body, botLogin);
  await hooks.afterComment?.();
  await call(repo, "comment", { method: "PATCH", path: `/pulls/${pr.number}`, body: { state: "closed" } }, Closed);
  return { kind: "closed", commentId };
}
