"use client";

import { isAfter, parseCursor } from "@factory/core";
import type { FeedEvent } from "@factory/db";
import { useCallback, useEffect, useRef, useState } from "react";
import { olderRows } from "./actions";
import { foldFeed, type JobView, withOlder } from "./timeline";
import { type FeedStatus, useEventSource } from "./use-event-source";

declare global {
  interface Window {
    __factoryFeedLag?: { cursor: string; type: string; at: string; receivedAt: number; lagMs: number }[];
  }
}

function recordLag(event: FeedEvent) {
  const receivedAt = Date.now();
  const lagMs = receivedAt - Date.parse(event.at);
  const log = (window.__factoryFeedLag ??= []);
  if (log.length < 10_000) log.push({ cursor: event.cursor, type: event.event.type, at: event.at, receivedAt, lagMs });
  if (process.env.NODE_ENV !== "production") console.debug(`[feed] ${event.event.type} ${event.cursor} receive − createdAt = ${lagMs} ms`);
}

export interface JobFeed {
  view: JobView;
  status: FeedStatus;
  lastInitialKey: string | null;
  loadOlder: () => Promise<void>;
}

export function useJobFeed(job: string, initial: JobView): JobFeed {
  const [view, setView] = useState(initial);
  const last = useRef(initial.cursor);
  const [lastInitialKey] = useState(initial.items.at(-1)?.key ?? null);

  const loadOlder = useCallback(async () => {
    const before = view.items[0]?.key;
    if (!view.hasOlder || !before) return;
    const page = await olderRows(job, before, view.cursor);
    if (page) setView((current) => withOlder(current, page));
  }, [job, view]);

  const buffer = useRef<FeedEvent[]>([]);
  const frame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const status = useEventSource(
    `job:${job}`,
    () => `/api/jobs/${encodeURIComponent(job)}/stream?after=${last.current}`,
    (data) => {
      const event = JSON.parse(data) as FeedEvent;
      const at = parseCursor(event.cursor);
      const seen = parseCursor(last.current);
      if (at && seen && isAfter(at, seen)) last.current = event.cursor;
      buffer.current.push(event);
      frame.current ||= requestAnimationFrame(() => {
        frame.current = 0;
        const batch = buffer.current;
        buffer.current = [];
        setView((current) => foldFeed(current, batch));
        for (const e of batch) recordLag(e);
      });
    },
  );

  return { view, status, lastInitialKey, loadOlder };
}
