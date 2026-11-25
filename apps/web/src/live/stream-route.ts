import { JOB_START, type JobCursor, JobId, parseCursor } from "@factory/core";
import type { FeedPage } from "@factory/db";
import { FEED_TIMING, type FeedTiming, jobFeedStream } from "./feed-stream";
import type { JobHub } from "./hub";

export interface StreamDeps {
  isOwner(headers: Headers): Promise<boolean>;
  exists(job: JobId): Promise<boolean>;
  read(job: JobId, after: JobCursor): Promise<FeedPage>;
  hub: Pick<JobHub, "onJob">;
  timing?: FeedTiming;
}

const decoded = (param: string) => {
  try {
    return decodeURIComponent(param);
  } catch {
    return param;
  }
};

export async function streamJob(request: Request, jobParam: string, deps: StreamDeps): Promise<Response> {
  if (!(await deps.isOwner(request.headers))) return new Response("Sign in as the owner to follow this job.", { status: 401 });
  const job = JobId.safeParse(decoded(jobParam));
  if (!job.success || !(await deps.exists(job.data))) return new Response("No such job.", { status: 404 });
  const wire = request.headers.get("last-event-id") ?? new URL(request.url).searchParams.get("after");
  const after = wire === null ? JOB_START : parseCursor(wire);
  if (!after) return new Response("The cursor must look like <tx>-<seq>.", { status: 400 });
  const timing = deps.timing ?? FEED_TIMING;
  const source = {
    read: (cursor: JobCursor) => deps.read(job.data, cursor),
    subscribe: (wake: () => void) => deps.hub.onJob(job.data, wake),
    allowed: () => deps.isOwner(request.headers),
  };
  return new Response(jobFeedStream(source, after, request.signal, timing), {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" },
  });
}
