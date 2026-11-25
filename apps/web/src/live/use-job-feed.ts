"use client";

import { isAfter, parseCursor } from "@factory/core";
import type { FeedEvent } from "@factory/db";
import { useCallback, useEffect, useRef, useState } from "react";
import { olderRows } from "./actions";
import { foldFeed, type JobView, withOlder } from "./timeline";

export type FeedStatus = "connecting" | "live" | "reconnecting" | "signed_out";

const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
/** EventSource retries a dropped stream by itself, with Last-Event-ID. */
const NATIVE_RETRIES = 2;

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

// EventSource hides the status of a refused reconnect, so ask once more with fetch.
async function signedOut(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { cache: "no-store" });
    await response.body?.cancel();
    return response.status === 401;
  } catch {
    return false;
  }
}

export interface JobFeed {
  view: JobView;
  status: FeedStatus;
  /** The newest row the page loaded with; rows after it arrived live. */
  loadedThrough: string | null;
  loadOlder: () => Promise<void>;
}

export function useJobFeed(job: string, initial: JobView): JobFeed {
  const [view, setView] = useState(initial);
  const [status, setStatus] = useState<FeedStatus>("connecting");
  const last = useRef(initial.cursor);
  const [loadedThrough] = useState(initial.items.at(-1)?.key ?? null);

  const loadOlder = useCallback(async () => {
    const before = view.items[0]?.key;
    if (!view.older || !before) return;
    const page = await olderRows(job, before, view.cursor);
    if (page) setView((current) => withOlder(current, page));
  }, [job, view]);

  useEffect(() => {
    let source: EventSource | null = null;
    let unmounted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let frame = 0;
    let buffer: FeedEvent[] = [];

    const flush = () => {
      frame = 0;
      const batch = buffer;
      buffer = [];
      setView((current) => foldFeed(current, batch));
      for (const event of batch) recordLag(event);
    };

    const connect = () => {
      clearTimeout(timer);
      source?.close();
      const url = `/api/jobs/${encodeURIComponent(job)}/stream?after=${last.current}`;
      source = new EventSource(url);
      source.onopen = () => {
        failures = 0;
        setStatus("live");
      };
      source.onmessage = (message: MessageEvent<string>) => {
        const event = JSON.parse(message.data) as FeedEvent;
        const at = parseCursor(event.cursor);
        const seen = parseCursor(last.current);
        if (at && seen && isAfter(at, seen)) last.current = event.cursor;
        buffer.push(event);
        frame ||= requestAnimationFrame(flush);
      };
      source.onerror = () => {
        failures++;
        setStatus("reconnecting");
        if (source?.readyState === EventSource.CONNECTING && failures <= NATIVE_RETRIES) return;
        source?.close();
        void signedOut(url).then((out) => {
          if (unmounted) return;
          if (out) {
            setStatus("signed_out");
            window.location.assign("/sign-in");
            return;
          }
          timer = setTimeout(connect, BACKOFF_MS[Math.min(failures - 1, BACKOFF_MS.length - 1)]);
        });
      };
    };

    const online = () => {
      if (source?.readyState !== EventSource.OPEN) connect();
    };

    connect();
    window.addEventListener("online", online);
    return () => {
      unmounted = true;
      window.removeEventListener("online", online);
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      source?.close();
    };
  }, [job]);

  return { view, status, loadedThrough, loadOlder };
}
