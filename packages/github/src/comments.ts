import type { RepoFullName } from "@factory/core";
import { z } from "zod";
import type { GrantCall } from "./merge";

export const jobCommentMarker = (job: string) => `<!-- factory:job:${job} -->`;
/** The body marker `revert_pr` finds its revert PR by after a crash (contract §7). The owner's retry opens a fresh one. */
export const revertMarker = (mergeId: string, retry: boolean) => `<!-- factory:revert:${mergeId}${retry ? ":retry" : ""} -->`;

const Comment = z.object({ id: z.number().int().positive(), body: z.string().nullish(), user: z.object({ login: z.string() }).nullable() });
const PAGE = 100;

export async function upsertComment(call: GrantCall, repo: RepoFullName, number: number, marker: string, body: string, botLogin: string): Promise<{ commentId: number; action: "created" | "edited" }> {
  const comments = await call(repo, "comment", { method: "GET", path: `/issues/${number}/comments?per_page=${PAGE}` }, z.array(Comment));
  const mine = comments.find((c) => c.user?.login === botLogin && c.body?.includes(marker));
  if (mine) {
    await call(repo, "comment", { method: "PATCH", path: `/issues/comments/${mine.id}`, body: { body } }, Comment);
    return { commentId: mine.id, action: "edited" };
  }
  const created = await call(repo, "comment", { method: "POST", path: `/issues/${number}/comments`, body: { body } }, Comment);
  return { commentId: created.id, action: "created" };
}
