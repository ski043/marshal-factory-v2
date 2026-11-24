import type { JobId } from "@factory/core";
import { type Db, readJobFeed, schema } from "@factory/db";
import { eq } from "drizzle-orm";
import { FEED_PAGE } from "./feed-stream";
import { EMPTY_VIEW, foldFeed, type JobView } from "./timeline";

export async function loadJobView(db: Db, job: JobId): Promise<JobView | null> {
  const [row] = await db.select({ title: schema.jobs.title, repo: schema.jobs.repo }).from(schema.jobs).where(eq(schema.jobs.id, job));
  if (!row) return null;
  let page = await readJobFeed(db, job, undefined, FEED_PAGE);
  let view = foldFeed({ ...EMPTY_VIEW, ...row }, page.events);
  while (page.events.length === FEED_PAGE) {
    page = await readJobFeed(db, job, page.cursor, FEED_PAGE);
    view = foldFeed(view, page.events);
  }
  return view;
}
