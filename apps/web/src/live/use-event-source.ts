"use client";

import { useEffect, useRef, useState } from "react";

export type FeedStatus = "connecting" | "live" | "reconnecting" | "signed_out";

const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
/** EventSource retries a dropped stream by itself, with Last-Event-ID. */
const NATIVE_RETRIES = 2;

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

/**
 * One EventSource with backoff past its own retries, a reconnect when the browser comes back
 * online, and a redirect to sign-in on a 401. `urlOf` is read on every connect; `stream` names the
 * connection, and a new one reconnects.
 */
export function useEventSource(stream: string, urlOf: () => string, onMessage: (data: string) => void): FeedStatus {
  const [status, setStatus] = useState<FeedStatus>("connecting");
  const latest = useRef({ urlOf, onMessage });
  useEffect(() => {
    latest.current = { urlOf, onMessage };
  });

  useEffect(() => {
    let source: EventSource | null = null;
    let unmounted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;

    const connect = () => {
      clearTimeout(timer);
      source?.close();
      const url = latest.current.urlOf();
      source = new EventSource(url);
      source.onopen = () => {
        failures = 0;
        setStatus("live");
      };
      source.onmessage = (message: MessageEvent<string>) => latest.current.onMessage(message.data);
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
      if (source?.readyState === EventSource.OPEN) setStatus("live");
      else connect();
    };
    const offline = () => setStatus("reconnecting");

    connect();
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    return () => {
      unmounted = true;
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offline);
      clearTimeout(timer);
      source?.close();
    };
  }, [stream]);

  return status;
}
