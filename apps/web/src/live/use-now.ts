"use client";

import { useSyncExternalStore } from "react";

let now = Date.now();
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    now = Date.now();
    timer = setInterval(() => {
      now = Date.now();
      for (const listener of listeners) listener();
    }, 1_000);
  }
  return () => {
    listeners.delete(notify);
    if (listeners.size === 0) clearInterval(timer);
  };
}

/** One shared 1 s clock for every "time in stage"; null on the server, so its HTML bakes in no clock. */
export function useNow(): number | null {
  return useSyncExternalStore(subscribe, () => now, () => null);
}
