import { readJobFeed, schema } from "@factory/db";
import { eq } from "drizzle-orm";
import { auth } from "../../../../../auth";
import { FEED_PAGE } from "../../../../../live/feed-stream";
import { streamJob } from "../../../../../live/stream-route";
import { db, hub } from "../../../../../services";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  return streamJob(request, (await params).id, {
    isOwner: async (headers) => (await auth().enforceOwner(headers)).kind === "owner",
    exists: async (job) => (await db().db.select({ id: schema.jobs.id }).from(schema.jobs).where(eq(schema.jobs.id, job))).length > 0,
    read: (job, after) => readJobFeed(db().db, job, after, FEED_PAGE),
    hub: hub(),
  });
}
