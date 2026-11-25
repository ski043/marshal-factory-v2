import { formatCursor, isAfter, JOB_START, type JobCursor, type JobId, parseCursor } from "@factory/core";
import { type Db, readJobFeed, schema } from "@factory/db";
import { eq } from "drizzle-orm";
import { FEED_PAGE } from "./feed-stream";
import { EMPTY_VIEW, foldFeed, type FoldWindow, type JobView, type OlderRows, TIMELINE_WINDOW } from "./timeline";

/** Folds the whole feed, through `upTo` when given, holding only the window's rows and one page of events at a time. */
async function foldJob(db: Db, job: JobId, start: JobView, window: FoldWindow, upTo?: JobCursor): Promise<JobView> {
  let view = start;
  let page = await readJobFeed(db, job, undefined, FEED_PAGE);
  for (;;) {
    const events = upTo ? page.events.filter((event) => !isAfter(parseCursor(event.cursor) ?? JOB_START, upTo)) : page.events;
    view = foldFeed(view, events, window);
    if (page.events.length < FEED_PAGE || events.length < page.events.length) return view;
    page = await readJobFeed(db, job, page.cursor, FEED_PAGE);
  }
}

export async function loadJobView(db: Db, job: JobId): Promise<JobView | null> {
  const [row] = await db.select({ title: schema.jobs.title, repo: schema.jobs.repo }).from(schema.jobs).where(eq(schema.jobs.id, job));
  if (!row) return null;
  return foldJob(db, job, { ...EMPTY_VIEW, ...row }, { keep: TIMELINE_WINDOW });
}

/** The `TIMELINE_WINDOW` rows before `before`, folded through `through`, the cursor the client's view has already folded. */
export async function loadOlderRows(db: Db, job: JobId, before: JobCursor, through: JobCursor): Promise<OlderRows> {
  const beforeKey = formatCursor(before);
  const view = await foldJob(db, job, EMPTY_VIEW, { keep: TIMELINE_WINDOW, before: beforeKey }, through);
  return { before: beforeKey, through: formatCursor(through), items: view.items, older: view.older };
}
