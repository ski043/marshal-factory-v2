import type { RepoFullName } from "@factory/core";
import { z } from "zod";
import type { GrantCall } from "./merge";

export const jobCommentMarker = (job: string) => `<!-- factory:job:${job} -->`;

const Comment = z.object({ id: z.number().int().positive(), body: z.string().nullish(), user: z.object({ type: z.string() }).nullable() });
const PAGE = 100;

/** Edits the App's comment that carries the marker, or creates it, so at-least-once performing leaves one comment. */
export async function upsertComment(call: GrantCall, repo: RepoFullName, number: number, marker: string, body: string): Promise<{ commentId: number; action: "created" | "edited" }> {
  const comments = await call(repo, "comment", { method: "GET", path: `/issues/${number}/comments?per_page=${PAGE}` }, z.array(Comment));
  const mine = comments.find((c) => c.user?.type === "Bot" && c.body?.includes(marker));
  if (mine) {
    await call(repo, "comment", { method: "PATCH", path: `/issues/comments/${mine.id}`, body: { body } }, Comment);
    return { commentId: mine.id, action: "edited" };
  }
  const created = await call(repo, "comment", { method: "POST", path: `/issues/${number}/comments`, body: { body } }, Comment);
  return { commentId: created.id, action: "created" };
}
