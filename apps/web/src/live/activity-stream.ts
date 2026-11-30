import { BOARD_TIMING, type BoardTiming, liveStream } from "./board-stream";
import type { JobHub } from "./hub";

export type ActivityFrame = { newest: number };

export interface ActivityStreamDeps {
  isOwner(headers: Headers): Promise<boolean>;
  newest(): Promise<number>;
  hub: Pick<JobHub, "onAny">;
  timing?: BoardTiming;
}

/** Sends the newest human fact's seq once, then each time it changes. The page refreshes its first page on a change. */
export function activityStream(deps: Omit<ActivityStreamDeps, "isOwner"> & { allowed(): Promise<boolean> }, signal: AbortSignal): ReadableStream<Uint8Array> {
  let sent: number | null = null;
  const source = { read: deps.newest, subscribe: (wake: () => void) => deps.hub.onAny(wake), allowed: deps.allowed };
  return liveStream<number, ActivityFrame>(source, signal, deps.timing ?? BOARD_TIMING, (newest) => {
    if (newest === sent) return [];
    sent = newest;
    return [{ newest }];
  });
}

export async function streamActivity(request: Request, deps: ActivityStreamDeps): Promise<Response> {
  if (!(await deps.isOwner(request.headers))) return new Response("Sign in as the owner to follow the activity log.", { status: 401 });
  return new Response(activityStream({ ...deps, allowed: () => deps.isOwner(request.headers) }, request.signal), {
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" },
  });
}
