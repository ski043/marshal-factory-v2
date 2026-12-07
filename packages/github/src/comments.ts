import type { RepoFullName } from "@factory/core";
import { z } from "zod";
import type { Grant } from "./app";
import type { GrantCall } from "./merge";

export const jobCommentMarker = (job: string) => `<!-- factory:job:${job} -->`;
export const supersededMarker = (job: string) => `<!-- factory:superseded:${job} -->`;
export const revertMarker =(mergeId: string, retry: boolean) => `<!-- factory:revert:${mergeId}${retry ? ":retry" : ""} -->`;

const Comment = z.object({ id: z.number().int().positive(), body: z.string().nullish(), user: z.object({ login: z.string() }).nullable() });
const PAGE = 100;
const MAX_PAGES = 10;

/** `issueComment` on a plain issue: the `comment` grant's pull_requests permission reaches only pull request conversations. */
export async function upsertComment(
  call: GrantCall,
  repo: RepoFullName,
  number: number,
  marker: string,
  body: string,
  botLogin: string,
  grant: Extract<Grant, "comment" | "issueComment"> = "comment",
): Promise<{ commentId: number; action: "created" | "edited" }> {
  let mine: z.infer<typeof Comment> | undefined;
  for (let page = 1; page <= MAX_PAGES && !mine; page++) {
    const comments = await call(repo, grant, { method: "GET", path: `/issues/${number}/comments?per_page=${PAGE}&page=${page}` }, z.array(Comment));
    mine = comments.find((c) => c.user?.login === botLogin && c.body?.includes(marker));
    if (comments.length < PAGE) break;
  }
  if (mine) {
    await call(repo, grant, { method: "PATCH", path: `/issues/comments/${mine.id}`, body: { body } }, Comment);
    return { commentId: mine.id, action: "edited" };
  }
  const created = await call(repo, grant, { method: "POST", path: `/issues/${number}/comments`, body: { body } }, Comment);
  return { commentId: created.id, action: "created" };
}
