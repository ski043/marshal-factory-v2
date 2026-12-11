"use client";

import { useSyncExternalStore } from "react";

const noSubscription = () => () => {};

const formats = {
  clock: new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
  day: new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }),
};

export function LocalTime({ iso, format = "clock", className }: { iso: string; format?: keyof typeof formats; className?: string }) {
  const inBrowser = useSyncExternalStore(noSubscription, () => true, () => false);
  const date = new Date(iso);
  return (
    <time dateTime={iso} title={inBrowser ? formats.day.format(date) : undefined} className={className}>
      {inBrowser ? formats[format].format(date) : ""}
    </time>
  );
}
