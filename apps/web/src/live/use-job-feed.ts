"use client";

import { isAfter, parseCursor } from "@factory/core";
import type { FeedEvent } from "@factory/db";
import { useEffect, useRef, useState } from "react";
import { foldFeed, type JobView } from "./timeline";

export type FeedStatus = "connecting" | "live" | "reconnecting";

const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
/** EventSource retries a dropped stream by itself, with Last-Event-ID; past this many failures in a row we back off instead. */
const NATIVE_RETRIES = 2;

declare global {
  interface Window {
    /** Hand-to-React time minus commit time, per event, for the live check's latency numbers. */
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

/** The job view, kept live from the SSE feed: batched per frame, deduped by cursor, reconnecting with backoff. */
export function useJobFeed(job: string, initial: JobView): { view: JobView; status: FeedStatus; arrived: number } {
  const [view, setView] = useState(initial);
  const [status, setStatus] = useState<FeedStatus>("connecting");
  const last = useRef(initial.cursor);
  const arrived = useRef(initial.items.length);

  useEffect(() => {
    let source: EventSource | null = null;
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
      source = new EventSource(`/api/jobs/${encodeURIComponent(job)}/stream?after=${last.current}`);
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
        timer = setTimeout(connect, BACKOFF_MS[Math.min(failures - 1, BACKOFF_MS.length - 1)]);
      };
    };

    const online = () => {
      if (source?.readyState !== EventSource.OPEN) connect();
    };

    connect();
    window.addEventListener("online", online);
    return () => {
      window.removeEventListener("online", online);
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      source?.close();
    };
  }, [job]);

  return { view, status, arrived: arrived.current };
}
