"use client";

import { useSyncExternalStore } from "react";

const noSubscription = () => () => {};
const everyHalfMinute = (notify: () => void) => {
  const timer = setInterval(notify, 30_000);
  return () => clearInterval(timer);
};

const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

/** The viewer's local time. The server doesn't know the viewer's zone, so it renders nothing and the browser fills it in. */
export function LocalTime({ iso, className }: { iso: string; className?: string }) {
  const text = useSyncExternalStore(noSubscription, () => clock.format(new Date(iso)), () => "");
  return (
    <time dateTime={iso} title={day.format(new Date(iso))} className={className}>
      {text}
    </time>
  );
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

function ago(iso: string): string {
  const seconds = Math.round((new Date(iso).getTime() - Date.now()) / 1000);
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [["day", 86_400], ["hour", 3_600], ["minute", 60]];
  for (const [unit, size] of steps) if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  return "just now";
}

export function RelativeTime({ iso, className }: { iso: string; className?: string }) {
  const text = useSyncExternalStore(everyHalfMinute, () => ago(iso), () => "");
  return (
    <time dateTime={iso} title={day.format(new Date(iso))} className={className}>
      {text}
    </time>
  );
}
