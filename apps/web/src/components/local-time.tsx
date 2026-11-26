"use client";

import { useSyncExternalStore } from "react";

const noSubscription = () => () => {};

const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function LocalTime({ iso, className }: { iso: string; className?: string }) {
  const text = useSyncExternalStore(noSubscription, () => clock.format(new Date(iso)), () => "");
  return (
    <time dateTime={iso} title={day.format(new Date(iso))} className={className}>
      {text}
    </time>
  );
}
